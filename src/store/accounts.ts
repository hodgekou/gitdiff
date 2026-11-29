// GitHub accounts detected on this machine (from ~/.ssh/config) + the bind dialog's open state.
// Per-repo bindings live in the repo store (RepoData.binding); bind / unbind ops live in ops.ts.
import { create } from "zustand";
import { accounts, noreplyEmail, type AccountsReport } from "../api/accounts";
import { errMsg } from "../api/git";
import { isValidLogin } from "../lib/accountsView";

interface AccountsStore {
  report: AccountsReport | null;
  /** a detection is running (probes take up to ~8 s) */
  loading: boolean;
  error: string | null;
}

export const useAccounts = create<AccountsStore>(() => ({ report: null, loading: false, error: null }));

let inflight: Promise<AccountsReport | null> | null = null;
let seq = 0;

/**
 * Detect accounts. The backend caches results (~10 min); `refresh` re-probes. Concurrent non-refresh
 * calls share one request; a newer request's result always wins over an older one.
 */
export function loadAccounts(refresh = false): Promise<AccountsReport | null> {
  if (inflight && !refresh) return inflight;
  const my = ++seq;
  useAccounts.setState({ loading: true, error: null });
  const p = accounts
    .list(refresh)
    .then((report) => {
      if (my === seq) useAccounts.setState({ report, loading: false, error: null });
      return report;
    })
    .catch((e) => {
      if (my === seq) useAccounts.setState({ loading: false, error: errMsg(e) });
      return null;
    })
    .finally(() => {
      if (inflight === p) inflight = null;
    });
  inflight = p;
  return p;
}

/** The report if already loaded, else start loading it in the background. */
export function ensureAccounts(): AccountsReport | null {
  const { report, loading } = useAccounts.getState();
  if (!report && !loading) void loadAccounts();
  return report;
}

// ---------------------------------------------------------------- noreply email
const noreplyCache = new Map<string, Promise<string | null>>();

/** GitHub noreply address of a login (cached per login), or null when it can't be fetched within 6 s. */
export function fetchNoreply(login: string): Promise<string | null> {
  const key = login.toLowerCase();
  const hit = noreplyCache.get(key);
  if (hit) return hit;
  if (!isValidLogin(login)) return Promise.resolve(null);
  const timeout = new Promise<null>((resolve) => window.setTimeout(() => resolve(null), 6000));
  const p = Promise.race([noreplyEmail(login).catch(() => null), timeout]);
  noreplyCache.set(key, p);
  // failures are not cached: the network may be back next time
  void p.then((v) => {
    if (v === null && noreplyCache.get(key) === p) noreplyCache.delete(key);
  });
  return p;
}

// ---------------------------------------------------------------- bind dialog
export interface BindDialogReq {
  /** repo to bind; null = edit the default account (Settings → GitHub accounts) instead */
  root: string | null;
  /** preselected login (from the toolbar submenu or a suggestion) */
  login?: string;
}
export const useBindDialog = create<{ req: BindDialogReq | null }>(() => ({ req: null }));
export const openBindDialog = (root: string, login?: string) => useBindDialog.setState({ req: { root, login } });
export const openDefaultAccountDialog = (login?: string) => useBindDialog.setState({ req: { root: null, login } });
export const closeBindDialog = () => useBindDialog.setState({ req: null });
