// Settings modal for "Filter by file type": configure Global defaults vs Current Project override.
import { useState } from "react";
import { Folder, Globe, Settings, X } from "lucide-react";
import { clonePrFilterConfig, type PrFilterConfig } from "../../lib/prFilter";
import PrFilterRulesEditor from "./PrFilterRulesEditor";
import { baseName } from "../../lib/worktree";
import { useSettings } from "../../store/settings";
import { usePrStore } from "../../store/pr";
import { toast } from "../ui";
import { useT } from "../../i18n";
import { m } from "../../i18n/locales/pr";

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
            <PrFilterRulesEditor value={target} onChange={setTarget} />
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
