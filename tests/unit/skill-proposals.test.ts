// Skill install approval queue (SKILL_APPROVAL_REQUIRED, default on).
//
// Install routes queue a pending proposal instead of registering the skill; the
// skill is registered only when the proposal is approved, never when it is
// rejected, and a decided proposal cannot be decided again.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-skill-proposals-"));
const originalDataDir = process.env.DATA_DIR;
const originalApprovalFlag = process.env.SKILL_APPROVAL_REQUIRED;
process.env.DATA_DIR = tmpDir;
delete process.env.SKILL_APPROVAL_REQUIRED;

const { createManagementSessionHeaders } = await import("../helpers/managementSession.ts");
const core = await import("../../src/lib/db/core.ts");
const settingsDb = await import("../../src/lib/db/settings.ts");
const featureFlagsDb = await import("../../src/lib/db/featureFlags.ts");
const proposalsDb = await import("../../src/lib/db/skillProposals.ts");
const { GLOBAL_SKILL_OWNER_ID, skillRegistry } = await import("../../src/lib/skills/registry.ts");
const { isAlwaysProtectedPath } = await import("../../src/server/authz/routeGuard.ts");
const installRoute = await import("../../src/app/api/skills/install/route.ts");
const marketplaceInstallRoute =
  await import("../../src/app/api/skills/marketplace/install/route.ts");
const proposalsRoute = await import("../../src/app/api/skills/proposals/route.ts");
const approveRoute = await import("../../src/app/api/skills/proposals/[id]/approve/route.ts");
const rejectRoute = await import("../../src/app/api/skills/proposals/[id]/reject/route.ts");

const BASE = "http://localhost:20128";

function clearSkillRegistry() {
  skillRegistry.registeredSkills?.clear?.();
  skillRegistry.versionCache?.clear?.();
  skillRegistry.loadedApiKeyIds?.clear?.();
  skillRegistry.invalidateCache();
}

function resetStorage() {
  core.resetDbInstance();
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.mkdirSync(tmpDir, { recursive: true });
  clearSkillRegistry();
  core.getDbInstance();
  featureFlagsDb.clearFeatureFlagOverrideCache();
}

async function post(pathname: string, body: unknown = {}): Promise<Request> {
  return new Request(`${BASE}${pathname}`, {
    method: "POST",
    headers: await createManagementSessionHeaders({ "content-type": "application/json" }),
    body: JSON.stringify(body),
  });
}

async function get(pathname: string): Promise<Request> {
  return new Request(`${BASE}${pathname}`, { headers: await createManagementSessionHeaders() });
}

const params = (id: string) => ({ params: Promise.resolve({ id }) });

const MANIFEST = {
  name: "summarizeNotes",
  version: "1.2.0",
  description: "Summarize meeting notes",
  schema: { input: { text: "string" }, output: { summary: "string" } },
  handlerCode: "summarize-notes-handler",
};

async function queueManualInstall(): Promise<string> {
  const res = await installRoute.POST(await post("/api/skills/install", MANIFEST));
  const body = (await res.json()) as { status: string; proposalId: string };
  assert.equal(res.status, 202);
  assert.equal(body.status, "pending");
  return body.proposalId;
}

function installedSkillNames(): string[] {
  const rows = core
    .getDbInstance()
    .prepare("SELECT name FROM skills ORDER BY name")
    .all() as Array<{
    name: string;
  }>;
  return rows.map((row) => row.name);
}

test.beforeEach(async () => {
  resetStorage();
  await settingsDb.updateSettings({ skillsProvider: "skillsmp", requireLogin: false });
});

test.after(() => {
  core.resetDbInstance();
  clearSkillRegistry();
  process.env.DATA_DIR = originalDataDir;
  if (originalApprovalFlag === undefined) delete process.env.SKILL_APPROVAL_REQUIRED;
  else process.env.SKILL_APPROVAL_REQUIRED = originalApprovalFlag;
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("manual install queues a pending proposal and registers nothing", async () => {
  const proposalId = await queueManualInstall();

  assert.deepEqual(installedSkillNames(), []);
  const proposal = proposalsDb.getSkillProposal(proposalId);
  assert.equal(proposal?.status, "pending");
  assert.equal(proposal?.source, "manual");
  assert.equal(proposal?.kind, "skill");
  assert.equal(proposal?.payload.handler, "summarize-notes-handler");

  const listRes = await proposalsRoute.GET(await get("/api/skills/proposals?status=pending"));
  const list = (await listRes.json()) as {
    data: Array<{ id: string }>;
    pendingCount: number;
    approvalRequired: boolean;
  };
  assert.equal(listRes.status, 200);
  assert.deepEqual(
    list.data.map((p) => p.id),
    [proposalId]
  );
  assert.equal(list.pendingCount, 1);
  assert.equal(list.approvalRequired, true);
});

test("approving a proposal registers exactly the queued skill", async () => {
  const proposalId = await queueManualInstall();

  const res = await approveRoute.POST(
    await post(`/api/skills/proposals/${proposalId}/approve`),
    params(proposalId)
  );
  const body = (await res.json()) as {
    proposal: { status: string; installedSkillId: string; decidedAt: string };
  };

  assert.equal(res.status, 200);
  assert.equal(body.proposal.status, "approved");
  assert.ok(body.proposal.decidedAt);
  const skill = skillRegistry.getSkill(body.proposal.installedSkillId);
  assert.equal(skill?.name, "summarizeNotes");
  assert.equal(skill?.version, "1.2.0");
  assert.equal(skill?.handler, "summarize-notes-handler");
  assert.equal(skill?.apiKeyId, GLOBAL_SKILL_OWNER_ID);
  assert.equal(proposalsDb.countPendingSkillProposals(), 0);
});

test("rejecting a proposal installs nothing", async () => {
  const proposalId = await queueManualInstall();

  const res = await rejectRoute.POST(
    await post(`/api/skills/proposals/${proposalId}/reject`, { note: "not needed" }),
    params(proposalId)
  );
  const body = (await res.json()) as { proposal: { status: string; decisionNote: string } };

  assert.equal(res.status, 200);
  assert.equal(body.proposal.status, "rejected");
  assert.equal(body.proposal.decisionNote, "not needed");
  assert.deepEqual(installedSkillNames(), []);
});

test("a decided proposal answers 409 and is not installed twice", async () => {
  const proposalId = await queueManualInstall();
  await approveRoute.POST(
    await post(`/api/skills/proposals/${proposalId}/approve`),
    params(proposalId)
  );

  const again = await approveRoute.POST(
    await post(`/api/skills/proposals/${proposalId}/approve`),
    params(proposalId)
  );
  const reject = await rejectRoute.POST(
    await post(`/api/skills/proposals/${proposalId}/reject`),
    params(proposalId)
  );

  assert.equal(again.status, 409);
  assert.equal(reject.status, 409);
  assert.deepEqual(installedSkillNames(), ["summarizeNotes"]);
  assert.equal(proposalsDb.getSkillProposal(proposalId)?.status, "approved");
});

test("an unknown proposal answers 404", async () => {
  const res = await approveRoute.POST(
    await post("/api/skills/proposals/missing/approve"),
    params("missing")
  );
  assert.equal(res.status, 404);
});

test("a decision body that is not JSON answers 400", async () => {
  const proposalId = await queueManualInstall();
  const req = new Request(`${BASE}/api/skills/proposals/${proposalId}/approve`, {
    method: "POST",
    headers: await createManagementSessionHeaders({ "content-type": "application/json" }),
    body: "not-json",
  });

  const res = await approveRoute.POST(req, params(proposalId));

  assert.equal(res.status, 400);
  assert.equal(proposalsDb.getSkillProposal(proposalId)?.status, "pending");
});

test("an approved proposal whose install throws is marked failed", async () => {
  const proposal = proposalsDb.createSkillProposal({
    source: "manual",
    payload: {
      name: "",
      version: "1.0.0",
      description: "",
      schema: { input: {}, output: {} },
      handler: "h",
      apiKeyId: GLOBAL_SKILL_OWNER_ID,
    },
  });

  const res = await approveRoute.POST(
    await post(`/api/skills/proposals/${proposal.id}/approve`),
    params(proposal.id)
  );

  assert.equal(res.status, 500);
  const stored = proposalsDb.getSkillProposal(proposal.id);
  assert.equal(stored?.status, "failed");
  assert.ok(stored?.error);
  assert.deepEqual(installedSkillNames(), []);
});

test("marketplace installs are queued too", async () => {
  const res = await marketplaceInstallRoute.POST(
    await post("/api/skills/marketplace/install", {
      name: "release-notes",
      description: "Draft release notes",
      skillMdContent: "# Release Notes",
      version: "1.0.0",
    })
  );
  const body = (await res.json()) as { status: string; proposalId: string };

  assert.equal(res.status, 202);
  const proposal = proposalsDb.getSkillProposal(body.proposalId);
  assert.equal(proposal?.source, "skillsmp");
  assert.equal(proposal?.payload.sourceProvider, "skillsmp");
  assert.deepEqual(installedSkillNames(), []);
});

test("with SKILL_APPROVAL_REQUIRED off, install registers immediately", async () => {
  featureFlagsDb.setFeatureFlagOverride("SKILL_APPROVAL_REQUIRED", "false");

  const res = await installRoute.POST(await post("/api/skills/install", MANIFEST));
  const body = (await res.json()) as { status: string; id: string };

  assert.equal(res.status, 200);
  assert.equal(body.status, "installed");
  assert.equal(skillRegistry.getSkill(body.id)?.name, "summarizeNotes");
  assert.equal(proposalsDb.listSkillProposals().length, 0);
});

test("the proposal routes require auth even with login disabled", async () => {
  assert.equal(isAlwaysProtectedPath("/api/skills/proposals"), true);
  assert.equal(isAlwaysProtectedPath("/api/skills/proposals/abc/approve"), true);

  const anonymousList = await proposalsRoute.GET(new Request(`${BASE}/api/skills/proposals`));
  const anonymousApprove = await approveRoute.POST(
    new Request(`${BASE}/api/skills/proposals/abc/approve`, { method: "POST", body: "{}" }),
    params("abc")
  );

  assert.equal(anonymousList.status, 401);
  assert.equal(anonymousApprove.status, 401);
});
