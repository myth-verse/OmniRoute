import { recoverStaleContentQueueItems } from "@/lib/db/contentQueue";
import { processContentQueueBatch } from "@/lib/contentQueue/processor";
import type { JobRegistry } from "../jobRegistry/registry";

const DEFAULT_INTERVAL_MS = 60 * 1000;
const DEFAULT_BATCH_SIZE = 3;
/** A `processing` row older than this is treated as orphaned by a crashed run. */
const STALE_PROCESSING_MS = 30 * 60 * 1000;

function getIntervalMs(): number {
  const raw = process.env.OMNIROUTE_CONTENT_QUEUE_INTERVAL_MS;
  const parsed = raw ? Number(raw) : Number.NaN;
  return Number.isFinite(parsed) && parsed >= 10_000 ? parsed : DEFAULT_INTERVAL_MS;
}

function getBatchSize(): number {
  const raw = process.env.OMNIROUTE_CONTENT_QUEUE_BATCH_SIZE;
  const parsed = raw ? Number(raw) : Number.NaN;
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 50 ? parsed : DEFAULT_BATCH_SIZE;
}

/**
 * Content-queue handler: recovers orphaned `processing` rows, then processes a small batch
 * of queued sources. Per-item failures are recorded on the item, not on the job run.
 */
export async function run(): Promise<{ success: boolean; recordsAffected: number }> {
  recoverStaleContentQueueItems(STALE_PROCESSING_MS);
  const outcomes = await processContentQueueBatch(getBatchSize());
  return { success: true, recordsAffected: outcomes.length };
}

/** Wire the content_queue job into a JobRegistry (idempotent - call at boot). */
export function registerContentQueueJob(registry: JobRegistry): void {
  registry.register({
    id: "content_queue",
    type: "interval",
    cron: null,
    intervalMs: getIntervalMs(),
    enabled: true,
    envFlag: null,
    config: {},
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    handler: run,
  });
}
