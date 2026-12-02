/**
 * Database module: content_queue — sources (web pages, videos) waiting to be fetched or
 * described and written into memory. The processor lives in src/lib/contentQueue/.
 *
 * Lifecycle: queued → processing → done | failed | (back to queued for a retry).
 * A queued item can be cancelled. Only one active (queued/processing) row may exist
 * per URL, enforced by the partial unique index on url_hash.
 */

import { createHash, randomUUID } from "node:crypto";

import { getDbInstance } from "./core";

export const CONTENT_QUEUE_KINDS = ["web", "video"] as const;
export type ContentQueueKind = (typeof CONTENT_QUEUE_KINDS)[number];

export const CONTENT_QUEUE_STATUSES = [
  "queued",
  "processing",
  "done",
  "failed",
  "cancelled",
] as const;
export type ContentQueueStatus = (typeof CONTENT_QUEUE_STATUSES)[number];

export const CONTENT_QUEUE_DEFAULT_MAX_ATTEMPTS = 3;
const ERROR_MAX_LENGTH = 1000;

export interface ContentQueueItem {
  id: string;
  sourceUrl: string;
  urlHash: string;
  kind: ContentQueueKind;
  status: ContentQueueStatus;
  priority: number;
  attempts: number;
  maxAttempts: number;
  focusHint: string | null;
  resultMemoryId: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

interface ContentQueueRow {
  id: string;
  source_url: string;
  url_hash: string;
  kind: ContentQueueKind;
  status: ContentQueueStatus;
  priority: number;
  attempts: number;
  max_attempts: number;
  focus_hint: string | null;
  result_memory_id: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export interface EnqueueContentInput {
  url: string;
  kind: ContentQueueKind;
  priority?: number;
  focusHint?: string | null;
  maxAttempts?: number;
}

export interface EnqueueContentResult {
  item: ContentQueueItem;
  /** True when an active entry for the same URL already existed and was returned as is. */
  duplicate: boolean;
}

function toItem(row: ContentQueueRow): ContentQueueItem {
  return {
    id: row.id,
    sourceUrl: row.source_url,
    urlHash: row.url_hash,
    kind: row.kind,
    status: row.status,
    priority: row.priority,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    focusHint: row.focus_hint,
    resultMemoryId: row.result_memory_id,
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

/** Stable hash of a URL with the fragment dropped (a #fragment never changes the fetched content). */
export function hashContentUrl(url: string): string {
  let normalized = url.trim();
  try {
    const parsed = new URL(normalized);
    parsed.hash = "";
    normalized = parsed.toString();
  } catch {
    // Callers validate URLs before enqueueing; hash the raw string otherwise.
  }
  return createHash("sha256").update(normalized).digest("hex");
}

function nowIso(): string {
  return new Date().toISOString();
}

function findActiveByHash(urlHash: string): ContentQueueRow | undefined {
  return getDbInstance()
    .prepare(
      "SELECT * FROM content_queue WHERE url_hash = ? AND status IN ('queued', 'processing') LIMIT 1"
    )
    .get(urlHash) as ContentQueueRow | undefined;
}

export function enqueueContent(input: EnqueueContentInput): EnqueueContentResult {
  const db = getDbInstance();
  const urlHash = hashContentUrl(input.url);
  const maxAttempts = Math.max(
    1,
    Math.floor(input.maxAttempts ?? CONTENT_QUEUE_DEFAULT_MAX_ATTEMPTS)
  );

  const insert = db.transaction((): EnqueueContentResult => {
    const existing = findActiveByHash(urlHash);
    if (existing) return { item: toItem(existing), duplicate: true };

    const id = randomUUID();
    const now = nowIso();
    db.prepare(
      `INSERT INTO content_queue
        (id, source_url, url_hash, kind, status, priority, attempts, max_attempts, focus_hint,
         created_at, updated_at)
       VALUES (?, ?, ?, ?, 'queued', ?, 0, ?, ?, ?, ?)`
    ).run(
      id,
      input.url.trim(),
      urlHash,
      input.kind,
      Math.floor(input.priority ?? 0),
      maxAttempts,
      input.focusHint?.trim() || null,
      now,
      now
    );
    return { item: getContentQueueItem(id) as ContentQueueItem, duplicate: false };
  });

  return insert();
}

export function getContentQueueItem(id: string): ContentQueueItem | null {
  const row = getDbInstance().prepare("SELECT * FROM content_queue WHERE id = ?").get(id) as
    ContentQueueRow | undefined;
  return row ? toItem(row) : null;
}

export function listContentQueue(
  filters: { status?: ContentQueueStatus; limit?: number; offset?: number } = {}
): { items: ContentQueueItem[]; total: number } {
  const db = getDbInstance();
  const limit = Math.min(Math.max(Math.floor(filters.limit ?? 50), 1), 500);
  const offset = Math.max(Math.floor(filters.offset ?? 0), 0);
  const where = filters.status ? "WHERE status = ?" : "";
  const params = filters.status ? [filters.status] : [];

  const total = (
    db.prepare(`SELECT COUNT(*) AS cnt FROM content_queue ${where}`).get(...params) as {
      cnt: number;
    }
  ).cnt;
  const rows = db
    .prepare(
      `SELECT * FROM content_queue ${where}
       ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`
    )
    .all(...params, limit, offset) as ContentQueueRow[];

  return { items: rows.map(toItem), total };
}

/**
 * Atomically move one item to `processing` and count the attempt. With an id, claims that
 * item if it is queued or failed (a manual "process now"); without one, claims the
 * highest-priority, oldest queued item. Returns null when nothing could be claimed.
 */
export function claimContentQueueItem(id?: string): ContentQueueItem | null {
  const db = getDbInstance();
  const claim = db.transaction((): ContentQueueItem | null => {
    const row = id
      ? (db
          .prepare("SELECT * FROM content_queue WHERE id = ? AND status IN ('queued', 'failed')")
          .get(id) as ContentQueueRow | undefined)
      : (db
          .prepare(
            `SELECT * FROM content_queue WHERE status = 'queued'
             ORDER BY priority DESC, created_at ASC, id ASC LIMIT 1`
          )
          .get() as ContentQueueRow | undefined);
    if (!row) return null;
    // A failed item being re-run manually must not collide with a newer active entry.
    if (row.status === "failed" && findActiveByHash(row.url_hash)) return null;

    const now = nowIso();
    // A manual re-run of a failed item gets a fresh attempt budget.
    const attempts = row.status === "failed" ? 1 : row.attempts + 1;
    db.prepare(
      `UPDATE content_queue
       SET status = 'processing', attempts = ?, started_at = ?, finished_at = NULL,
           updated_at = ?
       WHERE id = ?`
    ).run(attempts, now, now, row.id);
    return getContentQueueItem(row.id);
  });
  return claim();
}

export function markContentQueueDone(id: string, memoryId: string): ContentQueueItem | null {
  const now = nowIso();
  getDbInstance()
    .prepare(
      `UPDATE content_queue
       SET status = 'done', result_memory_id = ?, error = NULL, finished_at = ?, updated_at = ?
       WHERE id = ? AND status = 'processing'`
    )
    .run(memoryId, now, now, id);
  return getContentQueueItem(id);
}

/**
 * Record a failed attempt. A retryable failure with attempts left goes back to `queued`
 * (the error stays visible); otherwise the item ends as `failed`.
 */
export function markContentQueueFailed(
  id: string,
  error: string,
  options: { retryable?: boolean } = {}
): ContentQueueItem | null {
  const db = getDbInstance();
  const message = error.slice(0, ERROR_MAX_LENGTH);
  const update = db.transaction(() => {
    const row = db
      .prepare("SELECT * FROM content_queue WHERE id = ? AND status = 'processing'")
      .get(id) as ContentQueueRow | undefined;
    if (!row) return;
    const now = nowIso();
    const retry = options.retryable !== false && row.attempts < row.max_attempts;
    db.prepare(
      `UPDATE content_queue
       SET status = ?, error = ?, finished_at = ?, updated_at = ?
       WHERE id = ?`
    ).run(retry ? "queued" : "failed", message, retry ? null : now, now, id);
  });
  update();
  return getContentQueueItem(id);
}

/** Cancel a queued or failed item. Returns the item, or null when it does not exist. */
export function cancelContentQueueItem(id: string): {
  item: ContentQueueItem | null;
  cancelled: boolean;
} {
  const now = nowIso();
  const result = getDbInstance()
    .prepare(
      `UPDATE content_queue SET status = 'cancelled', finished_at = ?, updated_at = ?
       WHERE id = ? AND status IN ('queued', 'failed')`
    )
    .run(now, now, id);
  return { item: getContentQueueItem(id), cancelled: result.changes > 0 };
}

/**
 * Put items stuck in `processing` (the process died mid-run) back in the queue.
 * Returns how many rows were recovered.
 */
export function recoverStaleContentQueueItems(olderThanMs: number): number {
  const cutoff = new Date(Date.now() - olderThanMs).toISOString();
  const result = getDbInstance()
    .prepare(
      `UPDATE content_queue SET status = 'queued', updated_at = ?
       WHERE status = 'processing' AND started_at < ?`
    )
    .run(nowIso(), cutoff);
  return result.changes;
}
