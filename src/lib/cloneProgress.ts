// Progress of `git clone --progress` from its stderr lines (git runs with LC_MESSAGES=C, so English).

export type ClonePhase = "remote" | "receiving" | "resolving" | "checkout";

export interface CloneProgress {
  phase: ClonePhase;
  /** of the phase; null when git gives none (e.g. "remote: Enumerating objects: 1234") */
  percent: number | null;
  /** "12.34 MiB | 3.10 MiB/s" while receiving */
  detail: string | null;
  /** of the whole clone, for the bar; null while only the remote is working (no estimate yet) */
  overall: number | null;
}

/** Share of the bar each local phase covers (they run in this order). */
const SPAN: Record<Exclude<ClonePhase, "remote">, [number, number]> = {
  receiving: [0, 80],
  resolving: [80, 95],
  checkout: [95, 100],
};

function phaseOf(line: string): ClonePhase | null {
  if (/^remote:\s.*objects:/i.test(line)) return "remote";
  if (line.startsWith("Receiving objects:")) return "receiving";
  if (line.startsWith("Resolving deltas:")) return "resolving";
  if (line.startsWith("Updating files:")) return "checkout";
  return null;
}

/** One progress line → its state; null for anything else ("Cloning into…", warnings, errors). */
export function parseCloneProgress(line: string): CloneProgress | null {
  const s = line.trim();
  const phase = phaseOf(s);
  if (!phase) return null;
  const pm = /:\s+(\d{1,3})%/.exec(s);
  const percent = pm ? Math.min(100, Number(pm[1])) : null;
  const dm = phase === "receiving" ? /\),\s*(.+?)(?:,\s*done\.?)?$/.exec(s) : null;
  const detail = dm ? dm[1].trim() || null : null;
  let overall: number | null = null;
  if (phase !== "remote") {
    const [from, to] = SPAN[phase];
    overall = Math.round(from + ((to - from) * (percent ?? 0)) / 100);
  }
  return { phase, percent, detail, overall };
}
