/**
 * /api/content-queue/[id]
 *
 * GET     one queue item
 * DELETE  cancel a queued or failed item (processing/done items are left as they are → 409)
 */

import { NextResponse } from "next/server";

import { requireManagementAuth } from "@/lib/api/requireManagementAuth";
import { cancelContentQueueItem, getContentQueueItem } from "@/lib/db/contentQueue";
import { sanitizeErrorMessage } from "@omniroute/open-sse/utils/error.ts";

function serverError(err: unknown): Response {
  const message = sanitizeErrorMessage(err instanceof Error ? err.message : String(err));
  return NextResponse.json({ error: { message } }, { status: 500 });
}

export async function GET(request: Request, props: { params: Promise<{ id: string }> }) {
  const authError = await requireManagementAuth(request);
  if (authError) return authError;

  try {
    const { id } = await props.params;
    const item = getContentQueueItem(id);
    if (!item) return NextResponse.json({ error: { message: "Not found" } }, { status: 404 });
    return NextResponse.json({ item });
  } catch (err: unknown) {
    return serverError(err);
  }
}

export async function DELETE(request: Request, props: { params: Promise<{ id: string }> }) {
  const authError = await requireManagementAuth(request);
  if (authError) return authError;

  try {
    const { id } = await props.params;
    const { item, cancelled } = cancelContentQueueItem(id);
    if (!item) return NextResponse.json({ error: { message: "Not found" } }, { status: 404 });
    if (!cancelled) {
      return NextResponse.json(
        { error: { message: `Item is ${item.status} and cannot be cancelled` }, item },
        { status: 409 }
      );
    }
    return NextResponse.json({ item });
  } catch (err: unknown) {
    return serverError(err);
  }
}
