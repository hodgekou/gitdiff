// What the local gh reports (installed, version, signed-in accounts), shared by Settings › GitHub CLI and the
// Pull Requests account choice; plus the last known "can this account read that repository" per account and
// repository, for the account menu. Read only: GitDiff never changes gh's accounts.
import { create } from "zustand";
import { errMsg } from "../api/git";
import { ghApi, type GhError, type GhStatus } from "../api/gh";

/** last access check: null error = the account can read the repository's pull requests */
export interface AccessCheck {
  error: GhError | null;
  at: number;
}

interface GhStore {
  status: GhStatus | null;
  loading: boolean;
  /** the status call itself failed */
  error: string | null;
  /** `${login}\0${targetKey}` -> last check */
  access: Record<string, AccessCheck>;
}

export const useGh = create<GhStore>(() => ({ status: null, loading: false, error: null, access: {} }));

export const accessKey = (login: string, target: string) => `${login.toLowerCase()}\0${target}`;

let inFlight: Promise<GhStatus | null> | null = null;
let seq = 0;

/** gh's state (backend-cached for a minute); `refresh` looks for gh and its accounts again. Only the
 *  latest request writes the store, so an older answer arriving late can't replace a newer one. */
export function loadGh(refresh = false): Promise<GhStatus | null> {
  if (inFlight && !refresh) return inFlight;
  const mine = ++seq;
  useGh.setState({ loading: true });
  const run = ghApi
    .status(refresh)
    .then((status) => {
      if (mine === seq) useGh.setState({ status, loading: false, error: null });
      return status;
    })
    .catch((e) => {
      if (mine === seq) useGh.setState({ loading: false, error: errMsg(e) });
      return null;
    })
    .finally(() => {
      if (inFlight === run) inFlight = null;
    });
  inFlight = run;
  return run;
}

export function recordAccess(login: string, target: string, error: GhError | null) {
  useGh.setState((s) => ({ access: { ...s.access, [accessKey(login, target)]: { error, at: Date.now() } } }));
}

export function clearAccess() {
  useGh.setState({ access: {} });
}
