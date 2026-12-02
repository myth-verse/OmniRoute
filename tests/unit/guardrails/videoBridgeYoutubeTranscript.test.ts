import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { VideoBridgeGuardrail } from "../../../src/lib/guardrails/videoBridge.ts";
import {
  buildYoutubeSubtitleArgs,
  dedupeYoutubeCaptionCues,
  fetchYoutubeTranscript,
  mergeYoutubeCaptionCues,
  parseYoutubeTranscriptLanguages,
  parseYoutubeVideoId,
  renderYoutubeTranscript,
  YOUTUBE_TRANSCRIPT_MAX_RENDERED_CHARS,
  YoutubeTranscriptError,
  type YoutubeCommandRunner,
} from "../../../src/lib/guardrails/videoBridgeYoutubeTranscript.ts";
import {
  MODALITY_BRIDGE_DEFAULTS,
  resolveVideoYoutubeTranscriptRuntimeSettings,
} from "../../../src/shared/constants/modalityBridgeDefaults.ts";
import { updateSettingsSchema } from "../../../src/shared/validation/settingsSchemas.ts";

const VIDEO_ID = "dQw4w9WgXcQ";

test("parseYoutubeVideoId accepts allowlisted YouTube URL shapes", () => {
  for (const url of [
    `https://www.youtube.com/watch?v=${VIDEO_ID}`,
    `https://youtube.com/watch?v=${VIDEO_ID}&t=42s`,
    `https://m.youtube.com/watch?v=${VIDEO_ID}`,
    `https://music.youtube.com/watch?v=${VIDEO_ID}`,
    `https://youtu.be/${VIDEO_ID}?si=abc`,
    `https://www.youtube.com/shorts/${VIDEO_ID}`,
    `https://www.youtube.com/embed/${VIDEO_ID}`,
    `https://www.youtube.com/live/${VIDEO_ID}`,
    `https://www.youtube-nocookie.com/embed/${VIDEO_ID}`,
    `https://WWW.YOUTUBE.COM/watch?v=${VIDEO_ID}`,
  ]) {
    assert.equal(parseYoutubeVideoId(url), VIDEO_ID, url);
  }
});

test("parseYoutubeVideoId rejects look-alikes, other schemes and malformed ids", () => {
  for (const url of [
    `http://www.youtube.com/watch?v=${VIDEO_ID}`,
    `https://youtube.com.evil.example/watch?v=${VIDEO_ID}`,
    `https://evilyoutube.com/watch?v=${VIDEO_ID}`,
    `https://user:pass@www.youtube.com/watch?v=${VIDEO_ID}`,
    `https://www.youtube.com:8443/watch?v=${VIDEO_ID}`,
    `https://www.youtube.com/watch?v=short`,
    `https://www.youtube.com/watch?v=${VIDEO_ID}x`,
    `https://www.youtube.com/watch?v=--exec%20id`,
    `https://www.youtube.com/playlist?list=${VIDEO_ID}`,
    `https://www.youtube.com/shorts/${VIDEO_ID}/extra`,
    `https://youtu.be/`,
    `https://example.com/video.mp4`,
    `data:video/mp4;base64,AAAA`,
    "not a url",
  ]) {
    assert.equal(parseYoutubeVideoId(url), null, url);
  }
});

test("yt-dlp arguments never carry the caller URL and ignore local config", () => {
  const args = buildYoutubeSubtitleArgs(VIDEO_ID, ["en", "tr"], "/tmp/out");
  assert.equal(args[0], "--ignore-config");
  assert.ok(args.includes("--skip-download"));
  assert.equal(args[args.length - 2], "--");
  assert.equal(args[args.length - 1], `https://www.youtube.com/watch?v=${VIDEO_ID}`);
  assert.equal(args[args.indexOf("--sub-langs") + 1], "en,tr");
  assert.throws(() => buildYoutubeSubtitleArgs("--exec=id", ["en"], "/tmp/out"));
});

test("language preferences are validated, de-duplicated and bounded", () => {
  assert.deepEqual(parseYoutubeTranscriptLanguages("tr, en,pt-BR,tr"), ["tr", "en", "pt-BR"]);
  assert.deepEqual(parseYoutubeTranscriptLanguages("a,b,en;rm -rf,--exec"), ["en", "tr"]);
  assert.deepEqual(parseYoutubeTranscriptLanguages(undefined), ["en", "tr"]);
  assert.equal(parseYoutubeTranscriptLanguages("en,tr,de,fr,es,it").length, 4);
});

test("auto-caption rolling repeats and flash cues are removed, then merged into segments", () => {
  const deduped = dedupeYoutubeCaptionCues([
    { startSeconds: 0, endSeconds: 2, text: "hello there" },
    { startSeconds: 2, endSeconds: 2.01, text: "hello there" },
    { startSeconds: 2.01, endSeconds: 4, text: "hello there general kenobi" },
    { startSeconds: 4, endSeconds: 6, text: "general kenobi you are bold" },
  ]);
  assert.deepEqual(
    deduped.map((cue) => cue.text),
    ["hello there", "general kenobi", "you are bold"]
  );
  const merged = mergeYoutubeCaptionCues(
    [
      { startSeconds: 0, endSeconds: 10, text: "a" },
      { startSeconds: 10, endSeconds: 25, text: "b" },
      { startSeconds: 25, endSeconds: 40, text: "c" },
    ],
    30
  );
  assert.deepEqual(merged, [
    { startSeconds: 0, endSeconds: 25, text: "a b" },
    { startSeconds: 25, endSeconds: 40, text: "c" },
  ]);
});

const SAMPLE_VTT = `WEBVTT
Kind: captions
Language: en

00:00:00.000 --> 00:00:02.000 align:start position:0%
merhaba<00:00:01.000><c> dünya</c>

00:00:02.000 --> 00:00:02.010 align:start position:0%
merhaba dünya

00:00:02.010 --> 00:00:04.000 align:start position:0%
merhaba dünya
bugün video köprüsü
`;

test("fetchYoutubeTranscript runs yt-dlp, prefers the first available language and cleans up", async () => {
  let outputDir = "";
  let receivedArgs: readonly string[] = [];
  const runner: YoutubeCommandRunner = async (executable, args) => {
    assert.equal(executable, "yt-dlp");
    receivedArgs = args;
    outputDir = args[args.indexOf("--paths") + 1];
    await writeFile(join(outputDir, "subtitle.en.vtt"), SAMPLE_VTT);
    await writeFile(join(outputDir, "subtitle.tr.vtt"), SAMPLE_VTT.replaceAll("merhaba", "selam"));
    return { stdout: "", stderr: "" };
  };
  const result = await fetchYoutubeTranscript(VIDEO_ID, {
    languages: ["tr", "en"],
    runner,
    timeoutMs: 5_000,
  });
  assert.equal(result.language, "tr");
  assert.equal(result.cues.length, 1);
  assert.equal(result.cues[0].text, "selam dünya bugün video köprüsü");
  assert.ok(receivedArgs.includes(`https://www.youtube.com/watch?v=${VIDEO_ID}`));
  assert.equal(existsSync(outputDir), false, "temp dir must be removed");
});

test("fetchYoutubeTranscript maps failures to safe error codes", async () => {
  const missing: YoutubeCommandRunner = async () => {
    throw Object.assign(new Error("spawn yt-dlp ENOENT"), { code: "ENOENT" });
  };
  await assert.rejects(
    fetchYoutubeTranscript(VIDEO_ID, { languages: ["en"], runner: missing, timeoutMs: 1_000 }),
    (error: unknown) =>
      error instanceof YoutubeTranscriptError && error.code === "RUNTIME_UNAVAILABLE"
  );
  const failing: YoutubeCommandRunner = async () => {
    throw Object.assign(new Error("ERROR: private video secret-output"), { code: 1 });
  };
  await assert.rejects(
    fetchYoutubeTranscript(VIDEO_ID, { languages: ["en"], runner: failing, timeoutMs: 1_000 }),
    (error: unknown) =>
      error instanceof YoutubeTranscriptError &&
      error.code === "COMMAND_FAILED" &&
      !error.message.includes("secret-output")
  );
  const empty: YoutubeCommandRunner = async () => ({ stdout: "", stderr: "" });
  await assert.rejects(
    fetchYoutubeTranscript(VIDEO_ID, { languages: ["en"], runner: empty, timeoutMs: 1_000 }),
    (error: unknown) => error instanceof YoutubeTranscriptError && error.code === "NO_CAPTIONS"
  );
});

test("rendered transcript is bounded and its log shadow carries no caption text", () => {
  const cues = Array.from({ length: 2_000 }, (_, index) => ({
    startSeconds: index * 30,
    endSeconds: index * 30 + 29,
    text: `secret caption number ${index} `.repeat(4),
  }));
  const rendered = renderYoutubeTranscript(1, VIDEO_ID, { cues, language: "en" });
  assert.ok(rendered.truncated);
  assert.ok(rendered.description.length <= YOUTUBE_TRANSCRIPT_MAX_RENDERED_CHARS + 100);
  assert.ok(rendered.description.includes("secret caption number 0"));
  assert.ok(!rendered.descriptionRedacted.includes("secret caption"));
  assert.ok(rendered.descriptionRedacted.includes("redacted-video-transcript"));
});

test("YouTube transcript settings are off by default and validated", () => {
  assert.equal(MODALITY_BRIDGE_DEFAULTS.videoYoutubeTranscriptEnabled, false);
  assert.deepEqual(resolveVideoYoutubeTranscriptRuntimeSettings({}), {
    enabled: false,
    languages: "en,tr",
  });
  assert.deepEqual(
    resolveVideoYoutubeTranscriptRuntimeSettings({
      modalityBridgeVideoYoutubeTranscriptEnabled: true,
      modalityBridgeVideoYoutubeTranscriptLanguages: "tr",
    }),
    { enabled: true, languages: "tr" }
  );
  assert.equal(
    updateSettingsSchema.safeParse({
      modalityBridgeVideoYoutubeTranscriptEnabled: true,
      modalityBridgeVideoYoutubeTranscriptLanguages: "tr,en",
    }).success,
    true
  );
  assert.equal(
    updateSettingsSchema.safeParse({ modalityBridgeVideoYoutubeTranscriptLanguages: "en;id" })
      .success,
    false
  );
});

function youtubeRequest() {
  return {
    model: "example/text-only",
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "Bu videoyu özetle" },
          { type: "video_url", video_url: { url: `https://youtu.be/${VIDEO_ID}` } },
        ],
      },
    ],
  };
}

test("guardrail replaces an opted-in YouTube link with its transcript and a redaction shadow", async () => {
  const fetchedIds: string[] = [];
  const guardrail = new VideoBridgeGuardrail({
    deps: {
      getSettings: async () => ({
        modalityBridgeVideoEnabled: true,
        modalityBridgeVideoYoutubeTranscriptEnabled: true,
        modalityBridgeVideoYoutubeTranscriptLanguages: "tr",
        modalityBridgeCacheEnabled: false,
      }),
      getCapabilities: () => ({ supportsVideo: false }),
      selectVisionModel: async () => {
        throw new Error("frame pipeline must not run for a YouTube transcript");
      },
      fetchYoutubeTranscript: async (videoId, options) => {
        fetchedIds.push(videoId);
        assert.deepEqual(options.languages, ["tr"]);
        return {
          language: "tr",
          cues: [{ startSeconds: 0, endSeconds: 12, text: "gizli altyazı cümlesi" }],
        };
      },
    },
  });
  const result = await guardrail.preCall(youtubeRequest(), {});
  assert.deepEqual(fetchedIds, [VIDEO_ID]);
  const body = JSON.stringify(result.modifiedPayload);
  assert.ok(body.includes("gizli altyazı cümlesi"));
  assert.ok(body.includes("source=youtube-captions"));
  assert.ok(!body.includes("youtu.be"), "the video part must be replaced");
  assert.equal(result.meta?.videosReplaced, 1);
  assert.equal(result.meta?.transcriptCuesApplied, 1);
  assert.ok(result.meta?.videoBridgeObserved);
  const entries = result.meta?.videoBridgeLogRedaction as Array<{ redactedText: string }>;
  assert.equal(entries.length, 1);
  assert.ok(!entries[0].redactedText.includes("gizli altyazı"));
});

test("guardrail leaves YouTube links to the old path when the operator has not opted in", async () => {
  let fetched = false;
  const guardrail = new VideoBridgeGuardrail({
    deps: {
      getSettings: async () => ({
        modalityBridgeVideoEnabled: true,
        modalityBridgeCacheEnabled: false,
      }),
      getCapabilities: () => ({ supportsVideo: false }),
      selectVisionModel: async () => null,
      fetchYoutubeTranscript: async () => {
        fetched = true;
        throw new Error("must not be called");
      },
    },
  });
  await guardrail.preCall(youtubeRequest(), {});
  assert.equal(fetched, false);
});

test("guardrail falls back safely when captions cannot be fetched", async () => {
  const guardrail = new VideoBridgeGuardrail({
    deps: {
      getSettings: async () => ({
        modalityBridgeVideoEnabled: true,
        modalityBridgeVideoYoutubeTranscriptEnabled: true,
        modalityBridgeCacheEnabled: false,
      }),
      getCapabilities: () => ({ supportsVideo: false }),
      fetchYoutubeTranscript: async () => {
        throw new YoutubeTranscriptError("RUNTIME_UNAVAILABLE", "yt-dlp is not installed");
      },
    },
  });
  const result = await guardrail.preCall(youtubeRequest(), {});
  assert.equal(result.block, false);
  assert.equal(result.meta?.failures, 1);
  assert.ok(
    JSON.stringify(result.modifiedPayload).includes("YouTube transcript could not be fetched")
  );
});
