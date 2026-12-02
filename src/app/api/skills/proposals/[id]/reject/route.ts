import { rejectSkillProposal } from "@/lib/skills/proposals";
import { handleProposalDecision } from "@/lib/api/skillProposalDecision";

/** POST /api/skills/proposals/[id]/reject — drop the proposal without installing it. */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return handleProposalDecision(request, params, (id, note) =>
    rejectSkillProposal(id, "dashboard", note)
  );
}
