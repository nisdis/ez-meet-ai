/**
 * Offline replay of the bot's live-STT segmentation — no Discord, no bot.
 *
 * It feeds REAL recorded Opus frames from a Craig `.ogg.data` (default: the
 * bundled example) through the SAME {@link LiveUtteranceSegmenter} the recorder
 * uses, so you can verify utterance boundaries, per-user attribution, timing,
 * and the generated Ogg/Opus clips without joining a voice channel.
 *
 * Usage (from repo root or ez-meet-ai/):
 *   npx tsx ez-meet-ai/scripts/replay-live-stt.ts
 *
 * Options (env):
 *   REPLAY_DATA        path to a .ogg.data           (default: example recording)
 *   REPLAY_USERS       path to the .ogg.users sidecar (default: alongside data)
 *   REPLAY_SECONDS     replay only the first N seconds (default: 30)
 *   REPLAY_REC         recordingId to tag clips with  (default: replay-<id>)
 *   WRITE_CLIPS=1      write each clip to REPLAY_OUT for inspection
 *   REPLAY_OUT         clip output dir                (default: /tmp/replay-live)
 *   LIVE_STT_URL=...   if set, also POST clips to a running speech-service
 *                      (drives the full Deepgram→SSE→file path end-to-end)
 */
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';

import { LiveUtteranceSegmenter, postEnd, postUtterance, type UtteranceMeta } from '../apps/bot/src/modules/recorder/liveTranscript';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../..');
const EXAMPLE_ID = '0FggCnxR5FPb';
const DATA = process.env.REPLAY_DATA ?? join(REPO_ROOT, `DinoRecorder/example/${EXAMPLE_ID}.ogg.data`);
const USERS = process.env.REPLAY_USERS ?? DATA.replace(/\.ogg\.data$/, '.ogg.users');
const SECONDS = Number.parseFloat(process.env.REPLAY_SECONDS ?? '30');
const RECORDING_ID = process.env.REPLAY_REC ?? `replay-${EXAMPLE_ID}`;
const WRITE_CLIPS = process.env.WRITE_CLIPS === '1';
const OUT = process.env.REPLAY_OUT ?? '/tmp/replay-live';
const SILENCE_SAMPLES = (Number.parseInt(process.env.LIVE_STT_SILENCE_MS ?? '1000', 10)) * 48;

const logger = {
  info: (...a: unknown[]) => console.log('[info]', ...a),
  warn: (...a: unknown[]) => console.warn('[warn]', ...a),
};

interface UserInfo {
  id: string;
  username: string;
  bot: boolean;
}

/** Parse the `.ogg.users` sidecar into track → user info. */
function parseUsers(path: string): Map<number, UserInfo> {
  const map = new Map<number, UserInfo>();
  if (!existsSync(path)) return map;
  const raw = readFileSync(path, 'utf8').trim().replace(/\n,/g, ',').replace(/\n/g, '');
  let obj: Record<string, Partial<UserInfo>>;
  try {
    obj = JSON.parse(`{${raw}}`);
  } catch {
    return map;
  }
  for (const [track, info] of Object.entries(obj)) {
    if (info && info.id) map.set(Number(track), { id: info.id, username: info.username ?? 'unknown', bot: !!info.bot });
  }
  return map;
}

/** Parse a `.ogg.data` into chronological frame events (skips empty/ref/note pages). */
function parseFrames(path: string): Array<{ streamNo: number; granule: number; frame: Buffer }> {
  const buf = readFileSync(path);
  const events: Array<{ streamNo: number; granule: number; frame: Buffer }> = [];
  let off = 0;
  while (off + 27 <= buf.length) {
    if (buf[off] !== 0x4f || buf.toString('ascii', off, off + 4) !== 'OggS') {
      off++;
      continue;
    }
    const granule = buf.readUIntLE(off + 6, 6);
    const streamNo = buf.readUInt32LE(off + 14);
    const segCount = buf.readUInt8(off + 26);
    let payload = 0;
    for (let i = 0; i < segCount; i++) payload += buf.readUInt8(off + 27 + i);
    const start = off + 27 + segCount;
    if (payload > 0 && granule > 0 && streamNo !== 65536) {
      events.push({ streamNo, granule, frame: buf.subarray(start, start + payload) });
    }
    off = start + payload;
  }
  events.sort((a, b) => a.granule - b.granule);
  return events;
}

async function main() {
  if (!existsSync(DATA)) throw new Error(`.ogg.data not found at ${DATA}`);
  if (WRITE_CLIPS) mkdirSync(OUT, { recursive: true });

  const users = parseUsers(USERS);
  const allEvents = parseFrames(DATA);
  const limit = SECONDS * 48000;
  const events = allEvents.filter((e) => e.granule <= limit);
  logger.info(`loaded ${allEvents.length} frames; replaying first ${SECONDS}s (${events.length} frames) of ${RECORDING_ID}`);
  logger.info(`tracks: ${[...users.entries()].map(([t, u]) => `${t}=${u.username}${u.bot ? '(bot)' : ''}`).join(', ') || '(no sidecar)'}`);

  const manifest: Array<UtteranceMeta & { bytes: number }> = [];
  const posts: Promise<void>[] = [];
  let clipNo = 0;

  const segmenter = new LiveUtteranceSegmenter(
    RECORDING_ID,
    (clip, meta) => {
      manifest.push({ ...meta, bytes: clip.length });
      if (WRITE_CLIPS) writeFileSync(join(OUT, `clip-${String(++clipNo).padStart(3, '0')}-t${meta.trackNumber}.ogg`), clip);
      const p = postUtterance(clip, meta, logger); // no-op unless LIVE_STT_URL is set
      posts.push(p);
      return p;
    },
    { useTimers: false, logger } // offline: drive boundaries by audio-time gaps + flushAll
  );

  const lastGranule = new Map<number, number>();
  for (const e of events) {
    const u = users.get(e.streamNo);
    if (u?.bot) continue;
    const id = u?.id ?? `track-${e.streamNo}`;
    const username = u?.username ?? `track-${e.streamNo}`;
    // Exercise the speakingStart anchor at the start of each gap-separated run.
    const prev = lastGranule.get(e.streamNo);
    if (prev === undefined || e.granule - prev > SILENCE_SAMPLES) segmenter.onSpeakingStart(id, e.granule);
    segmenter.onFrame({ id, track: e.streamNo, username }, e.frame, e.granule);
    lastGranule.set(e.streamNo, e.granule);
  }
  await segmenter.flushAll();
  await Promise.all(posts); // ensure all clips are received before signalling end
  postEnd(RECORDING_ID, logger); // no-op unless LIVE_STT_URL is set

  // Summary
  const byUser = new Map<string, { username: string; count: number; talkMs: number }>();
  for (const m of manifest) {
    const agg = byUser.get(m.discordUserId) ?? { username: m.username, count: 0, talkMs: 0 };
    agg.count++;
    agg.talkMs += m.endMs - m.startMs;
    byUser.set(m.discordUserId, agg);
  }

  console.log(`\n=== ${manifest.length} utterances segmented ===`);
  for (const [id, a] of byUser) console.log(`  ${a.username} (${id}): ${a.count} utterances, ${(a.talkMs / 1000).toFixed(1)}s talk`);
  console.log('\nfirst 8 utterances (startMs→endMs  track  user  bytes):');
  for (const m of manifest.slice(0, 8)) {
    console.log(`  ${String(Math.round(m.startMs)).padStart(7)}→${String(Math.round(m.endMs)).padStart(7)}  t${m.trackNumber}  ${m.username}  ${m.bytes}B`);
  }

  if (WRITE_CLIPS && manifest.length) {
    const first = join(OUT, `clip-001-t${manifest[0].trackNumber}.ogg`);
    try {
      const probe = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,channels,sample_rate', '-show_entries', 'format=duration', '-of', 'default=nw=1', first]).toString().trim();
      console.log(`\nffprobe ${first}:\n${probe.split('\n').map((l) => '  ' + l).join('\n')}`);
    } catch (e) {
      console.warn('ffprobe failed:', (e as Error).message);
    }
    console.log(`\nclips written to ${OUT}`);
  }
  if (process.env.LIVE_STT_URL) console.log(`\nposted to ${process.env.LIVE_STT_URL} — check its SSE/result file for ${RECORDING_ID}`);
}


main().catch((e) => {
  console.error('replay failed:', e);
  process.exit(1);
});
