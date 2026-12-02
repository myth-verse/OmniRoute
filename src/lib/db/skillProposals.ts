/**
 * Database module: skill_proposals — the approval queue behind skill installs.
 *
 * An install route stores the exact registry input as a `pending` row; the
 * dashboard approves (the skill is registered) or rejects it. Status changes
 * out of `pending` are conditional (`WHERE status = 'pending'`) so two
 * concurrent decisions on the same row cannot both win.
 */

import { randomUUID } from "node:crypto";
import { getDbInstance } from "./core";

export type SkillProposalKind = "skill" | "agent";
export type SkillProposalStatus = "pending" | "approved" | "rejected" | "failed";
export type SkillProposalSource = "manual" | "skillsmp" | "skillssh";

export const SKILL_PROPOSAL_STATUSES: ReadonlyArray<SkillProposalStatus> = [
  "pending",
  "approved",
  "rejected",
  "failed",
];

export interface SkillProposalPayload {
  name: string;
  version: string;
  description: string;
  schema: { input: Record<string, unknown>; output: Record<string, unknown> };
  handler: string;
  apiKeyId: string;
  enabled?: boolean;
  mode?: "on" | "off" | "auto";
  sourceProvider?: "skillsmp" | "skillssh" | "local";
  tags?: string[];
  installCount?: number;
}

export interface SkillProposal {
  id: string;
  kind: SkillProposalKind;
  source: SkillProposalSource;
  name: string;
  version: string;
  description: string;
  payload: SkillProposalPayload;
  status: SkillProposalStatus;
  requestedBy: string | null;
  decidedBy: string | null;
  decisionNote: string | null;
  installedSkillId: string | null;
  error: string | null;
  createdAt: string;
  decidedAt: string | null;
}

interface SkillProposalRow {
  id: string;
  kind: string;
  source: string;
  name: string;
  version: string;
  description: string | null;
  payload: string;
  status: string;
  requested_by: string | null;
  decided_by: string | null;
  decision_note: string | null;
  installed_skill_id: string | null;
  error: string | null;
  created_at: string;
  decided_at: string | null;
}

const DEFAULT_LIST_LIMIT = 100;
const MAX_LIST_LIMIT = 500;

function toProposal(row: SkillProposalRow): SkillProposal {
  return {
    id: row.id,
    kind: row.kind as SkillProposalKind,
    source: row.source as SkillProposalSource,
    name: row.name,
    version: row.version,
    description: row.description || "",
    payload: JSON.parse(row.payload) as SkillProposalPayload,
    status: row.status as SkillProposalStatus,
    requestedBy: row.requested_by,
    decidedBy: row.decided_by,
    decisionNote: row.decision_note,
    installedSkillId: row.installed_skill_id,
    error: row.error,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
  };
}

export function createSkillProposal(input: {
  kind?: SkillProposalKind;
  source: SkillProposalSource;
  payload: SkillProposalPayload;
  requestedBy?: string | null;
}): SkillProposal {
  const db = getDbInstance();
  const id = randomUUID();
  const createdAt = new Date().toISOString();
  const kind = input.kind || "skill";
  db.prepare(
    `INSERT INTO skill_proposals (id, kind, source, name, version, description, payload, status, requested_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`
  ).run(
    id,
    kind,
    input.source,
    input.payload.name,
    input.payload.version,
    input.payload.description || null,
    JSON.stringify(input.payload),
    input.requestedBy || null,
    createdAt
  );
  return getSkillProposal(id) as SkillProposal;
}

export function getSkillProposal(id: string): SkillProposal | null {
  const row = getDbInstance().prepare("SELECT * FROM skill_proposals WHERE id = ?").get(id) as
    SkillProposalRow | undefined;
  return row ? toProposal(row) : null;
}

export function listSkillProposals(
  options: { status?: SkillProposalStatus; limit?: number } = {}
): SkillProposal[] {
  const limit = Math.min(Math.max(1, options.limit || DEFAULT_LIST_LIMIT), MAX_LIST_LIMIT);
  const db = getDbInstance();
  const rows = options.status
    ? (db
        .prepare(
          "SELECT * FROM skill_proposals WHERE status = ? ORDER BY created_at DESC, rowid DESC LIMIT ?"
        )
        .all(options.status, limit) as SkillProposalRow[])
    : (db
        .prepare("SELECT * FROM skill_proposals ORDER BY created_at DESC, rowid DESC LIMIT ?")
        .all(limit) as SkillProposalRow[]);
  return rows.map(toProposal);
}

export function countPendingSkillProposals(): number {
  const row = getDbInstance()
    .prepare("SELECT COUNT(*) AS cnt FROM skill_proposals WHERE status = 'pending'")
    .get() as { cnt: number };
  return row.cnt;
}

/**
 * Move a pending proposal to a decided status. Returns false when the row does
 * not exist or is no longer pending (another decision got there first).
 */
export function decideSkillProposal(
  id: string,
  decision: {
    status: Exclude<SkillProposalStatus, "pending">;
    decidedBy?: string | null;
    note?: string | null;
  }
): boolean {
  const result = getDbInstance()
    .prepare(
      `UPDATE skill_proposals
          SET status = ?, decided_by = ?, decision_note = ?, decided_at = ?
        WHERE id = ? AND status = 'pending'`
    )
    .run(
      decision.status,
      decision.decidedBy || null,
      decision.note || null,
      new Date().toISOString(),
      id
    ) as { changes: number };
  return result.changes === 1;
}

/** Record the outcome of installing an approved proposal. */
export function recordSkillProposalInstall(
  id: string,
  outcome: { installedSkillId: string } | { error: string }
): void {
  const db = getDbInstance();
  if ("installedSkillId" in outcome) {
    db.prepare("UPDATE skill_proposals SET installed_skill_id = ?, error = NULL WHERE id = ?").run(
      outcome.installedSkillId,
      id
    );
  } else {
    db.prepare("UPDATE skill_proposals SET status = 'failed', error = ? WHERE id = ?").run(
      outcome.error,
      id
    );
  }
}
