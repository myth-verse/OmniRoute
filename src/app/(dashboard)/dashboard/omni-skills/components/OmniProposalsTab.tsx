"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import Button from "@/shared/components/Button";
import { Card } from "@/shared/components";
import type { JSX } from "react";

export interface SkillProposalView {
  id: string;
  source: string;
  name: string;
  version: string;
  description: string;
  createdAt: string;
  payload: { handler?: string };
}

interface OmniProposalsTabProps {
  /** Called after a decision so the page can refresh the skills list and the pending count. */
  onDecided: () => Promise<void> | void;
}

export function OmniProposalsTab({ onDecided }: OmniProposalsTabProps): JSX.Element {
  const t = useTranslations("skills");
  const [proposals, setProposals] = useState<SkillProposalView[]>([]);
  const [approvalRequired, setApprovalRequired] = useState(true);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ type: "success" | "error"; message: string } | null>(null);

  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/skills/proposals?status=pending")
      .then(async (res) => {
        const data = (await res.json()) as {
          data?: SkillProposalView[];
          approvalRequired?: boolean;
          error?: string;
        };
        if (cancelled) return;
        if (!res.ok) {
          setNotice({ type: "error", message: data.error || t("proposalDecisionError") });
          return;
        }
        setProposals(data.data || []);
        setApprovalRequired(data.approvalRequired !== false);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setNotice({
          type: "error",
          message: err instanceof Error ? err.message : t("proposalDecisionError"),
        });
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [reloadKey, t]);

  const decide = async (proposal: SkillProposalView, action: "approve" | "reject") => {
    setBusyId(proposal.id);
    setNotice(null);
    try {
      const res = await fetch(
        `/api/skills/proposals/${encodeURIComponent(proposal.id)}/${action}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        }
      );
      const data = (await res.json()) as { error?: string };
      if (res.ok) {
        setNotice({
          type: "success",
          message: `${proposal.name}: ${t(action === "approve" ? "proposalApproved" : "proposalRejected")}`,
        });
      } else {
        setNotice({ type: "error", message: data.error || t("proposalDecisionError") });
      }
    } catch (err) {
      setNotice({
        type: "error",
        message: err instanceof Error ? err.message : t("proposalDecisionError"),
      });
    } finally {
      setBusyId(null);
      setReloadKey((key) => key + 1);
      await onDecided();
    }
  };

  if (loading) {
    return (
      <Card>
        <p className="text-sm text-text-muted">{t("loading")}...</p>
      </Card>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      {!approvalRequired && (
        <div className="p-3 rounded-lg text-sm bg-warning/10 text-warning">
          {t("approvalDisabledNotice")}
        </div>
      )}
      {notice && (
        <div
          role="status"
          className={`p-3 rounded-lg text-sm ${
            notice.type === "success" ? "bg-success/10 text-success" : "bg-error/10 text-error"
          }`}
        >
          {notice.message}
        </div>
      )}
      {proposals.length === 0 ? (
        <Card>
          <p className="text-sm text-text-muted">{t("proposalsEmpty")}</p>
        </Card>
      ) : (
        proposals.map((proposal) => {
          const expanded = expandedId === proposal.id;
          const busy = busyId === proposal.id;
          return (
            <Card key={proposal.id} padding="sm">
              <div className="flex flex-wrap items-start gap-3">
                <div className="flex-1 min-w-0">
                  <p className="font-medium text-text-main">
                    {proposal.name}{" "}
                    <span className="text-xs text-text-muted">v{proposal.version}</span>
                  </p>
                  {proposal.description && (
                    <p className="text-sm text-text-muted mt-1">{proposal.description}</p>
                  )}
                  <p className="text-xs text-text-muted mt-1">
                    {t("proposalSource")}: {proposal.source} · {t("proposalRequested")}:{" "}
                    {new Date(proposal.createdAt).toLocaleString()}
                  </p>
                </div>
                <div className="flex gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setExpandedId(expanded ? null : proposal.id)}
                  >
                    {t(expanded ? "proposalHideContent" : "proposalShowContent")}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    onClick={() => decide(proposal, "reject")}
                  >
                    {t("rejectProposal")}
                  </Button>
                  <Button size="sm" disabled={busy} onClick={() => decide(proposal, "approve")}>
                    {t("approveProposal")}
                  </Button>
                </div>
              </div>
              {expanded && (
                <pre className="mt-3 max-h-80 overflow-auto rounded-lg bg-surface-2 p-3 text-xs font-mono whitespace-pre-wrap break-words">
                  {proposal.payload?.handler || ""}
                </pre>
              )}
            </Card>
          );
        })
      )}
    </div>
  );
}
