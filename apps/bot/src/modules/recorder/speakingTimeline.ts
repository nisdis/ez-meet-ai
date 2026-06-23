import { readFile } from 'fs/promises';

/**
 * Reconstruct a per-track "who spoke when" timeline from a recording's
 * `<recID>.ogg.data` sidecar.
 *
 * The `.ogg.data` file is the stream of Ogg pages this recorder writes (see
 * `ogg.ts` / `writer.ts`), one page per Opus packet. Each page header carries:
 *   - granulePos (bytes 6–11, 6-byte LE) = 48 kHz samples since recording start
 *   - streamNo   (bytes 14–17, LE)       = the user's track number
 *   - payload    = the Opus frame
 *
 * Discord only emits packets while a user is talking, so a run of a track's
 * audio packets is one speaking segment and a >1 s gap starts a new one. The
 * writer also emits a second, empty reference page per packet whose granule is
 * an RTP timestamp — those (payload === 0) are skipped.
 *
 * Mirrors `base-dashboard/scripts/lib/speaking-timeline.ts` (the two projects
 * are independent, so the small parser is duplicated rather than shared).
 */

const SAMPLE_RATE = 48000;
const PACKET_SAMPLES = 960; // one Opus packet ≈ 20 ms @ 48 kHz
const GAP_SAMPLES = 1 * SAMPLE_RATE; // >1 s of silence splits a segment

export interface SpeakingSegment {
  start: number; // seconds since recording start
  end: number;
}

export interface TrackTimeline {
  segments: SpeakingSegment[];
  talkTimeSeconds: number;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function granulesToTimeline(granules: number[]): TrackTimeline {
  granules.sort((a, b) => a - b);
  const segments: SpeakingSegment[] = [];
  let start = granules[0];
  let last = granules[0] + PACKET_SAMPLES;
  for (let i = 1; i < granules.length; i++) {
    if (granules[i] - last > GAP_SAMPLES) {
      segments.push({ start: round3(start / SAMPLE_RATE), end: round3(last / SAMPLE_RATE) });
      start = granules[i];
    }
    last = granules[i] + PACKET_SAMPLES;
  }
  segments.push({ start: round3(start / SAMPLE_RATE), end: round3(last / SAMPLE_RATE) });
  const talkTimeSeconds = round3(segments.reduce((acc, s) => acc + (s.end - s.start), 0));
  return { segments, talkTimeSeconds };
}

/** Parse raw `.ogg.data` bytes into a per-track timeline keyed by Ogg streamNo. */
export function extractTimelineFromData(buf: Buffer): Map<number, TrackTimeline> {
  const granulesByTrack = new Map<number, number[]>();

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

    if (payload > 0 && granule > 0) {
      let arr = granulesByTrack.get(streamNo);
      if (!arr) granulesByTrack.set(streamNo, (arr = []));
      arr.push(granule);
    }
    off += 27 + segCount + payload;
  }

  const out = new Map<number, TrackTimeline>();
  for (const [track, granules] of granulesByTrack) {
    if (granules.length === 0) continue;
    out.set(track, granulesToTimeline(granules));
  }
  return out;
}

/** Read and parse a `.ogg.data` file from disk. Returns an empty map on error. */
export async function extractTimelineFromFile(dataPath: string): Promise<Map<number, TrackTimeline>> {
  const buf = await readFile(dataPath);
  return extractTimelineFromData(buf);
}
