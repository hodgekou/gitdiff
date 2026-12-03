// File role chips (Source / Test / Mock / …) cycling neutral → include → exclude; shared by the PR file
// filter (PrPanel) and the working-tree filter (WipPanel).
import { Check } from "lucide-react";
import { cycleChip, FILE_ROLES, type ChipState, type FileRole } from "../../lib/prFilter";
import { useT } from "../../i18n";
import { m } from "../../i18n/locales/pr";
import "../../styles/pr.css";

const ROLE_LABELS: Record<FileRole, "roleSource" | "roleTest" | "roleMock" | "roleGenerated" | "roleConfig" | "roleDocs"> = {
  source: "roleSource",
  test: "roleTest",
  mock: "roleMock",
  generated: "roleGenerated",
  config: "roleConfig",
  docs: "roleDocs",
};

/** Localized role name. */
function useRoleLabel() {
  const t = useT(m);
  return (role: FileRole) => t(ROLE_LABELS[role]);
}

export default function RoleChips({
  counts,
  state,
  onChange,
}: {
  counts: Partial<Record<FileRole, number>>;
  state: Partial<Record<FileRole, ChipState>>;
  onChange: (next: Partial<Record<FileRole, ChipState>>) => void;
}) {
  const label = useRoleLabel();
  return (
    <div className="pr-chips">
      {FILE_ROLES.filter((r) => (counts[r] ?? 0) > 0 || state[r] !== undefined).map((role) => {
        const st = state[role];
        return (
          <button
            key={role}
            className={`pr-chip${st === 1 ? " inc" : st === -1 ? " exc" : ""}`}
            onClick={() => onChange(cycleChip(state, role))}
          >
            {st === 1 && <Check size={11} />}
            {st === -1 && <span>⊘</span>}
            <span>{label(role)}</span>
            <span className="pr-chip-cnt">{counts[role] ?? 0}</span>
          </button>
        );
      })}
    </div>
  );
}
