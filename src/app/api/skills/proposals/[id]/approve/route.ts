import { approveSkillProposal } from "@/lib/skills/proposals";
import { handleProposalDecision } from "@/lib/api/skillProposalDecision";

/** POST /api/skills/proposals/[id]/approve — register the proposed skill. */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return handleProposalDecision(request, params, (id, note) =>
    approveSkillProposal(id, "dashboard", note)
  );
}
