// The local GitHub CLI as GitDiff sees it (Settings › GitHub CLI, PR account choice). Typed wrappers around
// src-tauri/src/gh.rs. GitDiff only reads gh's state: it never signs in / out, never switches gh's active account
// and never receives a token (the backend hands one to a single gh child in GH_TOKEN).
import { invoke } from "@tauri-apps/api/core";

export type GhErrorKind =
  | "ghMissing" // no gh executable
  | "notLoggedIn" // gh has no account
  | "accountMissing" // the bound account is no longer signed in to gh
  | "unsupported" // gh too old for per-account commands
  | "noAccess" // repository not found / not visible to the account
  | "sso" // organization SAML SSO not authorized for the account's token
  | "tokenInvalid" // token rejected / expired
  | "rateLimited"
  | "network"
  | "other";

export interface GhError {
  kind: GhErrorKind;
  message: string;
}

export interface GhAccount {
  host: string;
  login: string;
  /** gh's active account for its host */
  active: boolean;
  /** "success" when the token works */
  state: string;
  tokenSource: string;
  gitProtocol: string;
  scopes: string[];
  error: string | null;
  /** what a failed state means; "network": gh couldn't reach GitHub to check, the token may be fine */
  errorKind: GhErrorKind | null;
}

export interface GhStatus {
  installed: boolean;
  path: string | null;
  version: string | null;
  /** gh can run a command as a chosen account (`gh auth token --user`) */
  multiAccount: boolean;
  statusJson: boolean;
  accounts: GhAccount[];
  /** token variables GitDiff was started with (names only); GitDiff ignores them */
  envTokens: string[];
  error: GhError | null;
}

export const ghApi = {
  status: (refresh: boolean) => invoke<GhStatus>("gh_status", { refresh }),
};
