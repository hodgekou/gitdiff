// Right-hand panel: WIP (staging) panel or commit/stash details, depending on the selection.
import "../styles/panel.css";
import { useRepos } from "../store/repo";
import WipPanel from "./panel/WipPanel";
import CommitDetail from "./panel/CommitDetail";
import PrPanel from "./panel/PrPanel";
import ComparePanel from "./panel/ComparePanel";
import { useT } from "../i18n";
import { m } from "../i18n/locales/panel";

export default function RightPanel() {
  const t = useT(m);
  const root = useRepos((s) => s.active);
  const sel = useRepos((s) => (s.active ? s.repos[s.active]?.selection ?? null : null));
  if (!root) return null;
  if (!sel) return <div className="empty">{t("selectCommitHint")}</div>;
  if (sel.kind === "wip") return <WipPanel key={root} root={root} />;
  if (sel.kind === "pr") return <PrPanel key={`${root}:pr:${sel.number}`} root={root} number={sel.number} />;
  if (sel.kind === "compare") return <ComparePanel key={`${root}:compare`} root={root} base={sel.base} head={sel.head} />;
  // stashes are identified by sha only: the displayed stash@{n} is resolved from the live stash list
  return <CommitDetail key={root} root={root} sha={sel.sha} isStash={sel.kind === "stash"} />;
}
