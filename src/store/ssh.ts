// SSH connections to GitHub (Settings › SSH 连接) + the open state of the SSH dialogs.
// Nothing here is stored: the report is read live from the backend (src/api/ssh.ts), which caches probes ~10 min.
import { create } from "zustand";
import { ssh, type RepoRemote, type SshHost, type SshReport } from "../api/ssh";
import { errMsg } from "../api/git";
import { upsertHost, type PushRefusal } from "../lib/sshView";

interface SshStore {
  report: SshReport | null;
  /** a list is running (probes take up to ~8 s) */
  loading: boolean;
  error: string | null;
}

export const useSsh = create<SshStore>(() => ({ report: null, loading: false, error: null }));

let inflight: Promise<SshReport | null> | null = null;
let seq = 0;
/** Per-host updates (verify / add / fix) newer than an in-flight `loadSsh`, so an older `list` never clobbers them. */
const recentPatches = new Map<string, { seq: number; host: SshHost }>();

function applyNewerPatches(report: SshReport, requestSeq: number): SshReport {
  let out = report;
  for (const [alias, entry] of recentPatches) {
    if (entry.seq > requestSeq) {
      out = upsertHost(out, entry.host);
    } else {
      recentPatches.delete(alias);
    }
  }
  return out;
}

/**
 * Read the hosts. `refresh` re-probes every host; concurrent non-refresh calls share one request, and a
 * newer request's result always wins over an older one.
 */
export function loadSsh(refresh = false): Promise<SshReport | null> {
  if (inflight && !refresh) return inflight;
  const my = ++seq;
  useSsh.setState({ loading: true, error: null });
  const p = ssh
    .list(refresh)
    .then((raw) => {
      const report = applyNewerPatches(raw, my);
      if (my === seq) useSsh.setState({ report, loading: false, error: null });
      return report;
    })
    .catch((e) => {
      if (my === seq) useSsh.setState({ loading: false, error: errMsg(e) });
      return null;
    })
    .finally(() => {
      if (inflight === p) inflight = null;
    });
  inflight = p;
  return p;
}

/** Replace the store's report from an authoritative mutation (e.g. `ssh.remove`). */
export function setSshReport(report: SshReport) {
  ++seq;
  recentPatches.clear();
  inflight = null;
  useSsh.setState({ report, loading: false, error: null });
}

/** The report if loaded, else start loading it in the background. */
export function ensureSsh(): SshReport | null {
  const { report, loading } = useSsh.getState();
  if (!report && !loading) void loadSsh();
  return report;
}

/** Put a host the backend just probed (verify / fix / add) into the report without losing to an older list call. */
export function patchHost(host: SshHost) {
  recentPatches.set(host.alias, { seq: seq + 1, host });
  const { report } = useSsh.getState();
  if (report) useSsh.setState({ report: upsertHost(report, host) });
  else void loadSsh();
}

// --- dialogs
export interface SwitchHostRequest {
  remote: RepoRemote & { owner: string; repo: string };
  refusal?: PushRefusal;
  /** resolves with the chosen alias, or null when cancelled */
  resolve: (alias: string | null) => void;
}

export type SshDialog =
  | { kind: "add" }
  /** publicKey: known right after adding; otherwise read with ssh.publicKey(alias) */
  | { kind: "addKey"; alias: string; publicKey?: string }
  | ({ kind: "push" } & SwitchHostRequest);

export const useSshDialog = create<{ dialog: SshDialog | null }>(() => ({ dialog: null }));

/** Close the open dialog (a pending push question is answered with "cancel"). */
export function closeSshDialog() {
  const d = useSshDialog.getState().dialog;
  useSshDialog.setState({ dialog: null });
  if (d?.kind === "push") d.resolve(null);
}

export function openAddDialog() {
  closeSshDialog();
  useSshDialog.setState({ dialog: { kind: "add" } });
}

export function openAddKeyDialog(alias: string, publicKey?: string) {
  closeSshDialog();
  useSshDialog.setState({ dialog: { kind: "addKey", alias, publicKey } });
}

/** Ask which host a refused push should go through instead; null = cancelled. */
export function askSwitchHost(remote: SwitchHostRequest["remote"], refusal?: PushRefusal): Promise<string | null> {
  closeSshDialog();
  return new Promise((resolve) => {
    useSshDialog.setState({
      dialog: {
        kind: "push",
        remote,
        refusal,
        resolve: (alias) => {
          if (useSshDialog.getState().dialog?.kind === "push") useSshDialog.setState({ dialog: null });
          resolve(alias);
        },
      },
    });
  });
}
