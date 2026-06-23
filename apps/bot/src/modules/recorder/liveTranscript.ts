import got from 'got';

import { OPUS_HEADERS } from './util';

/**
 * Live per-utterance streaming STT — bot side.
 *
 * The recorder buffers each user's Opus frames into an in-flight "utterance"
 * (anchored by Discord's `speakingStart`, closed by `speakingStop` or a silence
 * hangover). On finalize, the frames are wrapped into a standalone Ogg/Opus clip
 * here and shipped to the speech-service sidecar, which runs streaming STT and
 * maintains the live conversation array. Everything is fire-and-forget and
 * swallow-and-log — mirrors {@link ./postprocess.notifyPipeline}; a hiccup in
 * live transcription must never disturb the recording itself.
 *
 * Disabled unless `LIVE_STT_ENABLED=true` and `LIVE_STT_URL` is set, so it is a
 * no-op in local dev / when the sidecar isn't running.
 */

const OPUS_FRAME_SAMPLES = 960; // one Opus packet ≈ 20 ms @ 48 kHz
const SAMPLES_PER_MS = 48; // 48 kHz → samples per millisecond

/** Silence hangover before an utterance is auto-closed (ms). */
export const UTTERANCE_SILENCE_MS = Number.parseInt(process.env.LIVE_STT_SILENCE_MS ?? '1000', 10);
/** Drop utterances shorter than this many frames (noise / stray packets). */
export const UTTERANCE_MIN_FRAMES = Number.parseInt(process.env.LIVE_STT_MIN_FRAMES ?? '5', 10);

export interface LiveUtterance {
  trackNo: number;
  discordUserId: string;
  username: string;
  frames: Buffer[];
  startTime: number; // 48 kHz samples since recording start
  lastTime: number; // 48 kHz samples since recording start
  timer: NodeJS.Timeout | null;
}

export interface UtteranceMeta {
  recordingId: string;
  trackNumber: number;
  discordUserId: string;
  username: string;
  startMs: number;
  endMs: number;
}

type Logger = {
  info?: (msg: string, ...args: unknown[]) => void;
  warn?: (msg: string, ...args: unknown[]) => void;
};

export interface SegmenterUser {
  id: string;
  track: number;
  username: string;
}

/** Receives a finalized utterance: a standalone Ogg/Opus clip + its metadata. */
export type UtteranceSink = (clip: Buffer, meta: UtteranceMeta) => void | Promise<void>;

export interface SegmenterOptions {
  /** Silence hangover before an utterance auto-closes. Default {@link UTTERANCE_SILENCE_MS}. */
  silenceMs?: number;
  /** Drop utterances shorter than this many frames. Default {@link UTTERANCE_MIN_FRAMES}. */
  minFrames?: number;
  /**
   * Arm wall-clock `setTimeout` hangovers (live mode). Set `false` for offline
   * replay, where frames are fed faster than real time and segmentation is
   * driven purely by audio-time gaps + an explicit {@link LiveUtteranceSegmenter.flushAll}.
   */
  useTimers?: boolean;
  logger?: Logger;
}

/**
 * Groups a stream of per-user Opus frames into utterances and emits one
 * Ogg/Opus clip per utterance to a sink. An utterance starts on the first frame
 * (its start time anchored by a prior {@link onSpeakingStart}), and ends on
 * whichever comes first: an explicit {@link onSpeakingStop}, a wall-clock
 * silence hangover, or an audio-time gap when the next frame arrives.
 *
 * This is the bot's live-STT core, extracted from `Recording` so it can be
 * driven directly by tests/replay tools without a Discord connection.
 */
export class LiveUtteranceSegmenter {
  private readonly utterances: Record<string, LiveUtterance> = {};
  private readonly speakingStart: Record<string, number> = {};
  private readonly silenceMs: number;
  private readonly silenceSamples: number;
  private readonly minFrames: number;
  private readonly useTimers: boolean;
  private readonly logger?: Logger;

  constructor(
    private readonly recordingId: string,
    private readonly sink: UtteranceSink,
    opts: SegmenterOptions = {}
  ) {
    this.silenceMs = opts.silenceMs ?? UTTERANCE_SILENCE_MS;
    this.silenceSamples = this.silenceMs * SAMPLES_PER_MS;
    this.minFrames = opts.minFrames ?? UTTERANCE_MIN_FRAMES;
    this.useTimers = opts.useTimers ?? true;
    this.logger = opts.logger;
  }

  /** Discord `speakingStart` — anchor the next utterance's start time. */
  onSpeakingStart(userID: string, timeSamples: number): void {
    if (!this.utterances[userID]) this.speakingStart[userID] = timeSamples;
  }

  /** Discord `speakingStop` (best-effort) — close any open utterance now. */
  onSpeakingStop(userID: string): void {
    delete this.speakingStart[userID];
    if (this.utterances[userID]) this.finalize(userID);
  }

  /** Feed one Opus frame (raw or already stripped) at `timeSamples` (48 kHz since recording start). */
  onFrame(user: SegmenterUser, frame: Buffer, timeSamples: number): void {
    const clean = stripRtpHeaderExtension(frame);
    if (clean.length === 0) return;

    let utt: LiveUtterance | undefined = this.utterances[user.id];
    // A large audio-time gap closes the prior utterance before a new one opens.
    if (utt && timeSamples - utt.lastTime > this.silenceSamples) {
      this.finalize(user.id);
      utt = undefined;
    }
    if (!utt) {
      const startTime = this.speakingStart[user.id] ?? timeSamples;
      delete this.speakingStart[user.id];
      utt = this.utterances[user.id] = {
        trackNo: user.track,
        discordUserId: user.id,
        username: user.username,
        frames: [],
        startTime,
        lastTime: timeSamples,
        timer: null,
      };
    }
    utt.frames.push(clean);
    utt.lastTime = timeSamples;
    if (this.useTimers) {
      if (utt.timer) clearTimeout(utt.timer);
      utt.timer = setTimeout(() => this.finalize(user.id), this.silenceMs);
    }
  }

  /** Close one utterance, build its clip, and hand it to the sink. Returns the
   *  sink's result so callers (flushAll) can await delivery if they need to. */
  finalize(userID: string): void | Promise<void> {
    const utt = this.utterances[userID];
    if (!utt) return;
    delete this.utterances[userID];
    if (utt.timer) clearTimeout(utt.timer);
    if (utt.frames.length < this.minFrames) return;
    try {
      const clip = buildOggOpusClip(utt.frames);
      return this.sink(clip, {
        recordingId: this.recordingId,
        trackNumber: utt.trackNo,
        discordUserId: utt.discordUserId,
        username: utt.username,
        startMs: samplesToMs(utt.startTime),
        endMs: samplesToMs(utt.lastTime + OPUS_FRAME_SAMPLES),
      });
    } catch (e) {
      this.logger?.warn?.(`[live-stt] failed to build clip for ${this.recordingId}: ${(e as Error).message}`);
    }
  }

  /** Close all open utterances and await their delivery (call on recording stop /
   *  end of replay) — so a subsequent `postEnd` reaches the sidecar only after
   *  the final clips have been received. */
  async flushAll(): Promise<void> {
    await Promise.all(Object.keys(this.utterances).map((userID) => this.finalize(userID)));
  }

  /** Number of currently-open utterances (for tests/diagnostics). */
  get openCount(): number {
    return Object.keys(this.utterances).length;
  }
}

export function liveTranscriptEnabled(): boolean {
  return process.env.LIVE_STT_ENABLED === 'true' && !!process.env.LIVE_STT_URL;
}

function liveBase(): string | null {
  const base = process.env.LIVE_STT_URL;
  return base ? base.replace(/\/+$/, '') : null;
}

/** Convert a 48 kHz sample count (since recording start) to milliseconds. */
export function samplesToMs(samples: number): number {
  return samples / SAMPLES_PER_MS;
}

/**
 * Strip a Discord RTP header extension (`0xBE 0xDE …`) from an Opus packet, if
 * present. Mirrors the logic in `Recording.encodeChunk` so the clip carries the
 * same clean Opus frames that get written to `.ogg.data`.
 */
export function stripRtpHeaderExtension(buffer: Buffer): Buffer {
  if (buffer.length > 4 && buffer[0] === 0xbe && buffer[1] === 0xde) {
    const rtpHLen = buffer.readUInt16BE(2);
    let off = 4;
    for (let rhs = 0; rhs < rtpHLen && off < buffer.length; rhs++) {
      const subLen = (buffer[off] & 0xf) + 2;
      off += subLen;
    }
    while (off < buffer.length && buffer[off] === 0) off++;
    if (off >= buffer.length) off = buffer.length;
    return buffer.slice(off);
  }
  return buffer;
}

// Ogg uses CRC-32 with polynomial 0x04C11DB7, no input/output reflection and no
// final XOR — distinct from the reflected zlib CRC in `crc32.ts` that the
// recorder's OggEncoder uses (Craig's cook pipeline rewrites those page CRCs
// downstream, so its raw `.ogg.data` is not a spec-valid standalone Ogg). For a
// self-contained clip a player must decode directly, we compute the real Ogg CRC.
const OGG_CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let j = 0; j < 8; j++) r = (r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1) >>> 0;
    table[i] = r >>> 0;
  }
  return table;
})();

function oggCrc(buf: Buffer): number {
  let crc = 0;
  for (let i = 0; i < buf.length; i++) {
    crc = ((crc << 8) ^ OGG_CRC_TABLE[((crc >>> 24) ^ buf[i]) & 0xff]) >>> 0;
  }
  return crc >>> 0;
}

/** Build a single Ogg page wrapping exactly one packet, with a spec-correct CRC. */
function buildOggPage(headerType: number, granule: number, serial: number, seq: number, packet: Buffer): Buffer {
  const lacing: number[] = [];
  let remaining = packet.length;
  while (remaining >= 255) {
    lacing.push(255);
    remaining -= 255;
  }
  lacing.push(remaining);

  const header = Buffer.alloc(27 + lacing.length);
  header.write('OggS', 0, 'ascii');
  header.writeUInt8(0, 4); // stream structure version
  header.writeUInt8(headerType, 5); // 0x02 BOS, 0x04 EOS, 0x00 otherwise
  header.writeUInt32LE(granule >>> 0, 6); // granule position, 64-bit LE
  header.writeUInt32LE(Math.floor(granule / 0x100000000), 10);
  header.writeUInt32LE(serial >>> 0, 14);
  header.writeUInt32LE(seq >>> 0, 18);
  header.writeUInt32LE(0, 22); // CRC placeholder
  header.writeUInt8(lacing.length, 26);
  for (let i = 0; i < lacing.length; i++) header.writeUInt8(lacing[i], 27 + i);

  const page = Buffer.concat([header, packet]);
  page.writeUInt32LE(oggCrc(page), 22);
  return page;
}

/**
 * Wrap a sequence of raw Opus frames into a complete, standalone Ogg/Opus byte
 * buffer: a BOS `OpusHead` page, an `OpusTags` page, then one audio page per
 * frame with an EOS flag on the last. Reuses {@link OPUS_HEADERS} (stereo,
 * 48 kHz), so no Opus decoding is needed and the bytes are directly decodable by
 * ffmpeg-based STT providers.
 */
export function buildOggOpusClip(frames: Buffer[]): Buffer {
  const serial = 1;
  const pages: Buffer[] = [];
  pages.push(buildOggPage(0x02, 0, serial, 0, OPUS_HEADERS[0])); // BOS OpusHead
  pages.push(buildOggPage(0x00, 0, serial, 1, OPUS_HEADERS[1])); // OpusTags
  let granule = 0;
  for (let i = 0; i < frames.length; i++) {
    granule += OPUS_FRAME_SAMPLES;
    const headerType = i === frames.length - 1 ? 0x04 : 0x00; // EOS on last page
    pages.push(buildOggPage(headerType, granule, serial, i + 2, frames[i]));
  }
  return Buffer.concat(pages);
}

/**
 * Ship one finalized utterance clip to the live STT sidecar. Errors are
 * swallowed-and-logged (never disturb the audio path), but the returned promise
 * resolves once the sidecar has acknowledged receipt — `flushAll` awaits these
 * so `postEnd` isn't sent before the last clips land. Metadata rides in the
 * query string; the Ogg/Opus bytes are the raw body.
 */
export function postUtterance(clip: Buffer, meta: UtteranceMeta, logger?: Logger): Promise<void> {
  const base = liveBase();
  if (!base) return Promise.resolve();
  const timeoutMs = Number.parseInt(process.env.LIVE_STT_TIMEOUT_MS ?? '15000', 10);
  return got
    .post(`${base}/api/live/utterance`, {
      searchParams: {
        recordingId: meta.recordingId,
        trackNumber: meta.trackNumber,
        discordUserId: meta.discordUserId,
        username: meta.username,
        startMs: Math.round(meta.startMs),
        endMs: Math.round(meta.endMs)
      },
      headers: { 'content-type': 'audio/ogg' },
      body: clip,
      timeout: { request: Number.isFinite(timeoutMs) ? timeoutMs : 15000 },
      throwHttpErrors: true,
      retry: { limit: 0 }
    })
    .then(() => undefined)
    .catch((e) => {
      const status = (e as { response?: { statusCode?: number } }).response?.statusCode;
      logger?.warn?.(`[live-stt] utterance post failed for ${meta.recordingId} (status=${status ?? 'n/a'}): ${(e as Error).message}`);
    });
}

/** Fire-and-forget: tell the sidecar the recording ended so it persists + closes the live stream. */
export function postEnd(recordingId: string, logger?: Logger): void {
  const base = liveBase();
  if (!base) return;
  const timeoutMs = Number.parseInt(process.env.LIVE_STT_TIMEOUT_MS ?? '15000', 10);
  got
    .post(`${base}/api/live/${encodeURIComponent(recordingId)}/end`, {
      timeout: { request: Number.isFinite(timeoutMs) ? timeoutMs : 15000 },
      throwHttpErrors: true,
      retry: { limit: 0 }
    })
    .then(() => logger?.info?.(`[live-stt] end posted for ${recordingId}`))
    .catch((e) => {
      const status = (e as { response?: { statusCode?: number } }).response?.statusCode;
      logger?.warn?.(`[live-stt] end post failed for ${recordingId} (status=${status ?? 'n/a'}): ${(e as Error).message}`);
    });
}
