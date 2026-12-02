// "File View": the whole file at the target's version, with line numbers and syntax highlighting.
import { useEffect, useMemo, useState } from "react";
import { LoaderCircle } from "lucide-react";
import { git, errMsg } from "../../api/git";
import type { DiffTarget } from "../../store/repo";
import { visualWidth } from "../../lib/diff";
import { Code, MAX_DISPLAY_CHARS, charWidth, lineHeight, useHighlighted } from "./Code";
import { VirtualScroller, prefixOffsets } from "./Virtual";
import { useCodeSelectAll } from "../selectAll";
import { useT } from "../../i18n";
import { m } from "../../i18n/locales/diff";

/** Revision holding the file for this target. null = working tree, ":" = index. */
export function contentRev(t: DiffTarget): string | null {
  if (t.source === "commit") {
    if (t.status === "D") return t.parent && t.parent !== "EMPTY" ? t.parent : t.sha ?? null;
    return t.sha ?? null;
  }
  if (t.source === "staged") return t.status === "D" ? "HEAD" : ":";
  return t.status === "D" ? ":" : null;
}

/** Revision for git blame (":" is not accepted there: index versions fall back to the working tree). */
export function blameRev(t: DiffTarget): string | null {
  if (t.source === "commit") return contentRev(t);
  if (t.status === "D") return "HEAD";
  return null;
}

/** Path at that revision (deleted side of a rename uses the old path). */
export function contentPath(t: DiffTarget): string {
  return t.status === "D" && t.oldPath ? t.oldPath : t.path;
}

export function splitLines(text: string): string[] {
  const lines = text.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines.map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
}

export default function FileView({ root, target, showWs, refreshKey }: { root: string; target: DiffTarget; showWs: boolean; refreshKey?: unknown }) {
  const t = useT(m);
  const rev = contentRev(target);
  const path = contentPath(target);
  const [state, setState] = useState<{ key: string; lines: string[] | null; error: string | null; binary: boolean } | null>(null);
  const key = `${rev}\u0000${path}`;

  useEffect(() => {
    let alive = true;
    git
      .fileContent(root, rev, path)
      .then((text) => {
        if (!alive) return;
        const binary = text.includes("\u0000");
        setState((prev) => {
          const lines = binary ? null : splitLines(text);
          if (prev && prev.key === key && prev.lines && lines && prev.lines.join("\n") === lines.join("\n")) return prev;
          return { key, lines, error: null, binary };
        });
      })
      .catch((e) => alive && setState({ key, lines: null, error: errMsg(e), binary: false }));
    return () => {
      alive = false;
    };
  }, [root, key, refreshKey]); // re-read the working tree when the repo status changes

  const cur = state && state.key === key ? state : null;
  if (!cur) {
    return (
      <div className="empty">
        <LoaderCircle size={18} className="spin" />
        &nbsp;{t("loading")}
      </div>
    );
  }
  if (cur.error) return <div className="dv-message dv-error">{t("readFileFailed", { error: cur.error ?? "" })}</div>;
  if (cur.binary || !cur.lines) return <div className="dv-message">{t("binaryFile")}</div>;
  return <CodeLines lines={cur.lines} path={path} showWs={showWs} />;
}

function CodeLines({ lines, path, showWs }: { lines: string[]; path: string; showWs: boolean }) {
  const lineH = lineHeight();
  const chW = charWidth();
  const tokens = useHighlighted(lines, path);
  const offsets = useMemo(() => prefixOffsets(lines.length, () => lineH), [lines, lineH]);
  const { lnW, width } = useMemo(() => {
    let cols = 0;
    for (const l of lines) cols = Math.max(cols, visualWidth(l.length > MAX_DISPLAY_CHARS ? l.slice(0, MAX_DISPLAY_CHARS) : l));
    const lnW = Math.max(String(lines.length).length, 2) * chW + 18;
    return { lnW, width: lnW + cols * chW + 40 };
  }, [lines, chW]);
  const [allSel, paneRef] = useCodeSelectAll<HTMLDivElement>(() => lines.join("\n"));

  return (
    <VirtualScroller offsets={offsets} count={lines.length} className={`dv-body dv-file${showWs ? " dv-showws" : ""}`}>
      {({ first, last, offsetY }) => (
        <div className={`dv-pane${allSel ? " dv-allsel" : ""}`} ref={paneRef}>
          <div className="dv-pane-inner" style={{ minWidth: width, marginTop: offsetY }}>
            {lines.slice(first, last).map((l, k) => {
              const i = first + k;
              return (
                <div key={i} className="dv-row dv-ctx" style={{ height: lineH }}>
                  <div className="dv-gutter">
                    <span className="dv-ln" style={{ width: lnW }}>{i + 1}</span>
                  </div>
                  <div className="dv-code">
                    <Code text={l} tokens={tokens?.[i]} ws={showWs} />
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </VirtualScroller>
  );
}
