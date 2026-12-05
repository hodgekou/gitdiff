// Center pane while viewing a Pull Request: a fetching state while its commits and diff are pulled,
// a retryable error, or the PR's DiffView once ready (slim top bar on refresh).
import { AlertCircle, ArrowRight, CloudDownload, ExternalLink, RefreshCw } from "lucide-react";
import { openLink } from "../../api/links";
import { useRepos } from "../../store/repo";
import { usePrStore } from "../../store/pr";
import DiffView, { type ZenControls } from "../DiffView";
import CommitGraph from "../CommitGraph";
import { useT } from "../../i18n";
import { m } from "../../i18n/locales/pr";
import "../../styles/pr.css";

const SKELETON_WIDTHS = ["64%", "86%", "52%", "78%", "44%"];

export default function PrCenterBody({
  root,
  number,
  center,
  ...zenControls
}: {
  root: string;
  number: number;
  center: "graph" | "diff" | undefined;
} & ZenControls) {
  const t = useT(m);
  const repoPr = usePrStore((s) => s.byRepo[root]);
  const fetchPr = usePrStore((s) => s.fetchPr);
  const fallbackRemote = useRepos((s) => s.repos[root]?.state?.remotes[0] ?? "origin");

  const pr = repoPr?.prs.find((p) => p.number === number) ?? null;
  const diff = repoPr?.diffs[number] ?? null;
  const fetching = !!repoPr?.fetching[number];
  const fetchError = repoPr?.fetchError[number] ?? null;
  const remoteName = repoPr?.remote?.remote || fallbackRemote;

  // Initial fetch (or an unfetched PR): show the fetching state at once instead of stale content.
  if (!diff && !fetchError) {
    return (
      <div className="pr-center-body">
        <div className="pr-fetch-progress" role="progressbar" aria-label={t("fetchingFromRemote")}>
          <span className="pr-fetch-progress-bar" />
        </div>
        <div className="pr-fetch-stage">
          <div className="pr-fetch-card">
            <div className="pr-fetch-visual" aria-hidden="true">
              <span className="pr-fetch-halo" />
              <span className="pr-fetch-ring" />
              <CloudDownload size={22} className="pr-fetch-icon" />
            </div>
            <div className="pr-fetch-title">{t("fetchingFromRemote")}</div>
            <div className="pr-fetch-sub">{t("fetchingPrDetail", { n: number, remote: remoteName })}</div>
            {pr && (
              <div className="pr-fetch-refs">
                <span className="pr-ref-chip">{pr.headRef}</span>
                <ArrowRight size={13} className="pr-fetch-arrow" />
                <span className="pr-ref-chip">{pr.baseRef}</span>
              </div>
            )}
            <div className="pr-fetch-skeleton" aria-hidden="true">
              {SKELETON_WIDTHS.map((w, idx) => (
                <div key={idx} className="pr-skel-row">
                  <span className="pr-skel-ln" />
                  <span className="pr-skel-code" style={{ width: w }} />
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (!diff && fetchError) {
    return (
      <div className="pr-center-body">
        <div className="pr-fetch-stage">
          <div className="pr-fetch-card pr-fetch-card-error">
            <AlertCircle size={24} className="pr-fetch-err-icon" />
            <div className="pr-fetch-title">{t("fetchFailed", { error: fetchError })}</div>
            <div className="pr-fetch-actions">
              {pr && (
                <button className="btn btn-primary" onClick={() => void fetchPr(root, pr)}>
                  <RefreshCw size={13} />
                  <span>{t("retryFetch")}</span>
                </button>
              )}
              {pr && (
                <button className="btn" onClick={() => void openLink(pr.url)}>
                  <ExternalLink size={13} />
                  <span>{t("openOnGithub")}</span>
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (diff && diff.files.length === 0) {
    return (
      <div className="pr-center-body">
        {fetching && (
          <div className="pr-fetch-progress" role="progressbar" aria-label={t("fetchingFromRemote")}>
            <span className="pr-fetch-progress-bar" />
          </div>
        )}
        <div className="pr-fetch-stage">
          <div className="empty">{t("noChangedFiles")}</div>
        </div>
      </div>
    );
  }

  return (
    <div className="pr-center-body">
      {fetching && (
        <div className="pr-fetch-progress" role="progressbar" aria-label={t("fetchingFromRemote")}>
          <span className="pr-fetch-progress-bar" />
        </div>
      )}
      <div key={number} className="pr-diff-enter">
        {center === "diff" ? <DiffView {...zenControls} /> : <CommitGraph />}
      </div>
    </div>
  );
}
