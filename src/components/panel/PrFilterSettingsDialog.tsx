// Settings modal for "Filter by file type": configure Global defaults vs Current Project override.
import { useState } from "react";
import { Folder, Globe, Settings, X } from "lucide-react";
import {
  clonePrFilterConfig,
  CONFIGURABLE_ROLES,
  type FileRole,
  type PrFilterConfig,
} from "../../lib/prFilter";
import { baseName } from "../../lib/worktree";
import { useSettings } from "../../store/settings";
import { usePrStore } from "../../store/pr";
import { toast } from "../ui";
import { useT } from "../../i18n";
import { m } from "../../i18n/locales/pr";

const ROLE_COLORS: Record<Exclude<FileRole, "source">, string> = {
  mock: "#db2777",
  test: "#15803d",
  generated: "#64748b",
  config: "#b45309",
  docs: "#0891b2",
};

const ROLE_LABELS: Record<
  Exclude<FileRole, "source">,
  "roleMock" | "roleTest" | "roleGenerated" | "roleConfig" | "roleDocs"
> = {
  mock: "roleMock",
  test: "roleTest",
  generated: "roleGenerated",
  config: "roleConfig",
  docs: "roleDocs",
};

export default function PrFilterSettingsDialog({
  root,
  onClose,
}: {
  root: string;
  onClose: () => void;
}) {
  const t = useT(m);
  const globalCfg = useSettings((s) => s.prFilterGlobal);
  const projectCfg = useSettings((s) => s.prFilterProjects[root]);
  const setPrFilterGlobal = useSettings((s) => s.setPrFilterGlobal);
  const setPrFilterProject = useSettings((s) => s.setPrFilterProject);
  const reapplyFilterDefaults = usePrStore((s) => s.reapplyFilterDefaults);

  const repoName = baseName(root);
  const [override, setOverride] = useState<boolean>(!!projectCfg);
  const [tab, setTab] = useState<"global" | "project">(projectCfg ? "project" : "global");
  const [draftGlobal, setDraftGlobal] = useState<PrFilterConfig>(() => clonePrFilterConfig(globalCfg));
  const [draftProject, setDraftProject] = useState<PrFilterConfig>(() =>
    clonePrFilterConfig(projectCfg ?? globalCfg),
  );

  const target = tab === "project" ? draftProject : draftGlobal;
  const setTarget = (next: PrFilterConfig) => {
    if (tab === "project") setDraftProject(next);
    else setDraftGlobal(next);
  };
  const disabled = tab === "project" && !override;

  const toggleRole = (role: FileRole) => {
    const has = target.excludeRoles.includes(role);
    const excludeRoles = has
      ? target.excludeRoles.filter((r) => r !== role)
      : [...target.excludeRoles, role];
    setTarget({ ...target, excludeRoles });
  };

  const save = () => {
    setPrFilterGlobal(draftGlobal);
    setPrFilterProject(root, override ? draftProject : null);
    reapplyFilterDefaults(root);
    toast.info(t(override ? "settingsSavedProject" : "settingsSavedGlobal"));
    onClose();
  };

  return (
    <div className="pr-modal-backdrop" onClick={onClose}>
      <div className="pr-modal" onClick={(e) => e.stopPropagation()}>
        <div className="pr-modal-head">
          <Settings size={15} />
          <h3>{t("settingsTitle")}</h3>
          <span className="spacer" />
          <button className="icon-btn" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="pr-modal-body">
          <div>
            <span className="pr-field-label">{t("settingsScopeLabel", { repo: repoName })}</span>
            <div className="pr-scope-grid">
              <button
                className={`pr-scope-card${!override ? " active" : ""}`}
                onClick={() => {
                  setOverride(false);
                  setTab("global");
                }}
              >
                <b>
                  <Globe size={14} />
                  {t("settingsUseGlobal")}
                </b>
                <small>{t("settingsUseGlobalDesc")}</small>
              </button>
              <button
                className={`pr-scope-card${override ? " active" : ""}`}
                onClick={() => {
                  setOverride(true);
                  setTab("project");
                }}
              >
                <b>
                  <Folder size={14} />
                  {t("settingsUseProject", { repo: repoName })}
                </b>
                <small>{t("settingsUseProjectDesc")}</small>
              </button>
            </div>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 8, borderBottom: "1px solid var(--border)", paddingBottom: 8 }}>
            <div className="seg">
              <button className={tab === "global" ? "active" : ""} onClick={() => setTab("global")}>
                <Globe size={13} />
                <span>{t("settingsEditGlobal")}</span>
              </button>
              <button className={tab === "project" ? "active" : ""} onClick={() => setTab("project")}>
                <Folder size={13} />
                <span>{t("settingsEditProject")}</span>
              </button>
            </div>
            <span className="spacer" />
            {tab === "project" && override && (
              <button
                className="pr-bar-btn"
                onClick={() => {
                  setDraftProject(clonePrFilterConfig(draftGlobal));
                  toast.info(t("settingsCopied"));
                }}
              >
                {t("settingsCopyGlobal")}
              </button>
            )}
          </div>

          {disabled && <div className="pr-note">{t("settingsInheritedNote")}</div>}

          <div style={disabled ? { opacity: 0.45, pointerEvents: "none" } : undefined}>
            <div style={{ marginBottom: 12 }}>
              <span className="pr-field-label">{t("settingsDefaultExclude")}</span>
              <div className="pr-chk-list">
                {CONFIGURABLE_ROLES.map((role) => {
                  const on = target.excludeRoles.includes(role);
                  return (
                    <label key={role} className={`pr-chk-pill${on ? " active" : ""}`}>
                      <input type="checkbox" checked={on} onChange={() => toggleRole(role)} />
                      <span>⊘ {t(ROLE_LABELS[role])}</span>
                    </label>
                  );
                })}
              </div>
            </div>

            <div style={{ marginBottom: 12 }}>
              <span className="pr-field-label">{t("settingsDefaultGlob")}</span>
              <input
                className="pr-glob"
                style={{ marginTop: 0 }}
                value={target.excludeGlob}
                placeholder="!vendor/** !*.pb.go"
                onChange={(e) => setTarget({ ...target, excludeGlob: e.target.value })}
              />
            </div>

            <div>
              <span className="pr-field-label">{t("settingsRulesLabel")}</span>
              {CONFIGURABLE_ROLES.map((role) => (
                <div key={role} className="pr-rule-row">
                  <span style={{ fontSize: 12, fontWeight: 600, display: "flex", alignItems: "center", gap: 5 }}>
                    <i className="pr-legend-dot" style={{ background: ROLE_COLORS[role] }} />
                    {t(ROLE_LABELS[role])}
                  </span>
                  <input
                    value={target.rules[role]}
                    onChange={(e) =>
                      setTarget({
                        ...target,
                        rules: { ...target.rules, [role]: e.target.value },
                      })
                    }
                  />
                </div>
              ))}
            </div>
          </div>
        </div>

        <div className="pr-modal-foot">
          <span className="spacer" />
          <button className="pr-bar-btn" onClick={onClose}>
            {t("settingsCancel")}
          </button>
          <button className="btn btn-primary" onClick={save}>
            {t("settingsSave")}
          </button>
        </div>
      </div>
    </div>
  );
}
