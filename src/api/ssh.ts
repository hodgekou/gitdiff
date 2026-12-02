// SSH connections to GitHub: the Host entries of ~/.ssh/config that reach github.com, what GitHub says each one is,
// adding a new one, and pointing a repository's remote at one. Typed wrappers around src-tauri/src/ssh.rs.
//
// Contract (shared by the backend and the frontend — change only together):
//  - GitDiff stores nothing about accounts and creates no files of its own. Every value here is read live from
//    ~/.ssh/config (+ Include), `ssh -G <alias>` and `ssh -T -o BatchMode=yes git@<alias>`; the only files it writes are
//    the ones the user confirmed: a new key pair, the Host block appended to a config file they picked, the mode of a
//    key file, a Host block's HostName/Port, and a repository's remote URL. No gitdiff.* git config, no app-owned
//    directory or Include, no backup or record files.
//  - Private key contents are never read. Public keys (`<key>.pub`) are read to show / copy them.
//  - Every process gets an argv array, never a shell. Key generation happens in-process (ssh-key crate), so a
//    passphrase never appears on a command line.
//  - The Host block that `add` appends (the frontend previews exactly this text, see hostBlock in lib/sshView.ts):
//
//        Host <alias>
//          HostName github.com
//          User git
//          IdentityFile <keyPath, exactly as given: "~/" is kept>
//          IdentitiesOnly yes
//
//    preceded by one empty line when the file is not empty and does not already end with an empty line, and ending
//    with a newline. The file is replaced atomically (temp file in the same directory + rename, mode kept; a new
//    ~/.ssh/config is created 0600 and a new ~/.ssh 0700).
import { invoke } from "@tauri-apps/api/core";

/** Result of `ssh -T` against one Host. */
export type HostStatus =
  | "ok" // GitHub greeted it ("Hi <login>!")
  | "denied" // Permission denied (publickey): the key is not on any GitHub account (or no key was offered)
  | "badPerms" // SSH refused a private key: "UNPROTECTED PRIVATE KEY FILE" (see badKey)
  | "hostkey" // host key mismatch / not verified (REMOTE HOST IDENTIFICATION HAS CHANGED, verification failed)
  | "timeout" // TCP connect timed out or was refused: typically port 22 blocked (fix: port 443, see usePort443)
  | "unreachable" // DNS failure, no route, …
  | "error"; // anything else (message holds the last stderr line)

export interface SshHost {
  /** the Host token; "github.com" for the implicit default when no Host block names it */
  alias: string;
  /** effective HostName / Port from `ssh -G` (github.com:22, or ssh.github.com:443) */
  hostname: string;
  port: number;
  /** effective IdentityFile paths from `ssh -G`, absolute, only those that exist (paths only, never contents) */
  identityFiles: string[];
  /** where the `Host` line is; null for the implicit github.com */
  source: { file: string; line: number } | null;
  status: HostStatus;
  /** GitHub login when status is "ok" */
  login: string | null;
  /** short detail for non-ok statuses (usually the last stderr line) */
  message: string | null;
  /** badPerms: the key file SSH refused and its octal mode, e.g. { path, mode: "644" }; mode is "" when unknown (Windows) */
  badKey: { path: string; mode: string } | null;
}

export interface SshReport {
  /** the user's home directory, for collapsing paths to "~/…" in the UI */
  home: string;
  /** ~/.ssh/config, whether or not it exists */
  configFile: string;
  /** files `add` may write to: ~/.ssh/config first (even if missing), then the existing files it Includes */
  configFiles: string[];
  /** Host entries whose effective HostName is github.com or ssh.github.com, in config order; the implicit
   *  github.com entry is included (alias "github.com", source null) unless a Host block already names it */
  hosts: SshHost[];
  /** every concrete Host token in the config files (also non-GitHub ones): a new alias must not be one of them */
  takenAliases: string[];
  /** private keys under ~/.ssh that have a .pub next to them and are not used by any "ok" host: the choices for
   *  "existing key" in the add dialog (absolute paths) */
  spareKeys: string[];
  /** Windows: state of the OpenSSH Authentication Agent service; "n/a" on other platforms */
  agent: "running" | "stopped" | "n/a";
}

export interface AddRequest {
  /** must match ALIAS_RE, not be "github.com" and not be in takenAliases */
  alias: string;
  /** "new": generate an Ed25519 key pair at keyPath (neither keyPath nor keyPath.pub may exist);
   *  "existing": keyPath must be one of spareKeys */
  mode: "new" | "existing";
  /** absolute or "~/…"; no ".." segments; no whitespace, quotes, #, % or $ (it is written unquoted after
   *  IdentityFile); file name matches FILE_RE and is not a reserved SSH name */
  keyPath: string;
  /** "new" only; "" = unencrypted key */
  passphrase: string;
  /** one of SshReport.configFiles */
  configFile: string;
}

export interface AddResult {
  host: SshHost;
  /** contents of the .pub file, one line */
  publicKey: string;
}

/** A repository remote and the SSH host `git push` to it goes through. */
export interface RepoRemote {
  name: string;
  /** the URL `git push <name>` uses (`git remote get-url --push`: pushurl if set, else url, after insteadOf /
   *  pushInsteadOf); credentials in it are redacted ("https://***@…"). With several push URLs: the first one, and
   *  kind is "other" (a refused push to it is not diagnosed). */
  url: string;
  /** of `url` — "ssh": git@<host>:owner/repo or ssh://git@<host>[:port]/owner/repo; "https": https://github.com/…;
   *  else "other" */
  kind: "ssh" | "https" | "other";
  /** ssh: the host part of the URL (an alias or github.com) */
  host: string | null;
  /** GitHub owner / repository name when the URL points at GitHub (ssh to a GitHub host, or https://github.com) */
  owner: string | null;
  repo: string | null;
}

/** Pages `openGithub` may open (the backend maps them to fixed URLs; the frontend never passes a URL). */
export type GithubPage =
  | "sshNew" // https://github.com/settings/ssh/new
  | "sshKeys" // https://github.com/settings/keys
  | "fingerprints"; // https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/githubs-ssh-key-fingerprints

export const ssh = {
  /** Read the config and probe every GitHub host (in parallel, ~8 s at most). Cached ~10 min unless `refresh`. */
  list: (refresh = false) => invoke<SshReport>("ssh_list", { refresh }),
  /** Probe one host again (updates the cache). */
  verify: (alias: string) => invoke<SshHost>("ssh_verify", { alias }),
  /** Generate / reuse the key, append the Host block, probe the new host. Refuses to overwrite anything. */
  add: (req: AddRequest) => invoke<AddResult>("ssh_add", { req }),
  /** Contents of the public key of a host's first identity file (`<key>.pub`). */
  publicKey: (alias: string) => invoke<string>("ssh_public_key", { alias }),
  /** chmod 600 the key SSH refused for this host (Unix; only a key in that host's identityFiles), then probe. */
  fixKeyPermissions: (alias: string) => invoke<SshHost>("ssh_fix_key_permissions", { alias }),
  /** In the host's own Host block: HostName ssh.github.com, Port 443 (replacing / adding those lines), then probe.
   *  Not for the implicit github.com entry (source null), nor for a Host line that also names other aliases or
   *  patterns (refused: the change would redirect them too). */
  usePort443: (alias: string) => invoke<SshHost>("ssh_use_port_443", { alias }),
  /** Windows: start the ssh-agent service (asks for elevation). Error elsewhere. */
  startAgent: () => invoke<void>("ssh_start_agent"),
  /** Open a fixed GitHub page in the default browser. */
  openGithub: (page: GithubPage) => invoke<void>("ssh_open_github", { page }),
  /** The repository's remotes. */
  repoRemotes: (repo: string) => invoke<RepoRemote[]>("ssh_repo_remotes", { repo }),
  /** Point a GitHub remote at another SSH host: `git remote set-url <remote> git@<alias>:<owner>/<repo>[.git]`
   *  (the ".git" suffix is kept as it was; every pushurl that points at GitHub is rewritten the same way). All or
   *  nothing: if a write fails, the ones already made are undone. `expected` is the RepoRemote.url the user
   *  confirmed: nothing is written if the remote now pushes elsewhere, and everything is undone unless git then
   *  pushes to the same owner/repo through `alias` (e.g. a pushInsteadOf rule pointing elsewhere). Returns the new URL. */
  setRemoteHost: (repo: string, remote: string, alias: string, expected: string) =>
    invoke<string>("ssh_set_remote_host", { repo, remote, alias, expected }),
};

/** Error prefixes `add` uses, so the dialog can put the message under the right field:
 *  ALIAS_TAKEN (alias in takenAliases / "github.com"), ALIAS_INVALID, KEY_EXISTS (keyPath or keyPath.pub exists),
 *  KEY_INVALID (path rules, not a spare key, missing .pub), CONFIG_INVALID (configFile not in configFiles).
 *  The error string is "<CODE>: <human text>"; anything else is a plain error. */
export const ADD_ERRORS = ["ALIAS_TAKEN", "ALIAS_INVALID", "KEY_EXISTS", "KEY_INVALID", "CONFIG_INVALID"] as const;
export type AddErrorCode = (typeof ADD_ERRORS)[number];

/** Host alias: also used in file names. */
export const ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** Key file name. */
export const FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** File names under ~/.ssh that belong to SSH itself and can never be a key. */
export const RESERVED_NAMES = ["config", "known_hosts", "known_hosts.old", "authorized_keys", "authorized_keys2", "environment", "rc"];
