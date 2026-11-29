// BRANCH / TAG cell: one pill (+N badge) per row and a connector line toward the node.
// Pills support double-click checkout and HTML5 drag & drop (merge / rebase menu).
import { memo, useState } from "react";
import { Cloud, Laptop, Tag, Check } from "lucide-react";
import { alpha } from "../../lib/colors";
import * as ops from "../../store/ops";
import { repos } from "../../store/repo";
import { showMenu } from "../ui";
import { branchRef, groupRefsList, primaryRef, type RefGroup } from "./model";
import { dropMenu } from "./menus";
import { useT } from "../../i18n";
import { m } from "../../i18n/locales/graph";

export const REF_MIME = "application/x-gitdiff-ref";

function RefCellImpl({ root, groups, color }: { root: string; groups: RefGroup[]; color: string }) {
  const t = useT(m);
  const [over, setOver] = useState(false);
  const g = groups[0];
  const target = branchRef(g);
  const title = groups
    .flatMap(groupRefsList)
    .map((r) => `${t(r.kind === "local" ? "refLocal" : r.kind === "remote" ? "refRemote" : "refTag")}  ${r.name}${r.isHead ? t("refCurrent") : ""}`)
    .join("\n");

  return (
    <>
      <div
        className={`cg-pill${g.isHead ? " head" : ""}${over ? " drop" : ""}`}
        style={{ background: alpha(color, g.isHead ? 0.42 : 0.24), borderColor: alpha(color, over ? 1 : 0.55) }}
        title={title}
        draggable
        onDoubleClick={(e) => {
          e.stopPropagation();
          void ops.checkout(root, { ref: primaryRef(g) });
        }}
        onDragStart={(e) => {
          e.dataTransfer.setData(REF_MIME, primaryRef(g).full);
          e.dataTransfer.effectAllowed = "move";
        }}
        onDragOver={(e) => {
          if (!target || !e.dataTransfer.types.includes(REF_MIME)) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = "move";
          if (!over) setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          setOver(false);
          const full = e.dataTransfer.getData(REF_MIME);
          if (!target || !full) return;
          e.preventDefault();
          const source = repos().repos[root]?.state?.refs.find((r) => r.full === full);
          if (!source || groupRefsList(g).some((r) => r.full === source.full)) return;
          showMenu({ clientX: e.clientX, clientY: e.clientY }, dropMenu(root, source, g));
        }}
      >
        {g.isHead && <Check size={14} className="cg-pill-head" />}
        <span className="cg-pill-name">{g.label}</span>
        {g.local && <Laptop size={14} className="cg-pill-icon" />}
        {g.remotes.length > 0 && <Cloud size={14} className="cg-pill-icon" />}
        {g.tag && <Tag size={14} className="cg-pill-icon" />}
      </div>
      {groups.length > 1 && (
        <span className="cg-pill-more" title={title} style={{ background: alpha(color, 0.18) }}>
          +{groups.length - 1}
        </span>
      )}
      <span className="cg-pill-line" style={{ background: alpha(color, 0.7) }} />
    </>
  );
}

export const RefCell = memo(RefCellImpl);
