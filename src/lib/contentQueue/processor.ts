/**
 * Content queue processor: turns one queued source into a memory entry.
 *
 *   web   → executeWebFetch() (Firecrawl / Jina / Tavily / TinyFish pool) → markdown
 *   video → VideoBridgeGuardrail (frame description + optional transcript) → text
 *
 * The result is written through the memory manager under the key
 * `content-queue:<url hash prefix>`, so re-processing the same URL updates the same entry
 * instead of creating a duplicate.
 */

import { logger } from "@omniroute/open-sse/utils/logger.ts";
import { sanitizeErrorMessage } from "@omniroute/open-sse/utils/error.ts";
import {
  claimContentQueueItem,
  markContentQueueDone,
  markContentQueueFailed,
  type ContentQueueItem,
} from "@/lib/db/contentQueue";

const log = logger("CONTENT_QUEUE");

/** Upper bound on the text stored per source, so one huge page cannot flood memory. */
export const CONTENT_QUEUE_MAX_CONTENT_CHARS = 60_000;
/** Model name the Video Bridge treats as the text-only target of the synthetic request. */
export const CONTENT_QUEUE_VIDEO_TARGET_MODEL = "content-queue/text-only";
const DEFAULT_VIDEO_PROMPT = "Describe this video in detail, including any spoken content.";

/** A failure that retrying cannot fix (bad input, feature disabled). */
export class ContentQueuePermanentError extends Error {}

export interface ExtractedContent {
  text: string;
  title?: string | null;
  provider?: string | null;
}

export interface SaveMemoryInput {
  key: string;
  content: string;
  metadata: Record<string, unknown>;
}

export interface ContentQueueProcessorDeps {
  fetchWeb?: (url: string) => Promise<ExtractedContent>;
  describeVideo?: (url: string, focusHint: string | null) => Promise<ExtractedContent>;
  saveMemory?: (input: SaveMemoryInput) => Promise<{ id: string }>;
}

export type ProcessOutcome =
  | { status: "done"; item: ContentQueueItem | null; memoryId: string }
  | { status: "failed"; item: ContentQueueItem | null; error: string; retrying: boolean };

async function defaultFetchWeb(url: string): Promise<ExtractedContent> {
  const { executeWebFetch, WebFetchExecutionError } =
    await import("@/lib/skills/webFetchExecution");
  try {
    const data = await executeWebFetch({ url, format: "markdown", include_metadata: true });
    return { text: data.content, title: data.metadata?.title ?? null, provider: data.provider };
  } catch (err) {
    // 400 = no provider configured / bad request: retrying the same item will not help.
    if (err instanceof WebFetchExecutionError && err.statusCode === 400) {
      throw new ContentQueuePermanentError(err.message);
    }
    throw err;
  }
}

function collectText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      part && typeof part === "object" && (part as Record<string, unknown>).type === "text"
        ? String((part as Record<string, unknown>).text ?? "")
        : ""
    )
    .filter(Boolean)
    .join("\n");
}

async function defaultDescribeVideo(
  url: string,
  focusHint: string | null
): Promise<ExtractedContent> {
  const { VideoBridgeGuardrail } = await import("@/lib/guardrails/videoBridge");
  const guardrail = new VideoBridgeGuardrail({
    enabled: true,
    // The synthetic target is text-only by definition; capability lookup would not know it.
    deps: { getCapabilities: () => ({ supportsVideo: null }) },
  });
  const body = {
    model: CONTENT_QUEUE_VIDEO_TARGET_MODEL,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: focusHint || DEFAULT_VIDEO_PROMPT },
          { type: "video_url", video_url: { url } },
        ],
      },
    ],
  };
  const result = await guardrail.preCall(body, {
    model: CONTENT_QUEUE_VIDEO_TARGET_MODEL,
    endpoint: "content-queue",
  });
  const modified = result.modifiedPayload as typeof body | undefined;
  const replaced = modified?.messages?.[0]?.content?.[1] as Record<string, unknown> | undefined;
  if (!modified || !replaced || replaced.type !== "text") {
    throw new ContentQueuePermanentError(
      "Video Bridge did not describe the video (it may be disabled in settings, or the URL is not a direct video file)"
    );
  }
  const text = collectText([replaced]).trim();
  if (!text) throw new ContentQueuePermanentError("Video Bridge returned an empty description");
  return { text, provider: "video-bridge" };
}

async function defaultSaveMemory(input: SaveMemoryInput): Promise<{ id: string }> {
  // The module index registers the SQLite backend on import (#8752).
  const { memoryManager } = await import("@/lib/memory");
  const { MemoryType } = await import("@/lib/memory/types");
  const memory = await memoryManager.create({
    apiKeyId: "",
    sessionId: "",
    type: MemoryType.FACTUAL,
    key: input.key,
    content: input.content,
    metadata: input.metadata,
    expiresAt: null,
  });
  return { id: memory.id };
}

export function contentQueueMemoryKey(item: Pick<ContentQueueItem, "urlHash">): string {
  return `content-queue:${item.urlHash.slice(0, 16)}`;
}

function formatMemoryContent(item: ContentQueueItem, extracted: ExtractedContent): string {
  const header = [
    extracted.title ? `# ${extracted.title}` : null,
    `Source: ${item.sourceUrl}`,
  ].filter(Boolean);
  const body = extracted.text.trim();
  const truncated = body.length > CONTENT_QUEUE_MAX_CONTENT_CHARS;
  return [
    ...header,
    "",
    truncated ? `${body.slice(0, CONTENT_QUEUE_MAX_CONTENT_CHARS)}\n\n[truncated]` : body,
  ].join("\n");
}

/** Process an item that is already in `processing` state (claimed by the caller). */
export async function processClaimedItem(
  item: ContentQueueItem,
  deps: ContentQueueProcessorDeps = {}
): Promise<ProcessOutcome> {
  try {
    const extracted =
      item.kind === "video"
        ? await (deps.describeVideo ?? defaultDescribeVideo)(item.sourceUrl, item.focusHint)
        : await (deps.fetchWeb ?? defaultFetchWeb)(item.sourceUrl);
    if (!extracted.text || !extracted.text.trim()) {
      throw new ContentQueuePermanentError("The source returned no content");
    }

    const memory = await (deps.saveMemory ?? defaultSaveMemory)({
      key: contentQueueMemoryKey(item),
      content: formatMemoryContent(item, extracted),
      metadata: {
        source: "content-queue",
        sourceUrl: item.sourceUrl,
        kind: item.kind,
        provider: extracted.provider ?? null,
        title: extracted.title ?? null,
        queueItemId: item.id,
        truncated: extracted.text.trim().length > CONTENT_QUEUE_MAX_CONTENT_CHARS,
        processedAt: new Date().toISOString(),
      },
    });

    log.info("content_queue.done", { id: item.id, kind: item.kind, memoryId: memory.id });
    return { status: "done", item: markContentQueueDone(item.id, memory.id), memoryId: memory.id };
  } catch (err: unknown) {
    const error = sanitizeErrorMessage(err instanceof Error ? err.message : String(err));
    const retryable = !(err instanceof ContentQueuePermanentError);
    const updated = markContentQueueFailed(item.id, error, { retryable });
    const retrying = updated?.status === "queued";
    log.warn("content_queue.failed", { id: item.id, kind: item.kind, retrying, error });
    return { status: "failed", item: updated, error, retrying };
  }
}

/** Claim and process one item by id (manual "process now"). Null when it cannot be claimed. */
export async function processContentQueueItemNow(
  id: string,
  deps: ContentQueueProcessorDeps = {}
): Promise<ProcessOutcome | null> {
  const claimed = claimContentQueueItem(id);
  return claimed ? processClaimedItem(claimed, deps) : null;
}

/** Process up to `limit` queued items in priority order. Returns the outcomes. */
export async function processContentQueueBatch(
  limit: number,
  deps: ContentQueueProcessorDeps = {}
): Promise<ProcessOutcome[]> {
  const outcomes: ProcessOutcome[] = [];
  for (let index = 0; index < limit; index++) {
    const claimed = claimContentQueueItem();
    if (!claimed) break;
    outcomes.push(await processClaimedItem(claimed, deps));
  }
  return outcomes;
}
