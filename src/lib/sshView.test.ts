// Run: node --experimental-strip-types --test src/lib/sshView.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import type { RepoRemote, SshHost, SshReport } from "../api/ssh.ts";
import { setLocale } from "../i18n/index.ts";
import {
  addBackendError,
  addErrorText,
  addKeyPath,
  appendPreview,
  defaultCloneHost,
  defaultKeyName,
  effectiveCloneUrl,
  hostAction,
  hostBlock,
  isGithubSshRemote,
  joinKeyPath,
  newRemoteUrl,
  otherAccountLogin,
  parseGithubCloneInput,
  parsePushRefusal,
  remoteHostHint,
  statusText,
  suggestHost,
  suggestedAliases,
  switchCandidates,
  tildify,
  upsertHost,
  validateAdd,
  visibleSshHosts,
  type AddForm,
} from "./sshView.ts";

const host = (alias: string, p: Partial<SshHost> = {}): SshHost => ({
  alias,
  hostname: "github.com",
  port: 22,
  identityFiles: [],
  source: { file: "/Users/me/.ssh/config", line: 1 },
  status: "ok",
  login: null,
  message: null,
  badKey: null,
  ...p,
});

const report = (p: Partial<SshReport> = {}): SshReport => ({
  home: "/Users/me",
  configFile: "/Users/me/.ssh/config",
  configFiles: ["/Users/me/.ssh/config"],
  hosts: [],
  takenAliases: [],
  spareKeys: [],
  agent: "n/a",
  ...p,
});

const form = (p: Partial<AddForm> = {}): AddForm => ({ alias: "github-work", mode: "new", dir: "~/.ssh", file: "id_ed25519_github-work", existingKey: "", ...p });

// host block
test("hostBlock is exactly the block the backend appends", () => {
  assert.equal(
    hostBlock("github-work", "~/.ssh/id_ed25519_github-work"),
    "Host github-work\n  HostName github.com\n  User git\n  IdentityFile ~/.ssh/id_ed25519_github-work\n  IdentitiesOnly yes\n",
  );
  // the key path is kept exactly as given
  assert.match(hostBlock("a", "/abs/key"), /\n {2}IdentityFile \/abs\/key\n/);
});

test("appendPreview: block lines, with a separating empty line only when the file needs one", () => {
  const lines = ["Host a", "  HostName github.com", "  User git", "  IdentityFile ~/k", "  IdentitiesOnly yes"];
  assert.deepEqual(appendPreview("a", "~/k"), lines);
  assert.deepEqual(appendPreview("a", "~/k", null), lines);
  assert.deepEqual(appendPreview("a", "~/k", ""), lines);
  assert.deepEqual(appendPreview("a", "~/k", "Host x\n"), ["", ...lines]);
  assert.deepEqual(appendPreview("a", "~/k", "Host x"), ["", ...lines]);
  assert.deepEqual(appendPreview("a", "~/k", "Host x\n\n"), lines);
  assert.deepEqual(appendPreview("a", "~/k", "Host x\n  \n"), lines);
  assert.deepEqual(appendPreview("a", "~/k", "\n"), lines);
});

// paths
test("tildify collapses the home directory only", () => {
  assert.equal(tildify("/Users/me/.ssh/id_ed25519", "/Users/me"), "~/.ssh/id_ed25519");
  assert.equal(tildify("/Users/me/.ssh/id_ed25519", "/Users/me/"), "~/.ssh/id_ed25519");
  assert.equal(tildify("/Users/me", "/Users/me"), "~");
  assert.equal(tildify("/Users/meme/.ssh/k", "/Users/me"), "/Users/meme/.ssh/k");
  assert.equal(tildify("/etc/ssh/k", "/Users/me"), "/etc/ssh/k");
  assert.equal(tildify("C:\\Users\\me\\.ssh\\id", "C:\\Users\\me"), "~/.ssh/id");
  assert.equal(tildify("/x", ""), "/x");
  assert.equal(tildify("", "/Users/me"), "");
});

test("defaultKeyName follows the alias", () => {
  assert.equal(defaultKeyName("github-work"), "id_ed25519_github-work");
  assert.equal(defaultKeyName("  w "), "id_ed25519_w");
  assert.equal(defaultKeyName(""), "id_ed25519");
});

test("joinKeyPath joins folder and file name", () => {
  assert.equal(joinKeyPath("~/.ssh", "id"), "~/.ssh/id");
  assert.equal(joinKeyPath("~/.ssh/", "id"), "~/.ssh/id");
  assert.equal(joinKeyPath("~", "id"), "~/id");
  assert.equal(joinKeyPath("/", "id"), "/id");
  assert.equal(joinKeyPath(" /keys ", " id "), "/keys/id");
  assert.equal(joinKeyPath("C:\\Users\\me\\.ssh", "id"), "C:\\Users\\me\\.ssh\\id");
});

// add form
test("validateAdd: a well-formed new-key form is valid", () => {
  assert.deepEqual(validateAdd(form(), report()), {});
  assert.deepEqual(validateAdd(form({ dir: "/Users/me/keys" }), report()), {});
  assert.deepEqual(validateAdd(form({ dir: "~" }), report()), {});
  assert.deepEqual(validateAdd(form({ dir: "D:\\keys" }), report()), {});
});

test("validateAdd: alias errors", () => {
  const r = report({
    hosts: [host("github.com", { source: null }), host("gh-home", { source: { file: "/Users/me/.ssh/config", line: 12 } })],
    takenAliases: ["gh-home", "server"],
  });
  const err = (alias: string) => validateAdd(form({ alias }), r).alias;
  assert.deepEqual(err(""), { key: "errRequired" });
  assert.deepEqual(err("   "), { key: "errRequired" });
  assert.deepEqual(err("has space"), { key: "errChars" });
  assert.deepEqual(err("-dash"), { key: "errChars" });
  assert.deepEqual(err("a/b"), { key: "errChars" });
  assert.deepEqual(err("x".repeat(65)), { key: "errChars" });
  assert.deepEqual(err("github.com"), { key: "errGithub" });
  assert.deepEqual(err("GitHub.com"), { key: "errGithub" });
  assert.deepEqual(err("gh-home"), { key: "errExistsAt", file: "~/.ssh/config", line: 12 });
  assert.deepEqual(err("GH-HOME"), { key: "errExistsAt", file: "~/.ssh/config", line: 12 });
  assert.deepEqual(err("server"), { key: "errExists" });
  assert.equal(err("gh-work"), undefined);
  // no report yet: only the syntax is checked
  assert.deepEqual(validateAdd(form({ alias: "gh-home" }), null), {});
});

test("validateAdd: folder errors", () => {
  const err = (dir: string) => validateAdd(form({ dir }), report()).dir;
  assert.deepEqual(err(""), { key: "errRequired" });
  assert.deepEqual(err(".ssh"), { key: "errAbsolute" });
  assert.deepEqual(err("~me/.ssh"), { key: "errAbsolute" });
  assert.deepEqual(err("~/../etc"), { key: "errDotDot" });
  assert.deepEqual(err("/a/../b"), { key: "errDotDot" });
  assert.deepEqual(err("C:\\a\\..\\b"), { key: "errDotDot" });
  assert.equal(err("/a/..b"), undefined);
  assert.deepEqual(err("~/my keys"), { key: "errPathChars" });
  assert.deepEqual(err("/a/$HOME"), { key: "errPathChars" });
  assert.deepEqual(err("~/a#b"), { key: "errPathChars" });
});

test("validateAdd: file name errors", () => {
  const err = (file: string) => validateAdd(form({ file }), report()).file;
  assert.deepEqual(err(""), { key: "errRequired" });
  assert.deepEqual(err("id.pub"), { key: "errPub" });
  assert.deepEqual(err("id.PUB"), { key: "errPub" });
  assert.deepEqual(err(".hidden"), { key: "errChars" });
  assert.deepEqual(err("a b"), { key: "errChars" });
  assert.deepEqual(err("a/b"), { key: "errChars" });
  assert.deepEqual(err("config"), { key: "errReserved" });
  assert.deepEqual(err("known_hosts"), { key: "errReserved" });
  assert.deepEqual(err("authorized_keys"), { key: "errReserved" });
  assert.equal(err("id_ed25519_work"), undefined);
});

test("validateAdd: existing key must be one of the spare keys; new-key fields are ignored", () => {
  const r = report({ spareKeys: ["/Users/me/.ssh/id_rsa"] });
  assert.deepEqual(validateAdd(form({ mode: "existing", existingKey: "/Users/me/.ssh/id_rsa", dir: "", file: "" }), r), {});
  assert.deepEqual(validateAdd(form({ mode: "existing", existingKey: "" }), r), { key: { key: "errRequired" } });
  assert.deepEqual(validateAdd(form({ mode: "existing", existingKey: "/tmp/other" }), r), { key: { key: "errRequired" } });
});

test("addKeyPath: joined new path, or the spare key as is", () => {
  assert.equal(addKeyPath(form()), "~/.ssh/id_ed25519_github-work");
  assert.equal(addKeyPath(form({ mode: "existing", existingKey: "/Users/me/.ssh/id_rsa" })), "/Users/me/.ssh/id_rsa");
});

test("addErrorText is short and localized", () => {
  setLocale("zh-CN");
  assert.equal(addErrorText({ key: "errExistsAt", file: "~/.ssh/config", line: 3 }), "已存在：~/.ssh/config 第 3 行");
  assert.equal(addErrorText({ key: "errRequired" }), "必填");
  assert.equal(addErrorText({ key: "errFileExists" }), "文件已存在，不会覆盖");
  setLocale("en");
  assert.equal(addErrorText({ key: "errExistsAt", file: "~/.ssh/config", line: 3 }), "Exists: ~/.ssh/config line 3");
  setLocale("zh-CN");
});

test("addBackendError maps coded refusals to their field", () => {
  const f = form();
  assert.deepEqual(addBackendError("KEY_EXISTS: /Users/me/.ssh/id_ed25519_github-work already exists", f), { field: "file", error: { key: "errFileExists" } });
  assert.deepEqual(addBackendError("KEY_EXISTS: x.pub", form({ mode: "existing", existingKey: "/k" })), { field: "key", error: { key: "errFileExists" } });
  assert.deepEqual(addBackendError("ALIAS_TAKEN: Host github-work already exists", f), { field: "alias", error: { key: "errExists" } });
  assert.deepEqual(addBackendError("ALIAS_TAKEN: github.com", form({ alias: "github.com" })), { field: "alias", error: { key: "errGithub" } });
  assert.deepEqual(addBackendError("ALIAS_INVALID: bad", f), { field: "alias", error: { key: "errChars" } });
  assert.equal(addBackendError("CONFIG_INVALID: not an allowed config file", f), null);
  assert.equal(addBackendError("Host github-work already exists", f), null);
  assert.equal(addBackendError("permission denied", f), null);
});

// host status
test("statusText: short text per status, backend message for the rest", () => {
  setLocale("zh-CN");
  assert.equal(statusText(host("a", { status: "denied" })), "Permission denied (publickey)");
  assert.equal(statusText(host("a", { status: "badPerms" })), "私钥权限过宽，SSH 拒绝使用");
  assert.equal(statusText(host("a", { status: "hostkey" })), "SSH 主机密钥验证失败，请核对指纹");
  assert.equal(statusText(host("a", { status: "timeout" })), "22 端口超时");
  assert.equal(statusText(host("a", { status: "unreachable", message: "Could not resolve hostname" })), "Could not resolve hostname");
  assert.equal(statusText(host("a", { status: "error", message: "  boom " })), "boom");
  assert.equal(statusText(host("a", { status: "error" })), "连接失败");
  assert.equal(statusText(host("a", { status: "unreachable" })), "无法连接");
  assert.equal(statusText(host("a", { status: "ok" })), "");
  setLocale("en");
  assert.equal(statusText(host("a", { status: "timeout" })), "Port 22 timed out");
  setLocale("zh-CN");
});

test("hostAction: one fix per failing status", () => {
  assert.equal(hostAction(host("a", { status: "ok" })), null);
  assert.equal(hostAction(host("a", { status: "denied" })), "addKey");
  assert.equal(hostAction(host("a", { status: "badPerms" })), "fixPerms");
  assert.equal(hostAction(host("a", { status: "unknownHostKey" })), "trustHost");
  assert.equal(hostAction(host("a", { status: "hostkey" })), "fingerprints");
  assert.equal(hostAction(host("a", { status: "timeout" })), "port443");
  // the implicit github.com entry has no Host block to edit; already on 443: nothing to switch
  assert.equal(hostAction(host("github.com", { status: "timeout", source: null })), null);
  assert.equal(hostAction(host("a", { status: "timeout", port: 443 })), null);
  assert.equal(hostAction(host("a", { status: "unreachable" })), null);
  assert.equal(hostAction(host("a", { status: "error" })), null);
});

test("otherAccountLogin: another ok host already authenticates as the login", () => {
  const r = report({
    hosts: [
      host("github.com", { login: "Me", source: null }),
      host("gh-work", { login: "me" }),
      host("gh-x", { login: "other", status: "denied" }),
    ],
  });
  assert.equal(otherAccountLogin(r, "gh-work", "me"), "github.com");
  assert.equal(otherAccountLogin(r, "gh-new", "ME"), "github.com");
  assert.equal(otherAccountLogin(r, "gh-new", "someone"), null);
  // a failing host doesn't count
  assert.equal(otherAccountLogin(r, "gh-new", "other"), null);
  assert.equal(otherAccountLogin(report({ hosts: [host("gh-work", { login: "me" })] }), "gh-work", "me"), null);
  assert.equal(otherAccountLogin(r, "gh-new", null), null);
  assert.equal(otherAccountLogin(null, "gh-new", "me"), null);
});

test("upsertHost replaces by alias or appends (and marks the alias taken)", () => {
  const r = report({ hosts: [host("a", { status: "denied" })], takenAliases: ["a"] });
  const replaced = upsertHost(r, host("a", { login: "me" }));
  assert.equal(replaced.hosts.length, 1);
  assert.equal(replaced.hosts[0].login, "me");
  assert.deepEqual(replaced.takenAliases, ["a"]);
  const added = upsertHost(r, host("b"));
  assert.deepEqual(added.hosts.map((h) => h.alias), ["a", "b"]);
  assert.deepEqual(added.takenAliases, ["a", "b"]);
  assert.equal(r.hosts.length, 1, "not mutated");
});

// push refused
test("parsePushRefusal recognizes GitHub's SSH refusals", () => {
  assert.deepEqual(
    parsePushRefusal("ERROR: Permission to acme/widgets.git denied to octo-cat.\nfatal: Could not read from remote repository.\n"),
    { kind: "denied", owner: "acme", repo: "widgets", login: "octo-cat" },
  );
  assert.deepEqual(parsePushRefusal("ERROR: Permission to acme/my.repo denied to bob."), { kind: "denied", owner: "acme", repo: "my.repo", login: "bob" });
  assert.deepEqual(parsePushRefusal("ERROR: Repository not found.\nfatal: Could not read from remote repository."), { kind: "notFound" });
  assert.deepEqual(parsePushRefusal("git@github.com: Permission denied (publickey).\r\nfatal: Could not read"), { kind: "publickey" });
  assert.equal(parsePushRefusal(" ! [rejected]        main -> main (non-fast-forward)"), null);
  assert.equal(parsePushRefusal("ssh: connect to host github.com port 22: Operation timed out"), null);
  assert.equal(parsePushRefusal(""), null);
});

test("isGithubSshRemote: ssh remote with owner and repo", () => {
  const r: RepoRemote = { name: "origin", url: "git@gh-work:acme/w.git", kind: "ssh", host: "gh-work", owner: "acme", repo: "w" };
  assert.ok(isGithubSshRemote(r));
  assert.ok(!isGithubSshRemote({ ...r, kind: "https", host: null }));
  assert.ok(!isGithubSshRemote({ ...r, owner: null }));
  assert.ok(!isGithubSshRemote({ ...r, kind: "other" }));
  assert.ok(!isGithubSshRemote(undefined));
});

test("switchCandidates / suggestHost: other ok hosts, preferring the repository owner", () => {
  const hosts = [
    host("github.com", { login: "me", source: null }),
    host("gh-work", { login: "Acme-Bot" }),
    host("gh-old", { login: "acme-bot", status: "denied" }),
    host("gh-other", { login: "friend" }),
  ];
  assert.deepEqual(switchCandidates(hosts, "github.com").map((h) => h.alias), ["gh-work", "gh-other"]);
  assert.equal(suggestHost(hosts, "acme-bot", "github.com"), "gh-work");
  assert.equal(suggestHost(hosts, "nobody", "github.com"), null);
  assert.equal(suggestHost(hosts, null, "github.com"), null);
  // the current host is never suggested
  assert.equal(suggestHost(hosts, "acme-bot", "gh-work"), null);
});

test("newRemoteUrl keeps .git only when the old URL had it", () => {
  assert.equal(newRemoteUrl("git@github.com:acme/w.git", "gh-work", "acme", "w"), "git@gh-work:acme/w.git");
  assert.equal(newRemoteUrl("git@github.com:acme/w", "gh-work", "acme", "w"), "git@gh-work:acme/w");
  assert.equal(newRemoteUrl("ssh://git@github.com:22/acme/w.git/", "gh-work", "acme", "w"), "git@gh-work:acme/w.git");
  assert.equal(newRemoteUrl("git@github.com:acme/w.git", "gh-work", "acme", "w.git"), "git@gh-work:acme/w.git");
});

test("visibleSshHosts: empty when only unauthenticated implicit github.com exists", () => {
  assert.deepEqual(visibleSshHosts([host("github.com", { source: null, status: "denied", login: null })]), []);
  assert.deepEqual(visibleSshHosts([host("github.com", { source: null, status: "unknownHostKey", login: null })]), []);
  assert.deepEqual(
    visibleSshHosts([
      host("github.com", { source: null, status: "denied", login: null }),
      host("github-work", { status: "denied", login: null }),
    ]).map((h) => h.alias),
    ["github-work"],
  );
  assert.deepEqual(
    visibleSshHosts([host("github.com", { source: null, status: "ok", login: "alice" })]).map((h) => h.alias),
    ["github.com"],
  );
});

test("suggestedAliases skips aliases already configured", () => {
  assert.deepEqual(suggestedAliases(null), ["github-personal", "github-work"]);
  assert.deepEqual(
    suggestedAliases(report({ takenAliases: ["github-personal"] })),
    ["github-work", "github-2"],
  );
});

test("parseGithubCloneInput / defaultCloneHost / effectiveCloneUrl support dual GitHub SSH accounts", () => {
  const aliases = ["github-personal", "github-work"];
  const okHosts = [
    host("github-personal", { login: "alice" }),
    host("github-work", { login: "bob" }),
  ];

  const httpsBob = parseGithubCloneInput("https://github.com/Bob/secret-service", aliases);
  assert.deepEqual(httpsBob, { kind: "github", owner: "Bob", repo: "secret-service", explicitAlias: null, shorthand: false });
  assert.equal(defaultCloneHost(okHosts, httpsBob), "github-work");
  assert.equal(effectiveCloneUrl("https://github.com/Bob/secret-service", "github-work", aliases), "git@github-work:Bob/secret-service.git");

  const sshWork = parseGithubCloneInput("git@github-work:acme/platform.git", aliases);
  assert.deepEqual(sshWork, { kind: "github", owner: "acme", repo: "platform", explicitAlias: "github-work", shorthand: false });
  assert.equal(defaultCloneHost(okHosts, sshWork), "github-work");
  assert.equal(effectiveCloneUrl("git@github-work:acme/platform.git", "github-personal", aliases), "git@github-personal:acme/platform.git");

  const shorthand = parseGithubCloneInput("alice/notes", aliases);
  assert.deepEqual(shorthand, { kind: "github", owner: "alice", repo: "notes", explicitAlias: null, shorthand: true });
  assert.equal(defaultCloneHost(okHosts, shorthand), "github-personal");
  assert.equal(effectiveCloneUrl("alice/notes", "github-personal", aliases), "git@github-personal:alice/notes.git");
  assert.equal(effectiveCloneUrl("alice/notes", "", aliases), "https://github.com/alice/notes.git");

  const gitlab = parseGithubCloneInput("https://gitlab.com/acme/platform.git", aliases);
  assert.deepEqual(gitlab, { kind: "other" });
  assert.equal(defaultCloneHost(okHosts, gitlab), "");
  assert.equal(effectiveCloneUrl("https://gitlab.com/acme/platform.git", "github-work", aliases), "https://gitlab.com/acme/platform.git");
});

test("remoteHostHint: suggests the SSH alias the repository's other remotes use", () => {
  const remote = (name: string, url: string, host: string | null, owner: string | null = "o"): RepoRemote => ({
    name, url, kind: host ? "ssh" : "https", host, owner, repo: owner ? "r" : null,
  });
  const origin = remote("origin", "git@work:me/r.git", "work");
  const up = "git@github.com:AfterShip/r.git";

  // github.com over SSH or HTTPS -> the alias, keeping ".git" as typed
  assert.deepEqual(remoteHostHint(up, [origin]), { alias: "work", url: "git@work:AfterShip/r.git" });
  assert.deepEqual(remoteHostHint("https://github.com/AfterShip/r", [origin]), { alias: "work", url: "git@work:AfterShip/r" });
  assert.deepEqual(remoteHostHint("ssh://git@github.com/AfterShip/r.git", [origin]), { alias: "work", url: "git@work:AfterShip/r.git" });

  // already on the alias (any case), empty, not GitHub, or owner/repo shorthand: nothing
  assert.equal(remoteHostHint("git@WORK:AfterShip/r.git", [origin]), null);
  assert.equal(remoteHostHint("", [origin]), null);
  assert.equal(remoteHostHint("git@gitlab.com:a/b.git", [origin]), null);
  assert.equal(remoteHostHint("AfterShip/r", [origin]), null);

  // the remote being edited doesn't count, nor do github.com / non-GitHub / HTTPS remotes
  assert.equal(remoteHostHint(up, [origin], "origin"), null);
  assert.equal(remoteHostHint("git@work:me/r.git", [remote("upstream", up, "github.com")]), null);
  assert.equal(remoteHostHint(up, [remote("gl", "git@gitlab:a/b.git", "gitlab", null)]), null);
  assert.equal(remoteHostHint(up, [remote("h", "https://github.com/o/r", null)]), null);

  // several aliases: ambiguous, no suggestion; the same alias twice is still one
  assert.equal(remoteHostHint(up, [origin, remote("x", "git@home:me/r.git", "home")]), null);
  assert.deepEqual(remoteHostHint(up, [origin, remote("x", "git@Work:me/x.git", "Work")])?.alias, "work");
});
