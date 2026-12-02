/**
 * Skill install approval queue.
 *
 * Install routes call `submitSkillInstall()`. With SKILL_APPROVAL_REQUIRED on
 * (the default) the registry input is stored as a pending proposal and nothing
 * is registered; an operator then approves or rejects it from the dashboard.
 * With the flag off the skill is registered immediately, as before.
 */

import {
  createSkillProposal,
  decideSkillProposal,
  getSkillProposal,
  recordSkillProposalInstall,
  type SkillProposal,
  type SkillProposalPayload,
  type SkillProposalSource,
} from "@/lib/db/skillProposals";
import { isFeatureFlagEnabled } from "@/shared/utils/featureFlags";
import { skillRegistry } from "./registry";

export const SKILL_APPROVAL_FLAG = "SKILL_APPROVAL_REQUIRED";

export function isSkillApprovalRequired(): boolean {
  return isFeatureFlagEnabled(SKILL_APPROVAL_FLAG);
}

export type SubmitSkillInstallResult =
  { status: "pending"; proposalId: string } | { status: "installed"; id: string };

export async function submitSkillInstall(
  payload: SkillProposalPayload,
  options: { source: SkillProposalSource; requestedBy?: string | null }
): Promise<SubmitSkillInstallResult> {
  if (isSkillApprovalRequired()) {
    const proposal = createSkillProposal({
      kind: "skill",
      source: options.source,
      payload,
      requestedBy: options.requestedBy,
    });
    return { status: "pending", proposalId: proposal.id };
  }
  const skill = await skillRegistry.register(payload);
  return { status: "installed", id: skill.id };
}

export type ProposalDecisionResult =
  | { ok: true; proposal: SkillProposal }
  | { ok: false; reason: "not_found" | "not_pending" | "install_failed"; error?: string };

export async function approveSkillProposal(
  id: string,
  decidedBy?: string | null,
  note?: string | null
): Promise<ProposalDecisionResult> {
  const proposal = getSkillProposal(id);
  if (!proposal) return { ok: false, reason: "not_found" };
  if (proposal.kind !== "skill") return { ok: false, reason: "not_pending" };
  // Claim the row first so a concurrent approve/reject cannot also act on it.
  if (!decideSkillProposal(id, { status: "approved", decidedBy, note })) {
    return { ok: false, reason: "not_pending" };
  }
  try {
    const skill = await skillRegistry.register(proposal.payload);
    recordSkillProposalInstall(id, { installedSkillId: skill.id });
  } catch (err: unknown) {
    const error = err instanceof Error ? err.message : String(err);
    recordSkillProposalInstall(id, { error });
    return { ok: false, reason: "install_failed", error };
  }
  return { ok: true, proposal: getSkillProposal(id) as SkillProposal };
}

export function rejectSkillProposal(
  id: string,
  decidedBy?: string | null,
  note?: string | null
): ProposalDecisionResult {
  const proposal = getSkillProposal(id);
  if (!proposal) return { ok: false, reason: "not_found" };
  if (!decideSkillProposal(id, { status: "rejected", decidedBy, note })) {
    return { ok: false, reason: "not_pending" };
  }
  return { ok: true, proposal: getSkillProposal(id) as SkillProposal };
}

/**
 * HTTP shape shared by the install routes: 202 + proposalId while the install
 * waits for approval, 200 + skill id when it was registered right away.
 */
export function skillInstallResponse(result: SubmitSkillInstallResult): Response {
  if (result.status === "pending") {
    return Response.json(
      { success: true, status: "pending", proposalId: result.proposalId },
      { status: 202 }
    );
  }
  return Response.json({ success: true, status: "installed", id: result.id });
}
