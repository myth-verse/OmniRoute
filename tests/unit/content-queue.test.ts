/**
 * Content queue: DB lifecycle, processor (web/video → memory) and API routes.
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-content-queue-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.DISABLE_SQLITE_AUTO_BACKUP = "true";

const core = await import("../../src/lib/db/core.ts");
const queue = await import("../../src/lib/db/contentQueue.ts");
const processor = await import("../../src/lib/contentQueue/processor.ts");
const listRoute = await import("../../src/app/api/content-queue/route.ts");
const itemRoute = await import("../../src/app/api/content-queue/[id]/route.ts");
const processRoute = await import("../../src/app/api/content-queue/[id]/process/route.ts");
const store = await import("../../src/lib/memory/store.ts");

function resetStorage() {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
}

test.beforeEach(resetStorage);

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

interface RouteJson {
  item?: { id: string; kind: string; status: string };
  duplicate?: boolean;
  total?: number;
  data?: Array<{ sourceUrl: string }>;
}

function params(id: string) {
  return { params: Promise.resolve({ id }) };
}

// ── DB module ────────────────────────────────────────────────────────────────

test("enqueue returns the existing active entry for the same URL", () => {
  const first = queue.enqueueContent({ url: "https://example.com/a#top", kind: "web" });
  const second = queue.enqueueContent({ url: "https://example.com/a", kind: "web" });
  assert.equal(first.duplicate, false);
  assert.equal(second.duplicate, true);
  assert.equal(second.item.id, first.item.id);
  assert.equal(queue.listContentQueue().total, 1);
});

test("a finished URL can be queued again", () => {
  const { item } = queue.enqueueContent({ url: "https://example.com/a", kind: "web" });
  queue.claimContentQueueItem();
  queue.markContentQueueDone(item.id, "mem-1");
  const again = queue.enqueueContent({ url: "https://example.com/a", kind: "web" });
  assert.equal(again.duplicate, false);
  assert.notEqual(again.item.id, item.id);
});

test("claim takes the highest priority, then the oldest item", () => {
  const low = queue.enqueueContent({ url: "https://example.com/low", kind: "web" }).item;
  const high = queue.enqueueContent({
    url: "https://example.com/high",
    kind: "web",
    priority: 5,
  }).item;

  const claimed = queue.claimContentQueueItem();
  assert.equal(claimed?.id, high.id);
  assert.equal(claimed?.status, "processing");
  assert.equal(claimed?.attempts, 1);
  assert.equal(queue.claimContentQueueItem()?.id, low.id);
  assert.equal(queue.claimContentQueueItem(), null);
});

test("a retryable failure requeues until max attempts, then fails", () => {
  const { item } = queue.enqueueContent({
    url: "https://example.com/flaky",
    kind: "web",
    maxAttempts: 2,
  });

  queue.claimContentQueueItem();
  const afterFirst = queue.markContentQueueFailed(item.id, "timeout");
  assert.equal(afterFirst?.status, "queued");
  assert.equal(afterFirst?.error, "timeout");

  queue.claimContentQueueItem();
  const afterSecond = queue.markContentQueueFailed(item.id, "timeout");
  assert.equal(afterSecond?.status, "failed");
  assert.ok(afterSecond?.finishedAt);
});

test("a permanent failure ends the item at once", () => {
  const { item } = queue.enqueueContent({ url: "https://example.com/bad", kind: "web" });
  queue.claimContentQueueItem();
  const failed = queue.markContentQueueFailed(item.id, "disabled", { retryable: false });
  assert.equal(failed?.status, "failed");
  assert.equal(failed?.attempts, 1);
});

test("cancel only applies to queued or failed items", () => {
  const { item } = queue.enqueueContent({ url: "https://example.com/c", kind: "web" });
  queue.claimContentQueueItem();
  assert.equal(queue.cancelContentQueueItem(item.id).cancelled, false);

  queue.markContentQueueFailed(item.id, "nope", { retryable: false });
  const result = queue.cancelContentQueueItem(item.id);
  assert.equal(result.cancelled, true);
  assert.equal(result.item?.status, "cancelled");
  assert.deepEqual(queue.cancelContentQueueItem("missing"), { item: null, cancelled: false });
});

test("stale processing rows go back to the queue", () => {
  const { item } = queue.enqueueContent({ url: "https://example.com/s", kind: "web" });
  queue.claimContentQueueItem();
  assert.equal(queue.recoverStaleContentQueueItems(60_000), 0);
  assert.equal(queue.recoverStaleContentQueueItems(-60_000), 1);
  assert.equal(queue.getContentQueueItem(item.id)?.status, "queued");
});

// ── Processor ────────────────────────────────────────────────────────────────

test("a web item is fetched and written to memory", async () => {
  const { item } = queue.enqueueContent({ url: "https://example.com/doc", kind: "web" });

  const outcomes = await processor.processContentQueueBatch(5, {
    fetchWeb: async (url) => ({ text: `body of ${url}`, title: "Doc", provider: "jina-reader" }),
  });

  assert.equal(outcomes.length, 1);
  const outcome = outcomes[0];
  assert.equal(outcome.status, "done");
  const done = queue.getContentQueueItem(item.id);
  assert.equal(done?.status, "done");
  assert.ok(done?.resultMemoryId);

  const memory = await store.getMemory(done!.resultMemoryId!);
  assert.ok(memory);
  assert.equal(memory!.key, processor.contentQueueMemoryKey(item));
  assert.match(memory!.content, /^# Doc\nSource: https:\/\/example\.com\/doc/);
  assert.match(memory!.content, /body of https:\/\/example\.com\/doc/);
  assert.equal(memory!.metadata.sourceUrl, "https://example.com/doc");
  assert.equal(memory!.metadata.provider, "jina-reader");
});

test("re-processing the same URL updates the same memory entry", async () => {
  const deps = { fetchWeb: async () => ({ text: "v1" }) };
  queue.enqueueContent({ url: "https://example.com/same", kind: "web" });
  const [first] = await processor.processContentQueueBatch(1, deps);

  queue.enqueueContent({ url: "https://example.com/same", kind: "web" });
  const [second] = await processor.processContentQueueBatch(1, {
    fetchWeb: async () => ({ text: "v2" }),
  });

  assert.equal(first.status, "done");
  assert.equal(second.status, "done");
  if (first.status === "done" && second.status === "done") {
    assert.equal(second.memoryId, first.memoryId);
    const memory = await store.getMemory(second.memoryId);
    assert.match(memory!.content, /v2/);
  }
});

test("a video item goes through describeVideo with its focus hint", async () => {
  const { item } = queue.enqueueContent({
    url: "https://cdn.example.com/clip.mp4",
    kind: "video",
    focusHint: "what is on the whiteboard",
  });
  let seen: { url: string; hint: string | null } | null = null;

  const [outcome] = await processor.processContentQueueBatch(1, {
    describeVideo: async (url, hint) => {
      seen = { url, hint };
      return { text: "[Video 1]: a person writes on a whiteboard", provider: "video-bridge" };
    },
    fetchWeb: async () => {
      throw new Error("web fetch must not run for video items");
    },
  });

  assert.deepEqual(seen, { url: item.sourceUrl, hint: "what is on the whiteboard" });
  assert.equal(outcome.status, "done");
});

test("a thrown error is retried; a permanent error is not", async () => {
  queue.enqueueContent({ url: "https://example.com/transient", kind: "web" });
  const [transient] = await processor.processContentQueueBatch(1, {
    fetchWeb: async () => {
      throw new Error("upstream 503");
    },
  });
  assert.equal(transient.status, "failed");
  if (transient.status === "failed") assert.equal(transient.retrying, true);

  queue.enqueueContent({ url: "https://cdn.example.com/x.mp4", kind: "video" });
  const outcomes = await processor.processContentQueueBatch(5, {
    fetchWeb: async () => {
      throw new Error("still down");
    },
    describeVideo: async () => {
      throw new processor.ContentQueuePermanentError("Video Bridge is disabled");
    },
  });
  const video = outcomes.find((o) => o.item?.kind === "video");
  assert.equal(video?.status, "failed");
  assert.equal(video?.item?.status, "failed");
  if (video?.status === "failed") assert.equal(video.retrying, false);
});

test("an empty result fails permanently", async () => {
  queue.enqueueContent({ url: "https://example.com/empty", kind: "web" });
  const [outcome] = await processor.processContentQueueBatch(1, {
    fetchWeb: async () => ({ text: "   " }),
  });
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.item?.status, "failed");
});

test("very long content is truncated before it is stored", async () => {
  queue.enqueueContent({ url: "https://example.com/long", kind: "web" });
  const [outcome] = await processor.processContentQueueBatch(1, {
    fetchWeb: async () => ({ text: "x".repeat(processor.CONTENT_QUEUE_MAX_CONTENT_CHARS + 50) }),
  });
  assert.equal(outcome.status, "done");
  if (outcome.status === "done") {
    const memory = await store.getMemory(outcome.memoryId);
    assert.match(memory!.content, /\[truncated\]$/);
    assert.equal(memory!.metadata.truncated, true);
  }
});

// ── Routes ───────────────────────────────────────────────────────────────────

function postJson(url: string, body: unknown) {
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("POST /api/content-queue enqueues and flags duplicates", async () => {
  const created = await listRoute.POST(
    postJson("http://localhost/api/content-queue", { url: "https://example.com/r" })
  );
  assert.equal(created.status, 201);
  const createdBody = (await created.json()) as RouteJson;
  assert.equal(createdBody.item.kind, "web");
  assert.equal(createdBody.duplicate, false);

  const dup = await listRoute.POST(
    postJson("http://localhost/api/content-queue", { url: "https://example.com/r" })
  );
  assert.equal(dup.status, 200);
  assert.equal(((await dup.json()) as RouteJson).duplicate, true);
});

test("POST /api/content-queue rejects private, non-http and plain-http video URLs", async () => {
  for (const body of [
    { url: "http://127.0.0.1/admin" },
    { url: "http://169.254.169.254/latest/meta-data" },
    { url: "file:///etc/passwd" },
    { url: "https://user:pass@example.com/" },
    { url: "http://cdn.example.com/clip.mp4", kind: "video" },
    { url: "https://example.com", unknown: true },
  ]) {
    const response = await listRoute.POST(postJson("http://localhost/api/content-queue", body));
    assert.equal(response.status, 400, JSON.stringify(body));
  }
});

test("GET /api/content-queue lists and filters by status", async () => {
  const a = queue.enqueueContent({ url: "https://example.com/1", kind: "web" }).item;
  queue.enqueueContent({ url: "https://example.com/2", kind: "web" });
  queue.cancelContentQueueItem(a.id);

  const response = await listRoute.GET(
    new Request("http://localhost/api/content-queue?status=queued")
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as RouteJson;
  assert.equal(body.total, 1);
  assert.equal(body.data[0].sourceUrl, "https://example.com/2");

  const bad = await listRoute.GET(new Request("http://localhost/api/content-queue?status=nope"));
  assert.equal(bad.status, 400);
});

test("GET and DELETE /api/content-queue/[id]", async () => {
  const { item } = queue.enqueueContent({ url: "https://example.com/d", kind: "web" });

  const got = await itemRoute.GET(new Request("http://localhost/x"), params(item.id));
  assert.equal(got.status, 200);
  assert.equal(((await got.json()) as RouteJson).item.id, item.id);

  const missing = await itemRoute.GET(new Request("http://localhost/x"), params("nope"));
  assert.equal(missing.status, 404);

  const cancelled = await itemRoute.DELETE(new Request("http://localhost/x"), params(item.id));
  assert.equal(cancelled.status, 200);
  assert.equal(((await cancelled.json()) as RouteJson).item.status, "cancelled");

  const again = await itemRoute.DELETE(new Request("http://localhost/x"), params(item.id));
  assert.equal(again.status, 409);
});

test("POST /api/content-queue/[id]/process answers 404 / 409 when nothing can run", async () => {
  const missing = await processRoute.POST(new Request("http://localhost/x"), params("nope"));
  assert.equal(missing.status, 404);

  const { item } = queue.enqueueContent({ url: "https://example.com/p", kind: "web" });
  queue.cancelContentQueueItem(item.id);
  const cancelled = await processRoute.POST(new Request("http://localhost/x"), params(item.id));
  assert.equal(cancelled.status, 409);
});

test("process-now re-runs a failed item with a fresh attempt budget", async () => {
  const { item } = queue.enqueueContent({ url: "https://example.com/f", kind: "web" });
  queue.claimContentQueueItem();
  queue.markContentQueueFailed(item.id, "boom", { retryable: false });

  const outcome = await processor.processContentQueueItemNow(item.id, {
    fetchWeb: async () => ({ text: "recovered" }),
  });
  assert.equal(outcome?.status, "done");
  assert.equal(queue.getContentQueueItem(item.id)?.attempts, 1);
});
