import got from 'got';

/**
 * Fire-and-forget trigger for the ai-postprocess-service pipeline.
 *
 * Called from `Recording.stop()` after the recording has been written and
 * uploaded. The microservice orchestrates everything downstream (STT via
 * speech-service, then summary/minutes/diagram/metadata generation, then
 * persisting each artifact to the dashboard's domain DB), so the bot stays a
 * bot and never touches the LLM or that DB directly. It POSTs once to
 * `/api/postprocess/run`, which returns `202` immediately and runs the
 * (minutes-long) pipeline in the background.
 *
 * Failure modes are intentionally swallowed and logged — a hiccup in
 * post-processing must never prevent a recording from stopping cleanly. If
 * post-processing reliability becomes a problem, replace this with a job
 * enqueue (Redis is already wired up here) rather than adding retries
 * inline.
 *
 * The microservice URL is read at call time so a redeploy of the service
 * picks up without restarting the bot. If `AI_POSTPROCESS_URL` is unset,
 * the trigger is a no-op — handy for local dev when the service isn't up.
 */
export function notifyPipeline(
  recordingId: string,
  logger?: { info?: (msg: string, ...args: unknown[]) => void; warn?: (msg: string, ...args: unknown[]) => void }
): void {
  const base = process.env.AI_POSTPROCESS_URL;
  if (!base) {
    logger?.info?.(
      `[postprocess] AI_POSTPROCESS_URL not set — skipping pipeline trigger for ${recordingId}`
    );
    return;
  }

  const url = `${base.replace(/\/+$/, '')}/api/postprocess/run`;
  const timeoutMs = Number.parseInt(process.env.AI_POSTPROCESS_TIMEOUT_MS ?? '60000', 10);

  got
    .post(url, {
      json: { recordingId },
      timeout: { request: Number.isFinite(timeoutMs) ? timeoutMs : 60000 },
      responseType: 'json',
      throwHttpErrors: true,
      retry: { limit: 0 },
    })
    .then(() => {
      logger?.info?.(`[postprocess] pipeline triggered for ${recordingId}`);
    })
    .catch((e) => {
      const status = (e as { response?: { statusCode?: number } }).response?.statusCode;
      logger?.warn?.(
        `[postprocess] pipeline trigger failed for ${recordingId} (status=${status ?? 'n/a'}): ${
          (e as Error).message
        }`
      );
    });
}

/** Partial Meeting-bootstrap payload sent to the dashboard via ai-postprocess.
 * Start sends `server` + meeting basics; stop enriches with `duration` +
 * `tracks`. Every field is optional and the dashboard upsert is idempotent. */
export interface ImportMeetingPayload {
  server?: { guildId: string; name: string; iconUrl?: string | null };
  serverName?: string;
  channelName?: string;
  channelId?: string | null;
  recordedAt?: string;
  status?: string;
  duration?: number;
  participantCount?: number;
  accessKey?: string | null;
  deleteKey?: string | null;
  clientId?: string | null;
  autorecorded?: boolean;
  expiresAt?: string | null;
  tracks?: Array<{
    trackNumber: number;
    discordId: string;
    username: string;
    displayName?: string | null;
    avatarUrl?: string | null;
    bot?: boolean;
  }>;
}

/**
 * Fire-and-forget Meeting bootstrap. POSTs to `/api/postprocess/import`, which
 * relays to the dashboard's `…/import` route so a `Meeting` row exists *before*
 * any artifact write — otherwise every downstream ingest 404s. Called twice: at
 * record start (server + basics) and at stop (duration + participants), the
 * second enriching the first. Mirrors {@link notifyPipeline}: reads
 * `AI_POSTPROCESS_URL` at call time, no-op if unset, swallows+logs failures so a
 * hiccup never blocks recording.
 */
export function notifyImport(
  recordingId: string,
  payload: ImportMeetingPayload,
  logger?: { info?: (msg: string, ...args: unknown[]) => void; warn?: (msg: string, ...args: unknown[]) => void }
): Promise<void> {
  const base = process.env.AI_POSTPROCESS_URL;
  if (!base) {
    logger?.info?.(
      `[postprocess] AI_POSTPROCESS_URL not set — skipping import for ${recordingId}`
    );
    return Promise.resolve();
  }

  const url = `${base.replace(/\/+$/, '')}/api/postprocess/import`;
  const timeoutMs = Number.parseInt(process.env.AI_POSTPROCESS_TIMEOUT_MS ?? '60000', 10);

  // Returns a promise that NEVER rejects (failures are swallowed+logged), so the
  // caller can `await` it to guarantee the Meeting + MeetingParticipant rows exist
  // before the speaking timeline is applied — applySpeakingByRecordingId only
  // updates existing rows, so a speaking write that races the import lands 0 talk-time.
  return got
    .post(url, {
      json: { recordingId, ...payload },
      timeout: { request: Number.isFinite(timeoutMs) ? timeoutMs : 60000 },
      responseType: 'json',
      throwHttpErrors: true,
      retry: { limit: 0 },
    })
    .then(() => {
      logger?.info?.(`[postprocess] meeting import sent for ${recordingId}`);
    })
    .catch((e) => {
      const status = (e as { response?: { statusCode?: number } }).response?.statusCode;
      logger?.warn?.(
        `[postprocess] meeting import failed for ${recordingId} (status=${status ?? 'n/a'}): ${
          (e as Error).message
        }`
      );
    });
}

export interface SpeakerTimelinePayload {
  trackNumber: number;
  discordUserId?: string;
  username?: string;
  talkTimeSeconds: number;
  segments: { start: number; end: number }[];
}

/**
 * Fire-and-forget notifier that ships a reconstructed per-speaker "who spoke
 * when" timeline to the ai-postprocess-service, which writes it to the
 * dashboard DB. Mirrors {@link notifyPipeline} — same URL base, same
 * swallow-and-log policy (post-processing must never block a clean stop). The
 * bot computes the timeline locally from its own `.ogg.data`, so this is the
 * one task that needs no LLM hop.
 */
export function notifySpeakingPostprocess(
  recordingId: string,
  speakers: SpeakerTimelinePayload[],
  logger?: { info?: (msg: string, ...args: unknown[]) => void; warn?: (msg: string, ...args: unknown[]) => void }
): void {
  const base = process.env.AI_POSTPROCESS_URL;
  if (!base) {
    logger?.info?.(
      `[postprocess] AI_POSTPROCESS_URL not set — skipping speaking notify for ${recordingId}`
    );
    return;
  }

  const url = `${base.replace(/\/+$/, '')}/api/postprocess/speaking`;
  const timeoutMs = Number.parseInt(process.env.AI_POSTPROCESS_TIMEOUT_MS ?? '60000', 10);

  got
    .post(url, {
      json: { recordingId, speakers },
      timeout: { request: Number.isFinite(timeoutMs) ? timeoutMs : 60000 },
      responseType: 'json',
      throwHttpErrors: true,
      retry: { limit: 0 },
    })
    .then(() => {
      logger?.info?.(`[postprocess] speaking triggered for ${recordingId} (${speakers.length} speakers)`);
    })
    .catch((e) => {
      const status = (e as { response?: { statusCode?: number } }).response?.statusCode;
      logger?.warn?.(
        `[postprocess] speaking notify failed for ${recordingId} (status=${status ?? 'n/a'}): ${
          (e as Error).message
        }`
      );
    });
}
