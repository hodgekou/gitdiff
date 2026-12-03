// Editor for one file type filter config (default exclusions, default glob, role matching rules); shared by
// the PR filter settings modal and Settings → 文件类型.
import { CONFIGURABLE_ROLES, type FileRole, type PrFilterConfig } from "../../lib/prFilter";
import { useT } from "../../i18n";
import { m } from "../../i18n/locales/pr";
import "../../styles/pr.css";

const ROLE_COLORS: Record<Exclude<FileRole, "source">, string> = {
  mock: "#db2777",
  test: "#15803d",
  generated: "#64748b",
  config: "#b45309",
  docs: "#0891b2",
};

const ROLE_LABELS: Record<Exclude<FileRole, "source">, "roleMock" | "roleTest" | "roleGenerated" | "roleConfig" | "roleDocs"> = {
  mock: "roleMock",
  test: "roleTest",
  generated: "roleGenerated",
  config: "roleConfig",
  docs: "roleDocs",
};

export default function PrFilterRulesEditor({ value, onChange }: { value: PrFilterConfig; onChange: (next: PrFilterConfig) => void }) {
  const t = useT(m);
  const toggleRole = (role: FileRole) => {
    const has = value.excludeRoles.includes(role);
    onChange({ ...value, excludeRoles: has ? value.excludeRoles.filter((r) => r !== role) : [...value.excludeRoles, role] });
  };
  return (
    <>
      <div style={{ marginBottom: 12 }}>
        <span className="pr-field-label">{t("settingsRulesLabel")}</span>
        {CONFIGURABLE_ROLES.map((role) => (
          <div key={role} className="pr-rule-row">
            <span style={{ fontSize: 12, fontWeight: 600, display: "flex", alignItems: "center", gap: 5 }}>
              <i className="pr-legend-dot" style={{ background: ROLE_COLORS[role] }} />
              {t(ROLE_LABELS[role])}
            </span>
            <input
              value={value.rules[role]}
              spellCheck={false}
              onChange={(e) => onChange({ ...value, rules: { ...value.rules, [role]: e.target.value } })}
            />
          </div>
        ))}
      </div>

      <div style={{ marginBottom: 12 }}>
        <span className="pr-field-label">{t("settingsDefaultExclude")}</span>
        <div className="pr-chk-list">
          {CONFIGURABLE_ROLES.map((role) => {
            const on = value.excludeRoles.includes(role);
            return (
              <label key={role} className={`pr-chk-pill${on ? " active" : ""}`}>
                <input type="checkbox" checked={on} onChange={() => toggleRole(role)} />
                <span>⊘ {t(ROLE_LABELS[role])}</span>
              </label>
            );
          })}
        </div>
      </div>

      <div>
        <span className="pr-field-label">{t("settingsDefaultGlob")}</span>
        <input
          className="pr-glob"
          style={{ marginTop: 0 }}
          value={value.excludeGlob}
          spellCheck={false}
          placeholder="!vendor/** !*.pb.go"
          onChange={(e) => onChange({ ...value, excludeGlob: e.target.value })}
        />
      </div>
    </>
  );
}
