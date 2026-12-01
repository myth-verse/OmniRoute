/**
 * /api/content-queue — sources (web pages, videos) queued for processing into memory.
 *
 * GET  ?status=&limit=&offset=  list queue items (newest first)
 * POST { url, kind?, priority?, focusHint?, maxAttempts? }  enqueue a source
 *
 * Processing runs in the background `content_queue` job (src/lib/jobs/contentQueueJob.ts),
 * or on demand through POST /api/content-queue/[id]/process.
 */

import { NextResponse } from "next/server";

import { requireManagementAuth } from "@/lib/api/requireManagementAuth";
import { enqueueContent, listContentQueue } from "@/lib/db/contentQueue";
import {
  ContentQueueEnqueueSchema,
  ContentQueueListQuerySchema,
} from "@/shared/schemas/contentQueue";
import { isValidationFailure, validateBody } from "@/shared/validation/helpers";
import { sanitizeErrorMessage } from "@omniroute/open-sse/utils/error.ts";

function serverError(err: unknown): Response {
  const message = sanitizeErrorMessage(err instanceof Error ? err.message : String(err));
  return NextResponse.json({ error: { message } }, { status: 500 });
}

export async function GET(request: Request) {
  const authError = await requireManagementAuth(request);
  if (authError) return authError;

  const params = Object.fromEntries(new URL(request.url).searchParams.entries());
  const parsed = ContentQueueListQuerySchema.safeParse(params);
  if (!parsed.success) {
    return NextResponse.json(
      { error: { message: "Invalid query", details: parsed.error.issues } },
      { status: 400 }
    );
  }

  try {
    const { items, total } = listContentQueue(parsed.data);
    return NextResponse.json({
      data: items,
      total,
      limit: parsed.data.limit,
      offset: parsed.data.offset,
    });
  } catch (err: unknown) {
    return serverError(err);
  }
}

export async function POST(request: Request) {
  const authError = await requireManagementAuth(request);
  if (authError) return authError;

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return NextResponse.json({ error: { message: "Invalid JSON body" } }, { status: 400 });
  }

  const validation = validateBody(ContentQueueEnqueueSchema, rawBody);
  if (isValidationFailure(validation)) {
    return NextResponse.json({ error: validation.error }, { status: 400 });
  }

  try {
    const { item, duplicate } = enqueueContent(validation.data);
    return NextResponse.json({ item, duplicate }, { status: duplicate ? 200 : 201 });
  } catch (err: unknown) {
    return serverError(err);
  }
}
