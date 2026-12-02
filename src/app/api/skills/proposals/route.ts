import { NextResponse } from "next/server";
import { z } from "zod";
import { requireManagementAuth } from "@/lib/api/requireManagementAuth";
import {
  countPendingSkillProposals,
  listSkillProposals,
  SKILL_PROPOSAL_STATUSES,
} from "@/lib/db/skillProposals";
import { isSkillApprovalRequired } from "@/lib/skills/proposals";
import { sanitizeErrorMessage } from "@omniroute/open-sse/utils/error";

const listQuerySchema = z.object({
  status: z.enum(SKILL_PROPOSAL_STATUSES as [string, ...string[]]).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

/** GET /api/skills/proposals?status=pending — the skill install approval queue. */
export async function GET(request: Request) {
  // Proposals carry handler code and target every key's requests once approved.
  const authError = await requireManagementAuth(request, { alwaysRequireAuth: true });
  if (authError) return authError;

  const url = new URL(request.url);
  const parsed = listQuerySchema.safeParse({
    status: url.searchParams.get("status") || undefined,
    limit: url.searchParams.get("limit") || undefined,
  });
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid query parameters" }, { status: 400 });
  }

  try {
    const proposals = listSkillProposals({
      status: parsed.data.status as (typeof SKILL_PROPOSAL_STATUSES)[number] | undefined,
      limit: parsed.data.limit,
    });
    return NextResponse.json({
      data: proposals,
      pendingCount: countPendingSkillProposals(),
      approvalRequired: isSkillApprovalRequired(),
    });
  } catch (err: unknown) {
    const error = sanitizeErrorMessage(err instanceof Error ? err.message : String(err));
    return NextResponse.json({ error }, { status: 500 });
  }
}
