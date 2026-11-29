// Commit message editor (Summary + Description + Amend) at the bottom of the WIP panel.
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { git, errMsg } from "../../api/git";
import { useRepos } from "../../store/repo";
import * as ops from "../../store/ops";
import { toast } from "../ui";
import { isMac } from "../shortcuts";
import { isImeKey } from "../../lib/keys";
import { identityLine } from "../../lib/accountsView";
import { useShallow } from "zustand/react/shallow";
import { ShieldAlert } from "lucide-react";
import { useT } from "../../i18n";
import { m } from "../../i18n/locales/panel";

const SUMMARY_LIMIT = 72;

interface Draft {
  summary: string;
  description: string;
  amend: boolean;
  /** message we prefilled from HEAD when Amend was ticked (to clear it again on untick) */
  prefilled: string | null;
  /** HEAD sha that prefilled message belongs to (refetched if HEAD moves while it is untouched) */
  prefilledFor: string | null;
}
const EMPTY: Draft = { summary: "", description: "", amend: false, prefilled: null, prefilledFor: null };

/** Drafts survive selection changes / remounts (memory only, per repo). */
const drafts = new Map<string, Draft>();

function splitMessage(msg: string): [string, string] {
  const m = msg.replace(/\r\n/g, "\n").replace(/\s+$/, "");
  const i = m.indexOf("\n");
  if (i < 0) return [m, ""];
  return [m.slice(0, i), m.slice(i + 1).replace(/^\n+/, "")];
}

const messageOf = (d: Draft) => {
  const s = d.summary.trim();
  const desc = d.description.replace(/\s+$/, "");
  return desc.trim() ? `${s}\n\n${desc}` : s;
};

export default function CommitBox({ root, stagedCount }: { root: string; stagedCount: number }) {
  const t = useT(m);
  const [draft, setDraftState] = useState<Draft>(() => drafts.get(root) ?? EMPTY);
  const busy = useRepos((s) => s.repos[root]?.busy ?? null);
  const headSha = useRepos((s) => s.repos[root]?.state?.head.sha ?? null);
  const hasHead = !!headSha;
  const [committing, setCommitting] = useState(false);
  const summaryRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setDraftState(drafts.get(root) ?? EMPTY);
  }, [root]);

  const setDraft = (patch: Partial<Draft>) => {
    setDraftState((cur) => {
      const next = { ...cur, ...patch };
      drafts.set(root, next);
      return next;
    });
  };

  const message = () => messageOf(draft);

  /** Prefill the amend message from HEAD (only while the user hasn't typed anything else). */
  const prefillFromHead = async (expectPrefilled: string | null) => {
    const sha = useRepos.getState().repos[root]?.state?.head.sha ?? null;
    const msg = await git.headMessage(root);
    const [s, d] = splitMessage(msg);
    setDraftState((cur) => {
      // The user may have typed meanwhile, or unticked again.
      if (!cur.amend) return cur;
      const untouched = expectPrefilled === null ? !cur.summary && !cur.description : cur.prefilled === expectPrefilled && messageOf(cur) === expectPrefilled;
      if (!untouched) return cur;
      const next = { ...cur, summary: s, description: d, prefilled: d.trim() ? `${s.trim()}\n\n${d}` : s.trim(), prefilledFor: sha };
      drafts.set(root, next);
      return next;
    });
  };

  // HEAD moved (commit / reset / checkout elsewhere) while Amend shows an untouched prefill: it would
  // amend a different commit with the old commit's message, so refetch it.
  useEffect(() => {
    const d = drafts.get(root);
    if (!d?.amend || d.prefilled === null || !headSha || d.prefilledFor === headSha) return;
    if (messageOf(d) !== d.prefilled) return; // edited by the user: keep their text
    prefillFromHead(d.prefilled).catch(() => {});
  }, [headSha, root]);

  const toggleAmend = async (on: boolean) => {
    if (!on) {
      const unchanged = draft.prefilled !== null && message() === draft.prefilled;
      setDraft(unchanged ? { amend: false, summary: "", description: "", prefilled: null, prefilledFor: null } : { amend: false, prefilled: null, prefilledFor: null });
      return;
    }
    setDraft({ amend: true });
    if (draft.summary.trim() || draft.description.trim()) return;
    try {
      await prefillFromHead(null);
    } catch (e) {
      toast.error(errMsg(e));
    }
  };

  const canCommit = !busy && !committing && !!draft.summary.trim() && (draft.amend || stagedCount > 0);

  const submit = async () => {
    if (!canCommit) {
      if (!draft.summary.trim() && (draft.amend || stagedCount > 0)) {
        toast.info(m.t("summaryRequired"));
        summaryRef.current?.focus();
      }
      return;
    }
    setCommitting(true);
    const committed = { summary: draft.summary, description: draft.description };
    try {
      const ok = await ops.commit(root, message(), draft.amend);
      if (ok) {
        // Only clear what was committed: text typed while the commit ran stays (amend is done either way).
        setDraftState((cur) => {
          const same = cur.summary === committed.summary && cur.description === committed.description;
          const next = same ? EMPTY : { ...cur, amend: false, prefilled: null, prefilledFor: null };
          if (same) drafts.delete(root);
          else drafts.set(root, next);
          return next;
        });
      }
    } finally {
      setCommitting(false);
    }
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (isImeKey(e)) return;
    if (e.key === "Enter" && (isMac ? e.metaKey : e.ctrlKey)) {
      e.preventDefault();
      e.stopPropagation();
      void submit();
    }
  };

  const remaining = SUMMARY_LIMIT - draft.summary.length;
  const n = stagedCount;
  let label: string;
  if (draft.amend) label = n > 0 ? t(n === 1 ? "amendPreviousWithFilesOne" : "amendPreviousWithFilesMany", { n }) : t("amendPrevious");
  else if (n > 0) label = t(n === 1 ? "commitFilesOne" : "commitFilesMany", { n });
  else label = t("stageToCommit");
  const idle = !draft.amend && stagedCount === 0;

  return (
    <div className="cb">
      <div className="cb-head">
        <span className="cb-title">{t("commitMessageTitle")}</span>
        <label className="cb-amend" title={hasHead ? t("amendTitle") : t("amendNoCommit")}>
          <input type="checkbox" checked={draft.amend} disabled={!hasHead} onChange={(e) => void toggleAmend(e.target.checked)} />
          {t("amend")}
        </label>
      </div>
      <div className="cb-fields">
        <div className="cb-summary-row">
          <input
            ref={summaryRef}
            className="cb-summary"
            placeholder={t("summaryPlaceholder")}
            value={draft.summary}
            spellCheck={false}
            onChange={(e) => setDraft({ summary: e.target.value.replace(/[\r\n]+/g, " ") })}
            onKeyDown={onKeyDown}
          />
          <span className={`cb-counter${remaining < 0 ? " over" : ""}`} title={t("summaryLimitTitle", { n: SUMMARY_LIMIT })}>
            {remaining}
          </span>
        </div>
        <textarea
          className="cb-desc"
          placeholder={t("descriptionPlaceholder")}
          value={draft.description}
          spellCheck={false}
          onChange={(e) => setDraft({ description: e.target.value })}
          onKeyDown={onKeyDown}
        />
      </div>
      <IdentityWarning root={root} />
      <button
        className={`btn cb-submit ${idle ? "idle" : "btn-primary"}`}
        disabled={!canCommit}
        onClick={() => void submit()}
        title={`${isMac ? "⌘" : "Ctrl"}+Enter`}
      >
        {committing ? t("committing") : label}
      </button>
    </div>
  );
}

/** Shown above the commit button while the repo's commit identity doesn't match its bound account. */
function IdentityWarning({ root }: { root: string }) {
  const t = useT(m);
  const w = useRepos(
    useShallow((s) => {
      const b = s.repos[root]?.binding;
      if (!b || b.ok) return null;
      return { login: b.login, current: identityLine(b.userName, b.userEmail), expected: b.expectedEmail ?? "", problems: b.problems.join("\n"), busy: !!s.repos[root]?.busy };
    }),
  );
  if (!w) return null;
  const [before, after = ""] = t("identityMismatch").split("{login}");
  return (
    <div className="cb-warn" role="alert" title={w.problems || undefined}>
      <ShieldAlert size={16} aria-hidden />
      <span className="cb-warn-text">
        {before}
        <b>@{w.login}</b>
        {after}
        <span className="cb-warn-detail">
          {t("identityCurrent", { current: w.current })}
          {w.expected && t("identityExpected", { expected: w.expected })}
        </span>
      </span>
      <button className="btn btn-sm btn-danger-soft" disabled={w.busy} onClick={() => void ops.fixIdentity(root)}>
        {t("fixIdentity")}
      </button>
    </div>
  );
}
