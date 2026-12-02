import { NextResponse } from "next/server";
import { z } from "zod";
import { requireManagementAuth } from "@/lib/api/requireManagementAuth";
import type { ProposalDecisionResult } from "@/lib/skills/proposals";
import { sanitizeErrorMessage } from "@omniroute/open-sse/utils/error";

const decisionBodySchema = z.object({ note: z.string().max(1000).optional() }).strict();

/**
 * Shared handler for POST /api/skills/proposals/[id]/{approve,reject}.
 * The body is optional: `{}` or no body at all, or `{ note }`.
 */
export async function handleProposalDecision(
  request: Request,
  params: Promise<{ id: string }>,
  decide: (
    id: string,
    note: string | null
  ) => Promise<ProposalDecisionResult> | ProposalDecisionResult
) {
  const authError = await requireManagementAuth(request, { alwaysRequireAuth: true });
  if (authError) return authError;

  const { id } = await params;
  let rawBody: unknown = {};
  const text = await request.text();
  if (text.trim()) {
    try {
      rawBody = JSON.parse(text);
    } catch {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
    }
  }
  const parsed = decisionBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }

  try {
    const result = await decide(id, parsed.data.note ?? null);
    if (result.ok) return NextResponse.json({ success: true, proposal: result.proposal });
    if (result.reason === "not_found") {
      return NextResponse.json({ error: "Proposal not found" }, { status: 404 });
    }
    if (result.reason === "not_pending") {
      return NextResponse.json({ error: "Proposal is no longer pending" }, { status: 409 });
    }
    return NextResponse.json(
      { error: sanitizeErrorMessage(result.error || "Install failed") },
      { status: 500 }
    );
  } catch (err: unknown) {
    const error = sanitizeErrorMessage(err instanceof Error ? err.message : String(err));
    return NextResponse.json({ error }, { status: 500 });
  }
}
