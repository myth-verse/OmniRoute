/**
 * POST /api/content-queue/[id]/process — process one queued (or failed) item right away
 * instead of waiting for the background job. Responds once the item is done or failed.
 */

import { NextResponse } from "next/server";

import { requireManagementAuth } from "@/lib/api/requireManagementAuth";
import { processContentQueueItemNow } from "@/lib/contentQueue/processor";
import { getContentQueueItem } from "@/lib/db/contentQueue";
import { sanitizeErrorMessage } from "@omniroute/open-sse/utils/error.ts";

export async function POST(request: Request, props: { params: Promise<{ id: string }> }) {
  const authError = await requireManagementAuth(request);
  if (authError) return authError;

  try {
    const { id } = await props.params;
    const outcome = await processContentQueueItemNow(id);
    if (!outcome) {
      const item = getContentQueueItem(id);
      if (!item) return NextResponse.json({ error: { message: "Not found" } }, { status: 404 });
      return NextResponse.json(
        { error: { message: `Item is ${item.status} and cannot be processed now` }, item },
        { status: 409 }
      );
    }
    return NextResponse.json(outcome);
  } catch (err: unknown) {
    const message = sanitizeErrorMessage(err instanceof Error ? err.message : String(err));
    return NextResponse.json({ error: { message } }, { status: 500 });
  }
}
