// Run: node --experimental-strip-types --test src/lib/accountsView.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AccountsReport, ApplyResult, RepoBinding, SshProbe } from "../api/accounts.ts";
import { setLocale } from "../i18n/index.ts";
import {
  accountNoreply,
  aliasConfirmed,
  applySummary,
  listPaths,
  badgeState,
  badgeVisible,
  countApply,
  hasMultipleAccounts,
  sshAccounts,
  failedProbes,
  fileBase,
  findAccount,
  fixRequest,
  identityLine,
  identityNames,
  isNoreplyEmail,
  isValidLogin,
  mismatchDetail,
  probeView,
  sameLogin,
  shouldSuggest,
  suggestedEmail,
  validateBind,
} from "./accountsView.ts";

const binding = (p: Partial<RepoBinding> = {}): RepoBinding => ({
  login: "octocat",
  alias: "github-octocat",
  userName: "octocat",
  userEmail: "1+octocat@users.noreply.github.com",
  expectedEmail: "1+octocat@users.noreply.github.com",
  ok: true,
  problems: [],
  ...p,
});

test("badge: not loaded / unbound / ok / bad", () => {
  assert.equal(badgeState(undefined).kind, "hidden");
  const u = badgeState(null);
  assert.equal(u.kind, "unbound");
  assert.equal(u.label, "未绑定账号");
  const ok = badgeState(binding());
  assert.equal(ok.kind, "ok");
  assert.equal(ok.label, "@octocat");
  assert.match(ok.title, /github-octocat/);
  const bad = badgeState(binding({ ok: false, userEmail: "me@corp.example", problems: ["user.email 与绑定邮箱不一致"] }));
  assert.equal(bad.kind, "bad");
  assert.equal(bad.label, "@octocat");
  assert.match(bad.title, /• user\.email 与绑定邮箱不一致/);
  assert.match(bad.title, /me@corp\.example/);
  // not ok without problem texts still explains something
  assert.match(badgeState(binding({ ok: false })).title, /不一致/);
});

test("identityLine fills placeholders", () => {
  assert.equal(identityLine("A", "a@b.c"), "A <a@b.c>");
  assert.equal(identityLine(null, " "), "（未设置姓名） <未设置邮箱>");
});

test("probe status labels and tones", () => {
  assert.deepEqual(probeView("ok"), { label: "已连接", tone: "ok" });
  assert.equal(probeView("denied").tone, "danger");
  assert.equal(probeView("hostkey").tone, "warn");
  assert.equal(probeView("unreachable").tone, "warn");
  assert.equal(probeView("error").tone, "danger");
  assert.deepEqual(probeView("something-new"), probeView("error"));
});

test("identity files are reduced to unique basenames", () => {
  assert.equal(fileBase("/Users/x/.ssh/id_ed25519"), "id_ed25519");
  assert.equal(fileBase("C:\\Users\\x\\.ssh\\id_rsa_work"), "id_rsa_work");
  assert.equal(fileBase("~/.ssh/key/"), "key");
  assert.deepEqual(identityNames(["~/.ssh/a", "/home/u/.ssh/a", "~/.ssh/b"]), ["a", "b"]);
});

test("failed probes", () => {
  const p = (status: SshProbe["status"]): SshProbe => ({ alias: status, hostname: "github.com", identityFiles: [], login: null, status, message: null });
  assert.deepEqual(failedProbes([p("ok"), p("denied"), p("error")]).map((x) => x.alias), ["denied", "error"]);
});

test("login matching is case-insensitive", () => {
  assert.ok(sameLogin("OctoCat", "octocat"));
  assert.ok(!sameLogin("a", null));
  const accounts = [{ login: "monalisa", aliases: ["github-monalisa"], identityFiles: [] }];
  assert.equal(findAccount(accounts, "Monalisa")?.login, "monalisa");
  assert.equal(findAccount(accounts, "other"), null);
});

test("login syntax", () => {
  assert.ok(isValidLogin("octocat"));
  assert.ok(isValidLogin("a-b-c1"));
  assert.ok(!isValidLogin("-a"));
  assert.ok(!isValidLogin("a--b"));
  assert.ok(!isValidLogin("a/../b"));
  assert.ok(!isValidLogin("x".repeat(40)));
});

test("email suggestion falls back to empty with a hint", () => {
  const ok = suggestedEmail("1+a@users.noreply.github.com");
  assert.equal(ok.email, "1+a@users.noreply.github.com");
  assert.match(ok.hint, /noreply/);
  const fail = suggestedEmail(null);
  assert.equal(fail.email, "");
  assert.match(fail.hint, /手动填写/);
  assert.ok(isNoreplyEmail("1+a@users.noreply.github.com"));
  assert.ok(!isNoreplyEmail("a@corp.example"));
});

test("bind form validation", () => {
  const base = { login: "a", alias: "github-a", name: "a", email: "a@b.co" };
  assert.equal(validateBind(base), null);
  assert.match(validateBind({ ...base, alias: "" }) ?? "", /别名/);
  assert.match(validateBind({ ...base, name: " " }) ?? "", /姓名/);
  assert.match(validateBind({ ...base, name: "a <b>" }) ?? "", /姓名/);
  assert.match(validateBind({ ...base, email: "" }) ?? "", /邮箱/);
  assert.match(validateBind({ ...base, email: "nope" }) ?? "", /格式/);
  assert.match(validateBind({ ...base, email: "a b@c.d" }) ?? "", /格式/);
});

test("fix request restores the expected identity", () => {
  assert.deepEqual(fixRequest(binding({ ok: false, userEmail: "me@corp.example" })), {
    login: "octocat",
    alias: "github-octocat",
    name: "octocat",
    email: "1+octocat@users.noreply.github.com",
  });
  assert.equal(fixRequest(binding({ userName: null }))?.name, "octocat");
  assert.equal(fixRequest(binding({ expectedEmail: null })), null);
  assert.equal(fixRequest(null), null);
});

test("ACCOUNT_MISMATCH detection", () => {
  const P = "ACCOUNT_MISMATCH:";
  assert.equal(mismatchDetail("ACCOUNT_MISMATCH: user.email a ≠ b", P), "user.email a ≠ b");
  assert.equal(mismatchDetail("  ACCOUNT_MISMATCH:x", P), "x");
  assert.equal(mismatchDetail("fatal: nothing to commit", P), null);
});

test("suggest only for unbound, not dismissed repos", () => {
  assert.ok(shouldSuggest(null, "a", "/r", []));
  assert.ok(!shouldSuggest(null, "a", "/r", ["/r"]));
  assert.ok(!shouldSuggest(undefined, "a", "/r", []));
  assert.ok(!shouldSuggest(binding(), "a", "/r", []));
  assert.ok(!shouldSuggest(null, null, "/r", []));
});

test("account badge only when there is a choice", () => {
  const report = (n: number): AccountsReport => ({
    accounts: Array.from({ length: n }, (_, i) => ({ login: `u${i}`, aliases: [`gh-${i}`], identityFiles: [] })),
    probes: [],
    sshConfig: null,
  });
  assert.ok(!hasMultipleAccounts(null));
  assert.ok(!hasMultipleAccounts(report(1)));
  assert.ok(hasMultipleAccounts(report(2)));
  // one configured alias whose key also authenticates the always-probed github.com: still one choice
  const implicit: AccountsReport = {
    accounts: [{ login: "octocat", aliases: ["gh-me", "github.com"], identityFiles: [] }],
    probes: [],
    sshConfig: null,
  };
  assert.ok(!hasMultipleAccounts(implicit));
  assert.ok(!badgeVisible(null, implicit, false));
  // unbound: hidden with no / one account, shown with several or with a default account
  assert.ok(!badgeVisible(null, null, false));
  assert.ok(!badgeVisible(null, report(1), false));
  assert.ok(badgeVisible(null, report(2), false));
  assert.ok(badgeVisible(null, report(1), true));
  // bound: always shown; not loaded: never
  assert.ok(badgeVisible(binding(), report(0), false));
  assert.ok(!badgeVisible(undefined, report(2), true));
});

test("apply-to-all summary", () => {
  const r = (status: string): ApplyResult => ({ repo: "/r", status: status as ApplyResult["status"], detail: null });
  const c = countApply([r("applied"), r("applied"), r("bound"), r("no_github"), r("other_owner"), r("error"), r("from-the-future")]);
  assert.deepEqual(c, { applied: 2, bound: 1, no_github: 1, other_owner: 1, own_identity: 0, undetected: 0, error: 2 });
  assert.equal(applySummary([r("applied")], "octocat"), "已将 1 个仓库绑定到 @octocat");
  const all = [r("applied"), r("bound"), r("no_github"), r("other_owner"), { repo: "/x", status: "error" as const, detail: "boom" }];
  const lines = applySummary(all, "octocat").split("\n");
  assert.equal(lines.length, 6);
  assert.equal(lines[5], "/x: boom");
  const skipped = applySummary([r("own_identity"), r("undetected")], "octocat", 2).split("\n");
  assert.deepEqual(skipped.map((l) => l.slice(0, 3)), ["已将 ", "2 个", "1 个", "1 个"]);
  assert.match(skipped[1], /手动解除/);
});

test("confirmation list and confirmed alias", () => {
  assert.equal(listPaths(["/a", "/b"]), "• /a\n• /b");
  assert.equal(listPaths(["/a", "/b", "/c"], 2), "• /a\n• /b\n… 以及另外 1 个");
  const accounts = [{ login: "Octocat", aliases: ["gh"], identityFiles: [] }];
  assert.ok(aliasConfirmed(accounts, "octocat", "gh"));
  assert.ok(!aliasConfirmed(accounts, "octocat", "gh-other"));
  assert.ok(!aliasConfirmed(accounts, "someone", "gh"));
  assert.ok(!aliasConfirmed(undefined, "octocat", "gh"));
});

test("bind form follows the backend's name / email rules", () => {
  const ok = { login: "octocat", alias: "gh", name: "Octo Cat", email: "1+octocat@users.noreply.github.com" };
  assert.equal(validateBind(ok), null);
  assert.equal(validateBind({ ...ok, name: "  Octo  " }), null);
  for (const name of ["-n", "--author=x", "a<b", "a>b", "a\nb", "a\u0007b", "a\u0085b", "x".repeat(201)]) {
    assert.notEqual(validateBind({ ...ok, name }), null, JSON.stringify(name));
  }
  assert.equal(validateBind({ ...ok, name: "名".repeat(200) }), null);
  for (const email of ["-x@a.b", "a@b", "a b@c.d", "a@b@c.d", "@c.d", "a@.c.d", "a@-c.d", "a@c.d.", "a@c..d", "a,b@c.d", "a;b@c.d", "<a@c.d>"]) {
    assert.notEqual(validateBind({ ...ok, email }), null, email);
  }
});

test("English texts", () => {
  setLocale("en");
  try {
    assert.equal(badgeState(null).label, "No account");
    assert.match(badgeState(binding()).title, /^Bound to @octocat \(SSH alias github-octocat\)\nCommit identity: /);
    assert.match(badgeState(binding({ ok: false })).title, /doesn't match the bound account/);
    assert.equal(identityLine(null, ""), "(no name set) <no email set>");
    assert.deepEqual(probeView("denied"), { label: "Authentication denied", tone: "danger" });
    assert.equal(probeView("something-new").label, "Error");
    assert.match(suggestedEmail(null).hint, /manually/);
    const base = { login: "a", alias: "github-a", name: "a", email: "a@b.co" };
    assert.equal(validateBind({ ...base, alias: "" }), "Choose an SSH alias");
    assert.equal(validateBind({ ...base, email: "nope" }), "The commit email is not valid");
  } finally {
    setLocale("zh-CN");
  }
});

test("offline fallback requires an ID-based privacy address matching the selected account", () => {
  const email = "123+Octocat@users.noreply.github.com";
  assert.equal(accountNoreply("octocat", email), email);
  for (const invalid of ["octocat@users.noreply.github.com", "123+other@users.noreply.github.com", "octocat@example.test", email + "\n", null]) {
    assert.equal(accountNoreply("octocat", invalid), null);
  }
});

test("each authenticated alias appears separately with its own key files", () => {
  const aliases = ["gh-home", "gh-work"];
  const report: AccountsReport = {
    sshConfig: null,
    accounts: [{ login: "octocat", aliases, identityFiles: aliases }],
    probes: aliases.map((alias) => ({ alias, login: "octocat", status: "ok", hostname: "github.com", identityFiles: [alias], message: null })),
  };
  assert.ok(hasMultipleAccounts(report));
  assert.deepEqual(sshAccounts(report), aliases.map((alias) => ({ login: "octocat", alias, identityFiles: [alias] })));
});
