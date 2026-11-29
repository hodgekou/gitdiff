// Settings → "GitHub 账号": accounts detected from ~/.ssh/config host aliases (read-only; adding an
// account means adding a Host alias by hand, explained in the help text).
import { useEffect, useRef } from "react";
import { LoaderCircle, RefreshCw } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { loadAccounts, useAccounts } from "../store/accounts";
import { failedProbes, identityNames, probeView } from "../lib/accountsView";
import { useOverlay } from "./shortcuts";

const SSH_EXAMPLE = `Host github-personal
  HostName github.com
  User git
  IdentityFile ~/.ssh/id_ed25519_personal
  IdentitiesOnly yes`;

function Chip({ status, title }: { status: string; title?: string }) {
  const v = probeView(status);
  return (
    <span className={`acc-chip acc-${v.tone}`} title={title}>
      {v.label}
    </span>
  );
}

export default function AccountsSection() {
  const { report, loading, error } = useAccounts(useShallow((s) => ({ report: s.report, loading: s.loading, error: s.error })));
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!useAccounts.getState().report && !useAccounts.getState().loading) void loadAccounts();
    if (useOverlay.getState().section === "accounts") ref.current?.scrollIntoView({ block: "start" });
  }, []);

  const failed = report ? failedProbes(report.probes) : [];
  return (
    <div className="gd-set-row acc-section" ref={ref} role="group" aria-labelledby="acc-section-title">
      <div className="gd-set-label">
        <div id="acc-section-title">GitHub 账号</div>
        <div className="faint small">从 SSH 配置的 Host 别名检测，用于按仓库绑定提交身份</div>
      </div>
      <div className="gd-set-ctl acc-body">
        <div className="acc-head">
          <span className="faint small ellipsis" title={report?.sshConfig ?? undefined}>
            {report ? (report.sshConfig ? `SSH 配置：${report.sshConfig}` : "未找到 SSH 配置文件") : ""}
          </span>
          <button className="btn btn-sm" disabled={loading} onClick={() => void loadAccounts(true)} aria-busy={loading}>
            {loading ? <LoaderCircle size={15} className="spin" aria-hidden /> : <RefreshCw size={15} aria-hidden />}
            重新检测
          </button>
        </div>
        {loading && (
          <div className="faint small" role="status">
            正在逐个连接 GitHub 验证 SSH 别名（最多约 8 秒）…
          </div>
        )}
        {error && !loading && <div className="acc-error small" role="alert">检测失败：{error}</div>}
        {report && (
          <ul className="acc-list" aria-label="已检测到的账号">
            {report.accounts.length === 0 && <li className="faint small">未检测到可用的 GitHub 账号</li>}
            {report.accounts.map((a) => {
              const keys = identityNames(a.identityFiles);
              return (
                <li key={a.login} className="acc-item">
                  <div className="acc-item-head">
                    <b>@{a.login}</b>
                    <Chip status="ok" />
                  </div>
                  <div className="small">
                    <span className="faint">别名 </span>
                    {a.aliases.map((al, i) => (
                      <code key={al} className="acc-code" title={i === 0 ? "绑定时默认使用" : undefined}>
                        {al}
                      </code>
                    ))}
                  </div>
                  {keys.length > 0 && (
                    <div className="small">
                      <span className="faint">密钥 </span>
                      {keys.join("、")}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {failed.length > 0 && (
          <ul className="acc-list" aria-label="未通过验证的别名">
            {failed.map((p) => (
              <li key={p.alias} className="acc-item">
                <div className="acc-item-head">
                  <code className="acc-code">{p.alias}</code>
                  <Chip status={p.status} />
                </div>
                {p.message && <div className="small faint acc-msg">{p.message}</div>}
                {p.identityFiles.length > 0 && (
                  <div className="small">
                    <span className="faint">密钥 </span>
                    {identityNames(p.identityFiles).join("、")}
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
        <details className="acc-help small">
          <summary>如何添加账号</summary>
          <p className="faint">
            在 ~/.ssh/config 中为每个 GitHub 账号加一个 Host 别名（HostName 为 github.com，IdentityFile 指向该账号的密钥），并把公钥添加到对应
            GitHub 账号，然后点「重新检测」。
          </p>
          <pre className="acc-pre">{SSH_EXAMPLE}</pre>
        </details>
      </div>
    </div>
  );
}
