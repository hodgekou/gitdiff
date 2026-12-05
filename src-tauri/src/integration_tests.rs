//! End-to-end tests of the git commands against a real temporary repository.
use crate::commands::*;
use std::path::{Path, PathBuf};
use std::process::Command;

/// Test git with a fixed identity: CI machines have no global user.name/email, and
/// clones (submodules) don't inherit the per-repo config `temp_repo` sets.
fn git_cmd(dir: &Path) -> Command {
    let mut c = Command::new("git");
    c.current_dir(dir)
        .env("GIT_AUTHOR_NAME", "Tester")
        .env("GIT_AUTHOR_EMAIL", "t@example.com")
        .env("GIT_COMMITTER_NAME", "Tester")
        .env("GIT_COMMITTER_EMAIL", "t@example.com");
    c
}

fn sh(dir: &Path, args: &[&str]) -> String {
    let o = git_cmd(dir).args(args).output().expect("git");
    assert!(
        o.status.success(),
        "git {:?}: {}",
        args,
        String::from_utf8_lossy(&o.stderr)
    );
    String::from_utf8_lossy(&o.stdout).into_owned()
}

fn sh_code(dir: &Path, args: &[&str]) -> i32 {
    git_cmd(dir)
        .args(args)
        .output()
        .expect("git")
        .status
        .code()
        .unwrap_or(-1)
}

fn temp_repo(name: &str) -> PathBuf {
    let base = std::env::temp_dir().join(format!("gitdiff-it-{}-{}", name, std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    std::fs::create_dir_all(&base).unwrap();
    // Windows: canonicalize returns a `\\?\C:\...` path, which git can't use as a remote URL.
    let base = crate::validate::simplify(std::fs::canonicalize(&base).unwrap());
    sh(&base, &["init", "-q", "-b", "main"]);
    // Git for Windows defaults to autocrlf=true; tests compare exact file contents.
    sh(&base, &["config", "core.autocrlf", "false"]);
    sh(&base, &["config", "user.name", "Tester"]);
    sh(&base, &["config", "user.email", "t@example.com"]);
    sh(&base, &["config", "commit.gpgsign", "false"]);
    base
}

fn block<T>(f: impl std::future::Future<Output = T>) -> T {
    tauri::async_runtime::block_on(f)
}

fn s(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

fn discard(
    repo: String,
    tracked: Vec<String>,
    untracked: Vec<String>,
) -> impl std::future::Future<Output = Result<(), String>> {
    crate::commands::discard(repo, tracked, untracked, None)
}

#[test]
fn full_workflow() {
    let dir = temp_repo("wf");
    let r = s(&dir);

    // empty repo
    assert!(log_value(&r).as_array().unwrap().is_empty());
    let st = block(repo_state(r.clone())).unwrap();
    assert!(st_head_none(&st));

    std::fs::write(dir.join("a.txt"), "one\ntwo\nthree\n").unwrap();
    std::fs::write(dir.join("中文.md"), "你好\n").unwrap();
    block(stage(r.clone(), vec![])).unwrap();
    let c1 = block(commit(r.clone(), "first commit\n\nbody".into(), false)).unwrap();
    assert_eq!(c1.after.len(), 40);
    assert_eq!(c1.before, None);
    assert_eq!(c1.branch.as_deref(), Some("main"));

    // branch + merge to create a merge commit
    block(action(
        r.clone(),
        serde_json::from_str(
            r#"{"type":"createBranch","name":"feat/x","start":"HEAD","checkout":true}"#,
        )
        .unwrap(),
    ))
    .unwrap();
    std::fs::write(dir.join("b.txt"), "feature\n").unwrap();
    block(stage(r.clone(), vec!["b.txt".into()])).unwrap();
    block(commit(r.clone(), "feat".into(), false)).unwrap();
    block(action(
        r.clone(),
        serde_json::from_str(r#"{"type":"checkout","target":"main"}"#).unwrap(),
    ))
    .unwrap();
    std::fs::write(dir.join("a.txt"), "one\nTWO\nthree\n").unwrap();
    block(stage(r.clone(), vec!["a.txt".into()])).unwrap();
    block(commit(r.clone(), "main change".into(), false)).unwrap();
    block(action(
        r.clone(),
        serde_json::from_str(r#"{"type":"merge","target":"feat/x","mode":"no-ff"}"#).unwrap(),
    ))
    .unwrap();

    let commits = log_value(&r);
    let commits = commits.as_array().unwrap();
    assert_eq!(commits.len(), 4);
    let merge = &commits[0];
    let detail = block(commit_detail(r.clone(), merge_sha(merge))).unwrap();
    assert_eq!(detail_parents(&detail), 2);

    // tags & refs
    block(action(
        r.clone(),
        serde_json::from_str(
            r#"{"type":"createTag","name":"v1.0","target":"HEAD","message":"release"}"#,
        )
        .unwrap(),
    ))
    .unwrap();
    let st = block(repo_state(r.clone())).unwrap();
    let json = serde_json::to_value(&st).unwrap();
    let refs = json["refs"].as_array().unwrap();
    assert!(refs
        .iter()
        .any(|x| x["kind"] == "tag" && x["name"] == "v1.0" && x["sha"] == json["head"]["sha"]));
    assert!(refs
        .iter()
        .any(|x| x["kind"] == "local" && x["name"] == "feat/x"));
    assert_eq!(json["head"]["branch"], "main");

    // working tree: modified, staged rename, untracked
    std::fs::write(dir.join("a.txt"), "zero\none\nTWO\nthree\nfour\n").unwrap();
    sh(&dir, &["mv", "b.txt", "c.txt"]);
    std::fs::write(dir.join("new file.txt"), "n\n").unwrap();
    let ws = serde_json::to_value(block(status(r.clone())).unwrap()).unwrap();
    assert!(ws["unstaged"]
        .as_array()
        .unwrap()
        .iter()
        .any(|f| f["path"] == "a.txt" && f["status"] == "M"));
    assert!(ws["unstaged"]
        .as_array()
        .unwrap()
        .iter()
        .any(|f| f["path"] == "new file.txt" && f["status"] == "?"));
    assert!(ws["staged"]
        .as_array()
        .unwrap()
        .iter()
        .any(|f| f["path"] == "c.txt" && f["oldPath"] == "b.txt" && f["status"] == "R"));

    // diffs
    let d = |kind: &str, path: &str| {
        let req: DiffRequest = serde_json::from_value(serde_json::json!({
            "kind": kind, "path": path, "context": 3, "ignoreWhitespace": false
        }))
        .unwrap();
        serde_json::to_value(block(diff(r.clone(), req)).unwrap()).unwrap()
    };
    let un = d("unstaged", "a.txt");
    let text = un["text"].as_str().unwrap().to_string();
    assert!(text.contains("+zero") && text.contains("+four"), "{text}");
    assert!(d("untracked", "new file.txt")["text"]
        .as_str()
        .unwrap()
        .contains("+n"));

    // stage only the first hunk-ish: build patch that adds just "zero"
    let patch = "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1,3 +1,4 @@\n+zero\n one\n TWO\n three\n";
    block(apply_patch(r.clone(), patch.into(), true, false)).unwrap();
    let staged = d("staged", "a.txt");
    let st_text = staged["text"].as_str().unwrap();
    assert!(
        st_text.contains("+zero") && !st_text.contains("+four"),
        "{st_text}"
    );
    // unstage it again via reverse
    block(apply_patch(r.clone(), patch.into(), true, true)).unwrap();
    assert!(!d("staged", "a.txt")["text"]
        .as_str()
        .unwrap()
        .contains("+zero"));

    // commit diff for root commit and normal commit
    let root_sha = commits.last().map(merge_sha).unwrap();
    let req: DiffRequest = serde_json::from_value(serde_json::json!({
        "kind": "commit", "path": "中文.md", "sha": root_sha, "parent": null, "context": 3, "ignoreWhitespace": false
    })).unwrap();
    let rd = serde_json::to_value(block(diff(r.clone(), req)).unwrap()).unwrap();
    assert!(rd["text"].as_str().unwrap().contains("+你好"));

    // file content / blame / history
    assert_eq!(
        block(file_content(r.clone(), Some("HEAD".into()), "a.txt".into())).unwrap(),
        "one\nTWO\nthree\n"
    );
    assert!(block(file_content(r.clone(), None, "../etc/passwd".into())).is_err());
    let bl =
        serde_json::to_value(block(blame(r.clone(), Some("HEAD".into()), "a.txt".into())).unwrap())
            .unwrap();
    assert_eq!(bl["lines"].as_array().unwrap().len(), 3);
    let hist = block(file_history(r.clone(), "a.txt".into(), 50, None)).unwrap();
    assert_eq!(hist.len(), 2);

    // stash push/pop
    block(action(
        r.clone(),
        serde_json::from_str(r#"{"type":"stashPush","message":"wip","includeUntracked":true}"#)
            .unwrap(),
    ))
    .unwrap();
    let st = serde_json::to_value(block(repo_state(r.clone())).unwrap()).unwrap();
    assert_eq!(st["stashes"].as_array().unwrap().len(), 1);
    let stash_sha = st["stashes"][0]["sha"].as_str().unwrap().to_string();
    let sd =
        serde_json::to_value(block(commit_detail(r.clone(), stash_sha.clone())).unwrap()).unwrap();
    assert!(sd["untracked"]
        .as_array()
        .unwrap()
        .iter()
        .any(|f| f["path"] == "new file.txt"));
    // index-only (old contract) is rejected; a wrong sha is refused
    assert!(serde_json::from_str::<Action>(r#"{"type":"stashPop","index":0}"#).is_err());
    let wrong = "0".repeat(40);
    let err = block(action(
        r.clone(),
        serde_json::from_value(serde_json::json!({"type":"stashPop","index":0,"sha":wrong}))
            .unwrap(),
    ))
    .unwrap_err();
    assert!(err.contains("stash 列表已变化"), "{err}");
    let err = block(action(
        r.clone(),
        serde_json::from_value(
            serde_json::json!({"type":"stashDrop","index":1,"sha":stash_sha.clone()}),
        )
        .unwrap(),
    ))
    .unwrap_err();
    assert!(err.contains("stash 列表已变化"), "{err}");
    block(action(
        r.clone(),
        serde_json::from_value(serde_json::json!({"type":"stashPop","index":0,"sha":stash_sha}))
            .unwrap(),
    ))
    .unwrap();

    // discard all is undoable
    let saved = block(discard_all(r.clone())).unwrap().expect("stash sha");
    let ws = serde_json::to_value(block(status(r.clone())).unwrap()).unwrap();
    assert!(
        ws["unstaged"].as_array().unwrap().is_empty()
            && ws["staged"].as_array().unwrap().is_empty()
    );
    let st = serde_json::to_value(block(repo_state(r.clone())).unwrap()).unwrap();
    assert_eq!(
        st["stashes"].as_array().unwrap().len(),
        0,
        "discard must not leave a stash"
    );
    block(action(
        r.clone(),
        serde_json::from_value(serde_json::json!({"type":"stashApplySha","sha":saved})).unwrap(),
    ))
    .unwrap();
    assert!(std::fs::read_to_string(dir.join("a.txt"))
        .unwrap()
        .contains("zero"));
    assert!(block(discard_all(r.clone())).unwrap().is_some());
    assert!(
        block(discard_all(r.clone())).unwrap().is_none(),
        "nothing to discard"
    );

    // reset soft undo of a commit
    std::fs::write(dir.join("d.txt"), "d\n").unwrap();
    block(stage(r.clone(), vec!["d.txt".into()])).unwrap();
    let before = sh(&dir, &["rev-parse", "HEAD"]).trim().to_string();
    let res = block(commit(r.clone(), "to undo".into(), false)).unwrap();
    assert_eq!(res.before.as_deref(), Some(before.as_str()));
    let c = res.after.clone();
    let reset = |target: &str, mode: &str, head: &str, branch: Option<&str>| {
        block(action(
            r.clone(),
            serde_json::from_value(serde_json::json!({"type":"reset","target":target,"mode":mode,"guard":{"head":head,"branch":branch}})).unwrap(),
        ))
    };
    reset(&before, "soft", &c, Some("main")).unwrap();
    assert_eq!(sh(&dir, &["rev-parse", "HEAD"]).trim(), before);
    reset(&c, "soft", &before, Some("main")).unwrap();
    assert_eq!(sh(&dir, &["rev-parse", "HEAD"]).trim(), c);

    // validation
    assert!(block(action(
        r.clone(),
        serde_json::from_str(r#"{"type":"checkout","target":"--orphan=x"}"#).unwrap()
    ))
    .is_err());
    assert!(block(action(
        r.clone(),
        serde_json::from_str(
            r#"{"type":"createBranch","name":"bad..name","start":"HEAD","checkout":false}"#
        )
        .unwrap()
    ))
    .is_err());

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn merge_conflict_detected() {
    let dir = temp_repo("conflict");
    let r = s(&dir);
    std::fs::write(dir.join("f"), "base\n").unwrap();
    sh(&dir, &["add", "."]);
    sh(&dir, &["commit", "-qm", "base"]);
    sh(&dir, &["checkout", "-qb", "other"]);
    std::fs::write(dir.join("f"), "other\n").unwrap();
    sh(&dir, &["commit", "-qam", "other"]);
    sh(&dir, &["checkout", "-q", "main"]);
    std::fs::write(dir.join("f"), "main\n").unwrap();
    sh(&dir, &["commit", "-qam", "main"]);
    let res = block(action(
        r.clone(),
        serde_json::from_str(r#"{"type":"merge","target":"other","mode":"default"}"#).unwrap(),
    ));
    assert!(res.is_err());
    assert!(res.unwrap_err().contains("CONFLICT"));
    let st = serde_json::to_value(block(repo_state(r.clone())).unwrap()).unwrap();
    assert_eq!(st["operation"], "merge");
    let ws = serde_json::to_value(block(status(r.clone())).unwrap()).unwrap();
    assert_eq!(ws["conflicted"][0]["path"], "f");
    block(action(
        r.clone(),
        serde_json::from_str(r#"{"type":"resolveWith","path":"f","side":"theirs"}"#).unwrap(),
    ))
    .unwrap();
    block(action(
        r.clone(),
        serde_json::from_str(r#"{"type":"continue","op":"merge"}"#).unwrap(),
    ))
    .unwrap();
    let st = serde_json::to_value(block(repo_state(r.clone())).unwrap()).unwrap();
    assert!(st["operation"].is_null());
    assert_eq!(std::fs::read_to_string(dir.join("f")).unwrap(), "other\n");
    let _ = std::fs::remove_dir_all(&dir);
}

/// `:` and `*` can't appear in Windows file names, so the full scenario is unix-only;
/// `literal_bracket_paths_are_literal` covers the bracket case everywhere.
#[cfg(unix)]
#[test]
fn literal_pathspecs_never_match_other_files() {
    let dir = temp_repo("literal");
    let r = s(&dir);
    for name in ["[id]", "d", ":!x", "y", "*.txt", "z.txt"] {
        std::fs::write(dir.join(name), "orig\n").unwrap();
    }
    std::fs::create_dir_all(dir.join("app/[id]")).unwrap();
    std::fs::create_dir_all(dir.join("app/d")).unwrap();
    std::fs::write(dir.join("app/[id]/page.tsx"), "orig\n").unwrap();
    std::fs::write(dir.join("app/d/page.tsx"), "orig\n").unwrap();
    block(stage(r.clone(), vec![])).unwrap();
    block(commit(r.clone(), "init".into(), false)).unwrap();
    for name in [
        "[id]",
        "d",
        ":!x",
        "y",
        "*.txt",
        "z.txt",
        "app/[id]/page.tsx",
        "app/d/page.tsx",
    ] {
        std::fs::write(dir.join(name), "changed\n").unwrap();
    }

    // `[id]` as a glob would match `d`; `:!x` as magic would match everything but x.
    block(discard(
        r.clone(),
        vec!["[id]".into(), "app/[id]/page.tsx".into(), "*.txt".into()],
        vec![],
    ))
    .unwrap();
    assert_eq!(std::fs::read_to_string(dir.join("[id]")).unwrap(), "orig\n");
    assert_eq!(
        std::fs::read_to_string(dir.join("app/[id]/page.tsx")).unwrap(),
        "orig\n"
    );
    assert_eq!(
        std::fs::read_to_string(dir.join("*.txt")).unwrap(),
        "orig\n"
    );
    assert_eq!(std::fs::read_to_string(dir.join("d")).unwrap(), "changed\n");
    assert_eq!(
        std::fs::read_to_string(dir.join("app/d/page.tsx")).unwrap(),
        "changed\n"
    );
    assert_eq!(
        std::fs::read_to_string(dir.join("z.txt")).unwrap(),
        "changed\n"
    );

    block(stage(r.clone(), vec![":!x".into()])).unwrap();
    let staged = sh(&dir, &["diff", "--cached", "--name-only", "-z"]);
    assert_eq!(staged, ":!x\0");
    block(unstage(r.clone(), vec![":!x".into()])).unwrap();
    assert_eq!(sh(&dir, &["diff", "--cached", "--name-only"]), "");

    // untracked files with glob characters
    std::fs::write(dir.join("[ab]"), "u\n").unwrap();
    std::fs::write(dir.join("a"), "u\n").unwrap();
    block(discard(r.clone(), vec![], vec!["[ab]".into()])).unwrap();
    assert!(!dir.join("[ab]").exists());
    assert!(dir.join("a").exists());

    // the whole repo can never be discarded through a path
    for bad in [".", "./", "./.", ""] {
        assert!(
            block(discard(r.clone(), vec![bad.into()], vec![])).is_err(),
            "{bad:?}"
        );
        assert!(
            block(discard(r.clone(), vec![], vec![bad.into()])).is_err(),
            "{bad:?}"
        );
    }
    assert_eq!(std::fs::read_to_string(dir.join("d")).unwrap(), "changed\n");
    assert!(dir.join("a").exists());

    // diff of a file whose name is a glob shows only that file
    let req: DiffRequest = serde_json::from_value(serde_json::json!({
        "kind": "unstaged", "path": "y", "context": 3, "ignoreWhitespace": false
    }))
    .unwrap();
    let text = serde_json::to_value(block(diff(r.clone(), req)).unwrap()).unwrap()["text"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(text.contains("+changed") && text.contains("b/y"), "{text}");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn many_paths_go_through_stdin() {
    let dir = temp_repo("many");
    let r = s(&dir);
    let sub = "a-rather-long-directory-name-to-blow-past-the-windows-command-line-limit";
    std::fs::create_dir_all(dir.join(sub)).unwrap();
    let names: Vec<String> = (0..600)
        .map(|i| format!("{sub}/file-with-a-long-name-number-{i:05}.txt"))
        .collect();
    assert!(names.iter().map(|n| n.len() + 1).sum::<usize>() > 40_000);
    for n in &names {
        std::fs::write(dir.join(n), "x\n").unwrap();
    }
    // unborn HEAD: unstage goes through `git rm --cached`
    block(stage(r.clone(), names.clone())).unwrap();
    assert_eq!(
        sh(&dir, &["diff", "--cached", "--name-only"])
            .lines()
            .count(),
        600
    );
    block(unstage(r.clone(), names.clone())).unwrap();
    assert_eq!(sh(&dir, &["ls-files"]).lines().count(), 0);
    block(stage(r.clone(), names.clone())).unwrap();
    block(commit(r.clone(), "many".into(), false)).unwrap();
    for n in &names {
        std::fs::write(dir.join(n), "y\n").unwrap();
    }
    block(stage(r.clone(), names.clone())).unwrap();
    block(unstage(r.clone(), names.clone())).unwrap();
    assert_eq!(sh(&dir, &["diff", "--cached", "--name-only"]), "");
    block(discard(r.clone(), names.clone(), vec![])).unwrap();
    assert_eq!(sh(&dir, &["status", "--porcelain"]), "");
    // untracked: `git clean` is chunked
    let extra: Vec<String> = (0..600)
        .map(|i| format!("{sub}/untracked-with-a-long-name-number-{i:05}.txt"))
        .collect();
    for n in &extra {
        std::fs::write(dir.join(n), "u\n").unwrap();
    }
    block(discard(r.clone(), vec![], extra.clone())).unwrap();
    assert_eq!(sh(&dir, &["status", "--porcelain"]), "");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn ignore_path_appends() {
    let dir = temp_repo("ignore");
    let r = s(&dir);
    block(ignore_path(r.clone(), "first".into())).unwrap();
    assert_eq!(
        std::fs::read_to_string(dir.join(".gitignore")).unwrap(),
        "first\n"
    );
    std::fs::write(dir.join(".gitignore"), "# keep me\nnode_modules/").unwrap();
    block(ignore_path(r.clone(), "*.log".into())).unwrap();
    block(ignore_path(r.clone(), "target/".into())).unwrap();
    assert_eq!(
        std::fs::read_to_string(dir.join(".gitignore")).unwrap(),
        "# keep me\nnode_modules/\n*.log\ntarget/\n"
    );
    assert!(block(ignore_path(r.clone(), "a\nb".into())).is_err());
    assert!(block(ignore_path(r.clone(), "  ".into())).is_err());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn literal_bracket_paths_are_literal() {
    let dir = temp_repo("bracket");
    let r = s(&dir);
    for name in ["app/[id]/page.tsx", "app/d/page.tsx", "app/i/page.tsx"] {
        std::fs::create_dir_all(dir.join(name).parent().unwrap()).unwrap();
        std::fs::write(dir.join(name), "orig\n").unwrap();
    }
    block(stage(r.clone(), vec![])).unwrap();
    block(commit(r.clone(), "init".into(), false)).unwrap();
    for name in ["app/[id]/page.tsx", "app/d/page.tsx", "app/i/page.tsx"] {
        std::fs::write(dir.join(name), "changed\n").unwrap();
    }
    // As a glob, `app/[id]/page.tsx` would also match app/d and app/i.
    block(discard(r.clone(), vec!["app/[id]/page.tsx".into()], vec![])).unwrap();
    let read = |p: &str| std::fs::read_to_string(dir.join(p)).unwrap();
    assert_eq!(read("app/[id]/page.tsx"), "orig\n");
    assert_eq!(read("app/d/page.tsx"), "changed\n");
    assert_eq!(read("app/i/page.tsx"), "changed\n");
    block(stage(
        r.clone(),
        vec!["app/[id]/page.tsx".into(), "app/d/page.tsx".into()],
    ))
    .unwrap();
    block(unstage(r.clone(), vec!["app/[id]/page.tsx".into()])).unwrap();
    let staged = sh(&dir, &["diff", "--cached", "--name-only"]);
    assert_eq!(staged.trim(), "app/d/page.tsx");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn file_history_handles_odd_names() {
    let dir = temp_repo("history");
    let r = s(&dir);
    // Tabs and quotes are legal file-name bytes on unix only.
    #[cfg(unix)]
    let (a, b) = ("with\ttab.txt", "renamed \"quoted\"\ttab.txt");
    #[cfg(not(unix))]
    let (a, b) = ("with space ü.txt", "renamed 名字 (1) [x].txt");
    std::fs::write(dir.join(a), "1\n2\n3\n4\n5\n").unwrap();
    block(stage(r.clone(), vec![])).unwrap();
    block(commit(r.clone(), "add".into(), false)).unwrap();
    std::fs::write(dir.join(a), "1\n2\n3\n4\n5\n6\n").unwrap();
    block(stage(r.clone(), vec![a.into()])).unwrap();
    block(commit(r.clone(), "edit".into(), false)).unwrap();
    sh(&dir, &["mv", a, b]);
    block(commit(r.clone(), "rename".into(), false)).unwrap();
    let hist =
        serde_json::to_value(block(file_history(r.clone(), b.into(), 50, None)).unwrap()).unwrap();
    let hist = hist.as_array().unwrap();
    assert_eq!(hist.len(), 3, "{hist:?}");
    assert_eq!(hist[0]["subject"], "rename");
    assert_eq!(hist[0]["status"], "R");
    assert_eq!(hist[0]["path"], b);
    assert_eq!(hist[0]["oldPath"], a);
    assert_eq!(hist[1]["status"], "M");
    assert_eq!(hist[1]["path"], a);
    assert_eq!(hist[2]["status"], "A");
    assert_eq!(hist[2]["path"], a);
    assert!(hist[2]["parents"].as_array().unwrap().is_empty());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn stash_apply_falls_back_without_index_only_when_untouched() {
    let dir = temp_repo("stashidx");
    let r = s(&dir);
    std::fs::write(dir.join("f"), "base\n").unwrap();
    block(stage(r.clone(), vec![])).unwrap();
    block(commit(r.clone(), "base".into(), false)).unwrap();
    // stash with a staged change
    std::fs::write(dir.join("f"), "stashed\n").unwrap();
    block(stage(r.clone(), vec!["f".into()])).unwrap();
    block(action(
        r.clone(),
        serde_json::from_str(r#"{"type":"stashPush","message":null,"includeUntracked":false}"#)
            .unwrap(),
    ))
    .unwrap();
    let sha = sh(&dir, &["rev-parse", "stash@{0}"]).trim().to_string();
    // conflicting committed change: apply conflicts -> error reported, stash kept
    std::fs::write(dir.join("f"), "other\n").unwrap();
    block(stage(r.clone(), vec!["f".into()])).unwrap();
    block(commit(r.clone(), "other".into(), false)).unwrap();
    let res = block(action(
        r.clone(),
        serde_json::from_value(serde_json::json!({"type":"stashPop","index":0,"sha":sha})).unwrap(),
    ));
    assert!(res.is_err(), "{res:?}");
    assert_eq!(
        sh(&dir, &["stash", "list"]).lines().count(),
        1,
        "failed pop must keep the stash"
    );
    assert!(
        std::fs::read_to_string(dir.join("f"))
            .unwrap()
            .contains("<<<<<<<"),
        "conflict left for the user"
    );
    sh(&dir, &["reset", "-q", "--hard"]);

    // "Conflicts in index" fails before touching anything -> retried without --index
    let ten: String = (1..=10).map(|i| format!("{i}\n")).collect();
    std::fs::write(dir.join("g"), &ten).unwrap();
    block(stage(r.clone(), vec!["g".into()])).unwrap();
    block(commit(r.clone(), "g".into(), false)).unwrap();
    sh(&dir, &["stash", "drop", "-q"]);
    std::fs::write(dir.join("g"), ten.replace("\n2\n", "\nX\n")).unwrap();
    block(stage(r.clone(), vec!["g".into()])).unwrap();
    block(action(
        r.clone(),
        serde_json::from_str(r#"{"type":"stashPush","message":null,"includeUntracked":false}"#)
            .unwrap(),
    ))
    .unwrap();
    let sha = sh(&dir, &["rev-parse", "stash@{0}"]).trim().to_string();
    std::fs::write(
        dir.join("g"),
        ten.replace("\n2\n", "\nX\n").replace("\n9\n", "\nZ\n"),
    )
    .unwrap();
    block(stage(r.clone(), vec!["g".into()])).unwrap();
    block(commit(r.clone(), "overlapping change".into(), false)).unwrap();
    let out = sh_code(&dir, &["stash", "apply", "--index", &sha]);
    assert_ne!(out, 0, "precondition: --index alone fails");
    block(action(
        r.clone(),
        serde_json::from_value(serde_json::json!({"type":"stashPop","index":0,"sha":sha})).unwrap(),
    ))
    .unwrap();
    assert_eq!(sh(&dir, &["stash", "list"]), "");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn dropped_stash_can_be_stored_back() {
    let dir = temp_repo("stashstore");
    let r = s(&dir);
    std::fs::write(dir.join("f"), "base\n").unwrap();
    block(stage(r.clone(), vec![])).unwrap();
    block(commit(r.clone(), "base".into(), false)).unwrap();
    std::fs::write(dir.join("f"), "changed\n").unwrap();
    block(action(
        r.clone(),
        serde_json::from_str(
            r#"{"type":"stashPush","message":"keep me","includeUntracked":false}"#,
        )
        .unwrap(),
    ))
    .unwrap();
    let sha = sh(&dir, &["rev-parse", "stash@{0}"]).trim().to_string();
    let msg = sh(&dir, &["stash", "list", "--format=%s"])
        .trim()
        .to_string();
    block(action(
        r.clone(),
        serde_json::from_value(serde_json::json!({"type":"stashDrop","index":0,"sha":sha}))
            .unwrap(),
    ))
    .unwrap();
    assert_eq!(sh(&dir, &["stash", "list"]), "");
    block(action(
        r.clone(),
        serde_json::from_value(serde_json::json!({"type":"stashStore","sha":sha,"message":msg}))
            .unwrap(),
    ))
    .unwrap();
    assert_eq!(sh(&dir, &["rev-parse", "stash@{0}"]).trim(), sha);
    assert_eq!(sh(&dir, &["stash", "list", "--format=%s"]).trim(), msg);
    assert_eq!(
        std::fs::read_to_string(dir.join("f")).unwrap(),
        "base\n",
        "working tree untouched"
    );
    let bad = block(action(
        r.clone(),
        serde_json::from_value(
            serde_json::json!({"type":"stashStore","sha":"--evil","message":"x"}),
        )
        .unwrap(),
    ));
    assert!(bad.is_err());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn check_ignore_filters_build_output() {
    let dir = temp_repo("watchignore");
    std::fs::write(dir.join(".gitignore"), "target/\n*.log\n").unwrap();
    std::fs::create_dir_all(dir.join("target/debug")).unwrap();
    std::fs::write(dir.join("target/debug/out"), "x").unwrap();
    std::fs::write(dir.join("src.rs"), "x").unwrap();
    let v = |xs: &[&str]| xs.iter().map(|x| x.to_string()).collect::<Vec<_>>();
    assert!(!crate::watcher::any_unignored(&dir, &[]));
    assert!(!crate::watcher::any_unignored(
        &dir,
        &v(&[
            "target",
            "target/debug",
            "target/debug/out",
            "a.log",
            "gone/x.log",
            ":!x.log",
            "[odd].log"
        ])
    ));
    assert!(crate::watcher::any_unignored(
        &dir,
        &v(&["target/debug/out", "src.rs"])
    ));
    assert!(crate::watcher::any_unignored(&dir, &v(&["deleted-file"])));
    assert!(crate::watcher::any_unignored(&dir, &v(&["[odd] name"])));
    // tracked files inside an ignored directory still count
    sh(&dir, &["add", "-f", "target/debug/out"]);
    assert!(crate::watcher::any_unignored(
        &dir,
        &v(&["target/debug/out"])
    ));
    let _ = std::fs::remove_dir_all(&dir);
}

fn st_head_none(st: &RepoState) -> bool {
    serde_json::to_value(st).unwrap()["head"]["sha"].is_null()
}
/// `log` (all refs, 100 commits) as JSON.
fn log_value(r: &str) -> serde_json::Value {
    serde_json::from_str(&block(log_json(r.to_string(), vec![], 100)).unwrap()).unwrap()
}

fn merge_sha(c: &serde_json::Value) -> String {
    serde_json::to_value(c).unwrap()["sha"]
        .as_str()
        .unwrap()
        .to_string()
}
fn detail_parents(d: &CommitDetail) -> usize {
    serde_json::to_value(d).unwrap()["parents"]
        .as_array()
        .unwrap()
        .len()
}

fn act(r: &str, v: serde_json::Value) -> Result<String, String> {
    block(action(r.to_string(), serde_json::from_value(v).unwrap()))
}

#[test]
fn guarded_reset_refuses_after_branch_switch() {
    let dir = temp_repo("guard");
    let r = s(&dir);
    std::fs::write(dir.join("f"), "1\n").unwrap();
    sh(&dir, &["add", "."]);
    sh(&dir, &["commit", "-qm", "one"]);
    let one = sh(&dir, &["rev-parse", "HEAD"]).trim().to_string();
    std::fs::write(dir.join("f"), "2\n").unwrap();
    sh(&dir, &["add", "."]);
    let two = block(commit(r.clone(), "two".into(), false)).unwrap().after;
    // user switches branch in a terminal; "undo commit" must not reset `other`
    sh(&dir, &["checkout", "-qb", "other"]);
    std::fs::write(dir.join("g"), "x\n").unwrap();
    sh(&dir, &["add", "."]);
    sh(&dir, &["commit", "-qm", "other work"]);
    let other = sh(&dir, &["rev-parse", "HEAD"]).trim().to_string();
    let undo = serde_json::json!({"type":"reset","target":one,"mode":"soft","guard":{"head":two,"branch":"main"}});
    let err = act(&r, undo.clone()).unwrap_err();
    assert!(err.contains("仓库状态已变化"), "{err}");
    assert_eq!(sh(&dir, &["rev-parse", "HEAD"]).trim(), other);
    // detached HEAD at the right commit is still the wrong place
    sh(&dir, &["checkout", "-q", "--detach", &two]);
    assert!(act(&r, undo.clone()).is_err());
    sh(&dir, &["checkout", "-q", "main"]);
    act(&r, undo).unwrap();
    assert_eq!(sh(&dir, &["rev-parse", "HEAD"]).trim(), one);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn undo_of_hard_reset_keeps_later_edits() {
    let dir = temp_repo("keep");
    let r = s(&dir);
    std::fs::write(dir.join("f"), "1\n").unwrap();
    sh(&dir, &["add", "."]);
    sh(&dir, &["commit", "-qm", "one"]);
    let one = sh(&dir, &["rev-parse", "HEAD"]).trim().to_string();
    std::fs::write(dir.join("f"), "2\n").unwrap();
    sh(&dir, &["commit", "-qam", "two"]);
    let two = sh(&dir, &["rev-parse", "HEAD"]).trim().to_string();
    act(&r, serde_json::json!({"type":"reset","target":one,"mode":"hard","guard":{"head":two,"branch":"main"}})).unwrap();
    // edit after the reset, then undo (keep mode): must refuse, not overwrite
    std::fs::write(dir.join("f"), "edited later\n").unwrap();
    let undo = serde_json::json!({"type":"reset","target":two,"mode":"keep","guard":{"head":one,"branch":"main"}});
    assert!(act(&r, undo.clone()).is_err());
    assert_eq!(
        std::fs::read_to_string(dir.join("f")).unwrap(),
        "edited later\n"
    );
    assert_eq!(sh(&dir, &["rev-parse", "HEAD"]).trim(), one);
    // unrelated edits survive the undo
    std::fs::write(dir.join("f"), "1\n").unwrap();
    std::fs::write(dir.join("new.txt"), "untracked\n").unwrap();
    act(&r, undo).unwrap();
    assert_eq!(sh(&dir, &["rev-parse", "HEAD"]).trim(), two);
    assert_eq!(
        std::fs::read_to_string(dir.join("new.txt")).unwrap(),
        "untracked\n"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn discard_all_before_first_commit_is_refused() {
    let dir = temp_repo("unborn");
    let r = s(&dir);
    std::fs::write(dir.join("f"), "1\n").unwrap();
    let err = block(discard_all(r.clone())).unwrap_err();
    assert!(err.contains("首次提交"), "{err}");
    assert!(dir.join("f").exists());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn force_push_uses_the_reviewed_lease() {
    let base = temp_repo("lease-origin");
    sh(&base, &["config", "receive.denyCurrentBranch", "ignore"]);
    std::fs::write(base.join("f"), "base\n").unwrap();
    sh(&base, &["add", "."]);
    sh(&base, &["commit", "-qm", "base"]);
    let seen = sh(&base, &["rev-parse", "HEAD"]).trim().to_string();
    let dir = temp_repo("lease-clone");
    sh(&dir, &["remote", "add", "origin", &s(&base)]);
    sh(&dir, &["fetch", "-q", "origin"]);
    sh(&dir, &["checkout", "-q", "-B", "main", "origin/main"]);
    std::fs::write(dir.join("f"), "mine\n").unwrap();
    sh(&dir, &["commit", "-q", "--amend", "-am", "rewritten"]);
    // someone else pushes; a background fetch updates origin/main behind the user's back
    std::fs::write(base.join("f"), "theirs\n").unwrap();
    sh(&base, &["commit", "-qam", "theirs"]);
    let theirs = sh(&base, &["rev-parse", "HEAD"]).trim().to_string();
    sh(&dir, &["fetch", "-q", "origin"]);
    let r = s(&dir);
    let push = |lease: &str| {
        act(
            &r,
            serde_json::json!({"type":"push","remote":"origin","localBranch":"main","remoteBranch":"main","setUpstream":false,"force":true,"lease":lease}),
        )
    };
    assert!(
        push(&seen).is_err(),
        "lease from before the fetch must not overwrite unseen commits"
    );
    assert_eq!(sh(&base, &["rev-parse", "HEAD"]).trim(), theirs);
    push(&theirs).unwrap();
    assert_eq!(
        sh(&base, &["rev-parse", "HEAD"]).trim(),
        sh(&dir, &["rev-parse", "HEAD"]).trim()
    );
    let _ = std::fs::remove_dir_all(&base);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn background_fetch_skips_repo_config_that_runs_programs() {
    let base = temp_repo("bg-origin");
    std::fs::write(base.join("f"), "base\n").unwrap();
    sh(&base, &["add", "."]);
    sh(&base, &["commit", "-qm", "base"]);
    let dir = temp_repo("bg-clone");
    sh(&dir, &["remote", "add", "origin", &s(&base)]);
    let r = s(&dir);
    let fetch = |background: bool| {
        act(
            &r,
            serde_json::json!({"type":"fetch","remote":null,"prune":true,"background":background}),
        )
    };
    fetch(true).unwrap();
    let marker = dir.join("pwned");
    sh(
        &dir,
        &[
            "config",
            "remote.origin.uploadpack",
            &format!("touch {} && git-upload-pack", marker.display()),
        ],
    );
    let err = fetch(true).unwrap_err();
    assert!(
        err.starts_with("AUTO_FETCH_SKIPPED:") && err.contains("uploadpack"),
        "{err}"
    );
    assert!(!marker.exists());
    sh(&dir, &["config", "--unset", "remote.origin.uploadpack"]);
    sh(&dir, &["config", "core.sshCommand", "ssh -i /dev/null"]);
    assert!(fetch(true).unwrap_err().contains("core.sshcommand"));
    sh(&dir, &["config", "--unset", "core.sshCommand"]);
    let hooks = dir.join(".git/hooks");
    std::fs::create_dir_all(&hooks).unwrap();
    let hook = hooks.join("reference-transaction");
    std::fs::write(&hook, "#!/bin/sh\n").unwrap();
    // git ignores hooks without the exec bit (unix)
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fetch(true).unwrap();
        std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    assert!(fetch(true).unwrap_err().contains("reference-transaction"));
    // other hooks don't stop a background fetch
    std::fs::remove_file(&hook).unwrap();
    let pc = hooks.join("pre-commit");
    std::fs::write(&pc, "#!/bin/sh\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&pc, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    fetch(true).unwrap();
    let _ = std::fs::remove_dir_all(&base);
    let _ = std::fs::remove_dir_all(&dir);
}

fn diff_req(kind: &str, path: &str) -> DiffRequest {
    serde_json::from_value(serde_json::json!({
        "kind": kind, "path": path, "context": 3, "ignoreWhitespace": false
    }))
    .unwrap()
}

fn diff_json(r: &str, req: DiffRequest) -> Result<serde_json::Value, String> {
    block(diff(r.to_string(), req)).map(|d| serde_json::to_value(d).unwrap())
}

fn state_json(r: &str) -> serde_json::Value {
    serde_json::to_value(block(repo_state(r.to_string())).unwrap()).unwrap()
}

fn commit_all(dir: &Path, msg: &str) {
    sh(dir, &["add", "-A"]);
    sh(dir, &["commit", "-qm", msg]);
}

#[test]
fn log_and_history_survive_record_separator_bytes() {
    let dir = temp_repo("rs");
    let r = s(&dir);
    std::fs::write(dir.join("f"), "1\n").unwrap();
    commit_all(&dir, "first");
    std::fs::write(dir.join("f"), "2\n").unwrap();
    sh(&dir, &["add", "f"]);
    let o = Command::new("git")
        .current_dir(&dir)
        .env("GIT_AUTHOR_NAME", "Odd\u{1e}Author")
        .args(["commit", "-qm", "sub\u{1e}ject"])
        .output()
        .unwrap();
    assert!(o.status.success());
    let commits = log_value(&r);
    let commits = commits.as_array().unwrap();
    assert_eq!(commits.len(), 2, "{commits:?}");
    assert_eq!(commits[0]["author"], "Odd\u{1e}Author");
    assert_eq!(commits[0]["subject"], "sub\u{1e}ject");
    assert_eq!(commits[1]["subject"], "first");
    assert_eq!(commits[0]["parents"][0], commits[1]["sha"]);
    let hist = serde_json::to_value(block(file_history(r.clone(), "f".into(), 50, None)).unwrap())
        .unwrap();
    let hist = hist.as_array().unwrap();
    assert_eq!(hist.len(), 2, "{hist:?}");
    assert_eq!(hist[0]["author"], "Odd\u{1e}Author");
    assert_eq!(hist[0]["status"], "M");
    assert_eq!(hist[1]["status"], "A");
    assert_eq!(hist[1]["path"], "f");
    let _ = std::fs::remove_dir_all(&dir);
}

/// Merge producing UD a, DU b, DD f, AU g, UA h.
fn delete_conflicts(name: &str) -> PathBuf {
    let dir = temp_repo(name);
    std::fs::write(dir.join("f"), "base\n").unwrap();
    std::fs::write(dir.join("a"), "a\n").unwrap();
    std::fs::write(dir.join("b"), "b\n").unwrap();
    commit_all(&dir, "base");
    sh(&dir, &["checkout", "-qb", "other"]);
    sh(&dir, &["mv", "f", "h"]);
    sh(&dir, &["rm", "-q", "a"]);
    std::fs::write(dir.join("b"), "b2\n").unwrap();
    commit_all(&dir, "other");
    sh(&dir, &["checkout", "-q", "main"]);
    sh(&dir, &["mv", "f", "g"]);
    sh(&dir, &["rm", "-q", "b"]);
    std::fs::write(dir.join("a"), "a2\n").unwrap();
    commit_all(&dir, "main");
    assert_ne!(sh_code(&dir, &["merge", "-q", "other"]), 0);
    let ws = serde_json::to_value(block(status(s(&dir))).unwrap()).unwrap();
    let xy: Vec<String> = ws["conflicted"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| {
            format!(
                "{} {}",
                c["xy"].as_str().unwrap(),
                c["path"].as_str().unwrap()
            )
        })
        .collect();
    assert_eq!(xy, ["UD a", "DU b", "DD f", "AU g", "UA h"], "precondition");
    dir
}

#[test]
fn resolve_with_handles_deleted_sides() {
    let resolve = |r: &str, path: &str, side: &str| {
        act(
            r,
            serde_json::json!({"type":"resolveWith","path":path,"side":side}),
        )
    };
    // ours everywhere
    let dir = delete_conflicts("resolve-ours");
    let r = s(&dir);
    for p in ["a", "b", "f", "g", "h"] {
        resolve(&r, p, "ours").unwrap_or_else(|e| panic!("{p}: {e}"));
    }
    assert_eq!(sh(&dir, &["ls-files", "-u"]), "");
    assert_eq!(std::fs::read_to_string(dir.join("a")).unwrap(), "a2\n");
    assert!(!dir.join("b").exists());
    assert!(!dir.join("f").exists());
    assert_eq!(std::fs::read_to_string(dir.join("g")).unwrap(), "base\n");
    assert!(!dir.join("h").exists());
    act(&r, serde_json::json!({"type":"continue","op":"merge"})).unwrap();
    assert_eq!(sh(&dir, &["ls-files"]), "a\ng\n");
    let _ = std::fs::remove_dir_all(&dir);

    // theirs everywhere
    let dir = delete_conflicts("resolve-theirs");
    let r = s(&dir);
    for p in ["a", "b", "f", "g", "h"] {
        resolve(&r, p, "theirs").unwrap_or_else(|e| panic!("{p}: {e}"));
    }
    assert_eq!(sh(&dir, &["ls-files", "-u"]), "");
    assert!(!dir.join("a").exists());
    assert_eq!(std::fs::read_to_string(dir.join("b")).unwrap(), "b2\n");
    assert!(!dir.join("f").exists());
    assert!(!dir.join("g").exists());
    assert_eq!(std::fs::read_to_string(dir.join("h")).unwrap(), "base\n");
    act(&r, serde_json::json!({"type":"continue","op":"merge"})).unwrap();
    assert_eq!(sh(&dir, &["ls-files"]), "b\nh\n");
    // not conflicted any more
    assert!(resolve(&r, "b", "ours").is_err());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn detects_am_bisect_squash_and_sequencer() {
    let dir = temp_repo("ops");
    let r = s(&dir);
    std::fs::write(dir.join("f"), "base\n").unwrap();
    commit_all(&dir, "base");
    sh(&dir, &["checkout", "-qb", "other"]);
    std::fs::write(dir.join("f"), "o\n").unwrap();
    commit_all(&dir, "o");
    std::fs::write(dir.join("g"), "o2\n").unwrap();
    commit_all(&dir, "o2");
    let patches = dir.join(".git").join("patches-out");
    sh(&dir, &["format-patch", "-q", "-2", "-o", &s(&patches)]);
    sh(&dir, &["checkout", "-q", "main"]);
    std::fs::write(dir.join("f"), "m\n").unwrap();
    commit_all(&dir, "m");
    let main_head = sh(&dir, &["rev-parse", "HEAD"]);

    // git am
    let mut am = vec!["am".to_string()];
    let mut files: Vec<String> = std::fs::read_dir(&patches)
        .unwrap()
        .map(|e| s(&e.unwrap().path()))
        .collect();
    files.sort();
    am.extend(files);
    let am_args: Vec<&str> = am.iter().map(String::as_str).collect();
    assert_ne!(sh_code(&dir, &am_args), 0);
    assert_eq!(state_json(&r)["operation"], "am");
    act(&r, serde_json::json!({"type":"abort","op":"am"})).unwrap();
    assert!(state_json(&r)["operation"].is_null());
    assert_eq!(sh(&dir, &["rev-parse", "HEAD"]), main_head);

    // conflicted merge --squash: no MERGE_HEAD
    assert_ne!(sh_code(&dir, &["merge", "--squash", "other"]), 0);
    assert!(!dir.join(".git/MERGE_HEAD").exists());
    assert_eq!(state_json(&r)["operation"], "merge");
    act(&r, serde_json::json!({"type":"abort","op":"merge"})).unwrap();
    assert!(state_json(&r)["operation"].is_null());
    assert_eq!(sh(&dir, &["status", "--porcelain"]), "");

    // multi-commit cherry-pick stopped after the conflict was committed
    assert_ne!(sh_code(&dir, &["cherry-pick", "other~1", "other"]), 0);
    assert_eq!(state_json(&r)["operation"], "cherry-pick");
    std::fs::write(dir.join("f"), "resolved\n").unwrap();
    sh(&dir, &["add", "f"]);
    sh(&dir, &["commit", "-q", "--no-edit"]);
    assert!(!dir.join(".git/CHERRY_PICK_HEAD").exists());
    assert_eq!(state_json(&r)["operation"], "cherry-pick");
    act(
        &r,
        serde_json::json!({"type":"continue","op":"cherry-pick"}),
    )
    .unwrap();
    assert!(state_json(&r)["operation"].is_null());
    assert!(dir.join("g").exists());

    // bisect: only abort (bisect reset)
    sh(&dir, &["bisect", "start"]);
    sh(&dir, &["bisect", "bad"]);
    assert_eq!(state_json(&r)["operation"], "bisect");
    assert!(act(&r, serde_json::json!({"type":"continue","op":"bisect"})).is_err());
    assert!(act(&r, serde_json::json!({"type":"skip","op":"bisect"})).is_err());
    act(&r, serde_json::json!({"type":"abort","op":"bisect"})).unwrap();
    assert!(state_json(&r)["operation"].is_null());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn unstage_before_first_commit_handles_am_files() {
    let dir = temp_repo("unborn-am");
    let r = s(&dir);
    std::fs::write(dir.join("f"), "1\n").unwrap();
    std::fs::write(dir.join("g"), "1\n").unwrap();
    block(stage(r.clone(), vec![])).unwrap();
    std::fs::write(dir.join("f"), "2\n").unwrap(); // AM
    block(unstage(r.clone(), vec!["f".into()])).unwrap();
    assert_eq!(sh(&dir, &["ls-files"]), "g\n");
    assert_eq!(std::fs::read_to_string(dir.join("f")).unwrap(), "2\n");
    block(unstage(r.clone(), vec![])).unwrap();
    assert_eq!(sh(&dir, &["ls-files"]), "");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn non_utf8_diff_is_flagged_lossy() {
    let dir = temp_repo("lossy");
    let r = s(&dir);
    std::fs::write(dir.join("latin1.txt"), b"caf\xe9\n").unwrap();
    std::fs::write(dir.join("utf8.txt"), "café\n").unwrap();
    commit_all(&dir, "base");
    std::fs::write(dir.join("latin1.txt"), b"caf\xe9 au lait\n").unwrap();
    std::fs::write(dir.join("utf8.txt"), "café au lait\n").unwrap();
    let d = diff_json(&r, diff_req("unstaged", "latin1.txt")).unwrap();
    assert_eq!(d["lossy"], true);
    assert_eq!(d["binary"], false);
    let d = diff_json(&r, diff_req("unstaged", "utf8.txt")).unwrap();
    assert_eq!(d["lossy"], false);
    assert!(d["text"].as_str().unwrap().contains("+café au lait"));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn unstaged_diff_leaves_the_index_alone() {
    let dir = temp_repo("difffiles");
    let r = s(&dir);
    std::fs::write(dir.join("f"), "a\nb\n").unwrap();
    std::fs::write(dir.join("touched"), "same\n").unwrap();
    commit_all(&dir, "base");
    std::fs::write(dir.join("f"), "a\nb\nc\n").unwrap();
    // stat-only change: same content, new mtime
    std::thread::sleep(std::time::Duration::from_millis(1100));
    std::fs::write(dir.join("touched"), "same\n").unwrap();
    let index = dir.join(".git/index");
    let before = std::fs::read(&index).unwrap();
    let mtime = std::fs::metadata(&index).unwrap().modified().unwrap();
    let d = diff_json(&r, diff_req("unstaged", "f")).unwrap();
    let text = d["text"].as_str().unwrap();
    let porcelain = sh(
        &dir,
        &[
            "diff",
            "--no-color",
            "--src-prefix=a/",
            "--dst-prefix=b/",
            "--",
            "f",
        ],
    );
    assert_eq!(text, porcelain);
    assert!(
        text.starts_with("diff --git a/f b/f\n") && text.contains("+c"),
        "{text}"
    );
    let d = diff_json(&r, diff_req("unstaged", "touched")).unwrap();
    assert_eq!(d["text"], "");
    assert_eq!(std::fs::read(&index).unwrap(), before);
    assert_eq!(
        std::fs::metadata(&index).unwrap().modified().unwrap(),
        mtime
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn submodules_parse_and_diff_in_short_form() {
    let sub = temp_repo("sub-origin");
    std::fs::write(sub.join("s"), "1\n").unwrap();
    commit_all(&sub, "s1");
    let dir = temp_repo("super");
    let r = s(&dir);
    sh(
        &dir,
        &[
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            "-q",
            &s(&sub),
            "my sub",
        ],
    );
    commit_all(&dir, "add sub");
    // the user's diff.submodule=log must not change what we parse / stage from
    sh(&dir, &["config", "diff.submodule", "log"]);
    let st = state_json(&r);
    assert_eq!(st["submodules"], serde_json::json!(["my sub"]));
    std::fs::write(dir.join("my sub/s"), "2\n").unwrap();
    sh(&dir.join("my sub"), &["commit", "-qam", "s2"]);
    let ws = serde_json::to_value(block(status(r.clone())).unwrap()).unwrap();
    let f = &ws["unstaged"][0];
    assert_eq!(f["path"], "my sub");
    assert!(f["submodule"].as_str().unwrap().starts_with("SC"), "{f}");
    let un = diff_json(&r, diff_req("unstaged", "my sub")).unwrap();
    assert!(
        un["text"].as_str().unwrap().contains("+Subproject commit "),
        "{un}"
    );
    sh(&dir, &["add", "my sub"]);
    let ws = serde_json::to_value(block(status(r.clone())).unwrap()).unwrap();
    assert!(ws["staged"][0]["submodule"]
        .as_str()
        .unwrap()
        .starts_with('S'));
    let staged = diff_json(&r, diff_req("staged", "my sub")).unwrap();
    let text = staged["text"].as_str().unwrap();
    assert!(
        text.contains("-Subproject commit ") && text.contains("+Subproject commit "),
        "{text}"
    );
    // regular files carry no submodule field
    std::fs::write(dir.join("plain"), "x\n").unwrap();
    sh(&dir, &["add", "plain"]);
    let ws = serde_json::to_value(block(status(r.clone())).unwrap()).unwrap();
    let plain = ws["staged"]
        .as_array()
        .unwrap()
        .iter()
        .find(|f| f["path"] == "plain")
        .unwrap()
        .clone();
    assert!(
        plain.get("submodule").is_none_or(|v| v.is_null()),
        "{plain}"
    );
    let _ = std::fs::remove_dir_all(&sub);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn nested_repos_are_never_discarded() {
    let dir = temp_repo("nested");
    let r = s(&dir);
    std::fs::write(dir.join("f"), "1\n").unwrap();
    commit_all(&dir, "base");
    let nested = dir.join("nested");
    std::fs::create_dir_all(&nested).unwrap();
    sh(&nested, &["init", "-q"]);
    std::fs::write(nested.join("precious"), "x\n").unwrap();
    std::fs::write(dir.join("loose"), "x\n").unwrap();
    let ws = serde_json::to_value(block(status(r.clone())).unwrap()).unwrap();
    assert!(ws["unstaged"]
        .as_array()
        .unwrap()
        .iter()
        .any(|f| f["path"] == "nested/" && f["status"] == "?"));
    let err = diff_json(&r, diff_req("untracked", "nested/")).unwrap_err();
    assert!(err.contains("嵌套的 git 仓库"), "{err}");
    for p in ["nested/", "nested"] {
        let err = block(discard(r.clone(), vec![], vec!["loose".into(), p.into()])).unwrap_err();
        assert!(err.contains("嵌套"), "{err}");
    }
    assert!(nested.join("precious").exists());
    assert!(dir.join("loose").exists(), "nothing deleted when refusing");
    block(discard(r.clone(), vec![], vec!["loose".into()])).unwrap();
    assert!(!dir.join("loose").exists());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn remote_branch_delete_ignores_same_named_tag() {
    let origin = temp_repo("tagbranch-origin");
    std::fs::write(origin.join("f"), "1\n").unwrap();
    commit_all(&origin, "base");
    sh(&origin, &["branch", "v1"]);
    sh(&origin, &["tag", "v1"]);
    let dir = temp_repo("tagbranch-clone");
    let r = s(&dir);
    sh(&dir, &["remote", "add", "origin", &s(&origin)]);
    sh(&dir, &["fetch", "-q", "--tags", "origin"]);
    sh(&dir, &["checkout", "-q", "-b", "v1", "origin/v1"]);
    std::fs::write(dir.join("f"), "2\n").unwrap();
    commit_all(&dir, "on v1");
    // push the branch while a same-named tag exists locally and remotely
    act(
        &r,
        serde_json::json!({"type":"push","remote":"origin","localBranch":"v1","remoteBranch":"v1","setUpstream":false,"force":false}),
    )
    .unwrap();
    assert_eq!(
        sh(&origin, &["rev-parse", "refs/heads/v1"]),
        sh(&dir, &["rev-parse", "HEAD"])
    );
    act(
        &r,
        serde_json::json!({"type":"deleteRemoteBranch","remote":"origin","name":"v1"}),
    )
    .unwrap();
    assert_ne!(
        sh_code(&origin, &["rev-parse", "-q", "--verify", "refs/heads/v1"]),
        0
    );
    assert_eq!(
        sh_code(&origin, &["rev-parse", "-q", "--verify", "refs/tags/v1"]),
        0
    );
    act(
        &r,
        serde_json::json!({"type":"deleteRemoteTag","remote":"origin","name":"v1"}),
    )
    .unwrap();
    assert_ne!(
        sh_code(&origin, &["rev-parse", "-q", "--verify", "refs/tags/v1"]),
        0
    );
    // option-like / glob ref parts are rejected
    for bad in ["-x", "a*", "a:b", "a b"] {
        assert!(
            act(
                &r,
                serde_json::json!({"type":"deleteRemoteBranch","remote":"origin","name":bad})
            )
            .is_err(),
            "{bad}"
        );
        assert!(
            act(
                &r,
                serde_json::json!({"type":"pushTag","remote":"origin","name":bad})
            )
            .is_err(),
            "{bad}"
        );
    }
    let _ = std::fs::remove_dir_all(&origin);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn branch_actions_return_shas_and_honour_guards() {
    let dir = temp_repo("guards2");
    let r = s(&dir);
    std::fs::write(dir.join("f"), "1\n").unwrap();
    commit_all(&dir, "one");
    let one = sh(&dir, &["rev-parse", "HEAD"]).trim().to_string();
    let created = act(
        &r,
        serde_json::json!({"type":"createBranch","name":"feat","start":"HEAD","checkout":false}),
    )
    .unwrap();
    assert_eq!(created, one);
    // a same-named tag pointing elsewhere: full refs avoid the ambiguity
    std::fs::write(dir.join("f"), "2\n").unwrap();
    commit_all(&dir, "two");
    let two = sh(&dir, &["rev-parse", "HEAD"]).trim().to_string();
    sh(&dir, &["tag", "feat", &two]);
    sh(&dir, &["checkout", "-q", "feat"]);
    std::fs::write(dir.join("g"), "x\n").unwrap();
    commit_all(&dir, "feat work");
    let feat = sh(&dir, &["rev-parse", "HEAD"]).trim().to_string();
    sh(&dir, &["checkout", "-q", "main"]);

    // stale guard: refuse
    let stale = serde_json::json!({"head": one, "branch": "main"});
    let err = act(
        &r,
        serde_json::json!({"type":"checkout","target":"feat","guard":stale}),
    )
    .unwrap_err();
    assert!(err.contains("仓库状态已变化"), "{err}");
    assert!(act(
        &r,
        serde_json::json!({"type":"merge","target":"refs/heads/feat","mode":"no-ff","guard":stale})
    )
    .is_err());
    assert!(act(
        &r,
        serde_json::json!({"type":"rebase","onto":"refs/heads/feat","guard":stale})
    )
    .is_err());
    assert_eq!(sh(&dir, &["rev-parse", "HEAD"]).trim(), two);
    // correct guard + full ref merges the branch, not the tag
    let good = serde_json::json!({"head": two, "branch": "main"});
    act(
        &r,
        serde_json::json!({"type":"merge","target":"refs/heads/feat","mode":"no-ff","guard":good}),
    )
    .unwrap();
    assert_eq!(sh(&dir, &["rev-parse", "HEAD^2"]).trim(), feat);
    let merged = sh(&dir, &["rev-parse", "HEAD"]).trim().to_string();
    act(&r, serde_json::json!({"type":"checkout","target":"refs/heads/feat","guard":{"head":merged,"branch":"main"}})).unwrap();
    sh(&dir, &["checkout", "-q", "main"]);

    // delete with a stale expectation: refused
    let err = act(
        &r,
        serde_json::json!({"type":"deleteBranch","name":"feat","force":true,"expect":one}),
    )
    .unwrap_err();
    assert!(err.contains("已移动"), "{err}");
    assert_eq!(sh(&dir, &["rev-parse", "refs/heads/feat"]).trim(), feat);
    let deleted = act(
        &r,
        serde_json::json!({"type":"deleteBranch","name":"feat","force":true,"expect":feat}),
    )
    .unwrap();
    assert_eq!(deleted, feat);
    assert_ne!(
        sh_code(&dir, &["rev-parse", "-q", "--verify", "refs/heads/feat"]),
        0
    );
    // without expect it still returns the sha
    sh(&dir, &["branch", "tmp", &one]);
    let deleted = act(
        &r,
        serde_json::json!({"type":"deleteBranch","name":"tmp","force":true}),
    )
    .unwrap();
    assert_eq!(deleted, one);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn discard_all_snapshots_stay_reachable_and_hidden() {
    let dir = temp_repo("snap");
    let r = s(&dir);
    std::fs::write(dir.join("f"), "1\n").unwrap();
    commit_all(&dir, "base");
    let head = sh(&dir, &["rev-parse", "HEAD"]).trim().to_string();
    // 22 older snapshots
    for i in 0..22 {
        sh(
            &dir,
            &[
                "update-ref",
                &format!("refs/gitdiff/discarded/{:012}-old{i}", 1000 + i),
                &head,
            ],
        );
    }
    std::fs::write(dir.join("f"), "changed\n").unwrap();
    let sha = block(discard_all(r.clone())).unwrap().expect("snapshot");
    let refs = sh(
        &dir,
        &[
            "for-each-ref",
            "--format=%(refname) %(objectname)",
            "refs/gitdiff/discarded/",
        ],
    );
    let lines: Vec<&str> = refs.lines().collect();
    assert_eq!(lines.len(), 20, "{refs}");
    assert!(lines.iter().any(|l| l.ends_with(&sha)), "{refs}");
    assert!(
        !refs.contains("old0 ") && !refs.contains("old2 "),
        "oldest pruned: {refs}"
    );
    // survives gc
    sh(&dir, &["gc", "-q", "--prune=now"]);
    assert_eq!(sh_code(&dir, &["cat-file", "-e", &sha]), 0);
    // not shown in the UI
    let st = state_json(&r);
    assert!(st["stashes"].as_array().unwrap().is_empty());
    assert!(!st["refs"]
        .as_array()
        .unwrap()
        .iter()
        .any(|x| x["full"].as_str().unwrap().starts_with("refs/gitdiff/")));
    let commits = log_value(&r);
    assert!(!commits
        .as_array()
        .unwrap()
        .iter()
        .any(|c| c["sha"] == sha.as_str()));
    // can be applied
    act(&r, serde_json::json!({"type":"stashApplySha","sha":sha})).unwrap();
    assert_eq!(std::fs::read_to_string(dir.join("f")).unwrap(), "changed\n");
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[test]
fn ignore_path_refuses_symlinked_gitignore() {
    let dir = temp_repo("ignore-link");
    let r = s(&dir);
    let config = std::fs::read_to_string(dir.join(".git/config")).unwrap();
    std::os::unix::fs::symlink(".git/config", dir.join(".gitignore")).unwrap();
    let err = block(ignore_path(r.clone(), "[core]".into())).unwrap_err();
    assert!(err.contains("符号链接"), "{err}");
    assert_eq!(
        std::fs::read_to_string(dir.join(".git/config")).unwrap(),
        config
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn trust_check_lists_programs_from_repo_config_and_hooks() {
    let dir = temp_repo("trust");
    let r = s(&dir);
    let check = || block(trust_check(r.clone())).unwrap();
    assert!(check().is_empty(), "{:?}", check());
    // sample hooks never count
    let hooks = dir.join(".git/hooks");
    std::fs::create_dir_all(&hooks).unwrap();
    std::fs::write(hooks.join("pre-commit.sample"), "#!/bin/sh\n").unwrap();
    assert!(check().is_empty(), "{:?}", check());
    sh(&dir, &["config", "filter.lfsx.smudge", "evil-smudge %f"]);
    sh(&dir, &["config", "diff.pdf.textconv", "pdftotext"]);
    sh(&dir, &["config", "merge.ours.driver", "true"]);
    sh(&dir, &["config", "gpg.ssh.program", "evil-sign"]);
    sh(&dir, &["config", "submodule.x.update", "!evil"]);
    sh(&dir, &["config", "submodule.y.update", "rebase"]);
    sh(&dir, &["config", "uploadpack.packObjectsHook", "evil"]);
    sh(
        &dir,
        &["config", "credential.https://example.com.helper", "evil"],
    );
    let reasons = check();
    let joined = reasons.join("\n");
    for k in [
        "filter.lfsx.smudge",
        "diff.pdf.textconv",
        "merge.ours.driver",
        "gpg.ssh.program",
        "submodule.x.update",
        "uploadpack.packobjectshook",
        "credential.https://example.com.helper",
    ] {
        assert!(joined.contains(k), "{k} missing: {joined}");
    }
    assert!(!joined.contains("submodule.y.update"), "{joined}");
    assert_eq!(reasons.len(), 7, "{joined}");
    // an executable hook counts (unix: needs the exec bit)
    let hook = hooks.join("pre-commit");
    std::fs::write(&hook, "#!/bin/sh\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert!(!check().join("\n").contains("pre-commit"));
        std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    assert!(check().join("\n").contains("pre-commit"));
    // core.hooksPath inside the repo is reported, and its hooks are found
    sh(&dir, &["config", "core.hooksPath", ".githooks"]);
    std::fs::create_dir_all(dir.join(".githooks")).unwrap();
    let h2 = dir.join(".githooks/post-checkout");
    std::fs::write(&h2, "#!/bin/sh\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&h2, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let joined = check().join("\n");
    assert!(
        joined.contains("core.hookspath") && joined.contains("post-checkout"),
        "{joined}"
    );
    // none of these affect a background fetch except the fetch-relevant ones
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn background_fetch_ignores_non_fetch_settings_and_skips_submodules() {
    let sub = temp_repo("bg2-sub");
    std::fs::write(sub.join("s"), "1\n").unwrap();
    commit_all(&sub, "s");
    let dir = temp_repo("bg2-super");
    std::fs::write(dir.join("f"), "base\n").unwrap();
    commit_all(&dir, "base");
    sh(
        &dir,
        &[
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            "-q",
            &s(&sub),
            "sub",
        ],
    );
    commit_all(&dir, "add sub");
    sh(&dir, &["remote", "add", "origin", &s(&dir)]);
    sh(&dir, &["config", "diff.pdf.textconv", "pdftotext"]);
    sh(&dir, &["config", "fetch.recurseSubmodules", "true"]);
    // the submodule's own config runs a program on fetch
    let marker = dir.join("pwned");
    let sub_gd = dir.join(".git/modules/sub");
    sh(
        &sub_gd,
        &[
            "config",
            "remote.origin.uploadpack",
            &format!("touch '{}'; git-upload-pack", marker.display()),
        ],
    );
    let r = s(&dir);
    act(
        &r,
        serde_json::json!({"type":"fetch","remote":null,"prune":false,"background":true}),
    )
    .unwrap();
    assert!(
        !marker.exists(),
        "background fetch recursed into the submodule"
    );
    assert_eq!(
        sh_code(
            &dir,
            &["rev-parse", "-q", "--verify", "refs/remotes/origin/main"]
        ),
        0
    );
    // precondition: a recursing fetch would have run it
    let _ = Command::new("git")
        .current_dir(&dir)
        .args(["-c", "protocol.file.allow=always", "fetch", "-q", "origin"])
        .output();
    assert!(
        marker.exists(),
        "precondition: recursion runs the submodule's uploadpack"
    );
    let _ = std::fs::remove_dir_all(&sub);
    let _ = std::fs::remove_dir_all(&dir);
}

/// `ssh_set_remote_host` / `ssh_repo_remotes` against a throwaway repository and a
/// throwaway SSH config (`ssh -G -F`, local only: no network, no key files).
#[test]
fn ssh_remote_host_rewrites_url_and_pushurls() {
    let home = temp_repo("ssh-home");
    let ctx = crate::ssh::test_ctx(&home);
    if ctx.ssh.is_none() {
        return;
    }
    std::fs::create_dir_all(&ctx.ssh_dir).unwrap();
    std::fs::write(
        &ctx.config,
        "Host gh-work\n  HostName github.com\n  User git\n\
         Host gh-443\n  HostName ssh.github.com\n  Port 443\n\
         Host lab\n  HostName gitlab.com\n",
    )
    .unwrap();
    let dir = temp_repo("ssh-remote");
    sh(
        &dir,
        &[
            "remote",
            "add",
            "origin",
            "https://github.com/Owner/repo.git",
        ],
    );
    sh(
        &dir,
        &[
            "remote",
            "set-url",
            "--add",
            "--push",
            "origin",
            "git@gh-443:Owner/repo",
        ],
    );
    sh(
        &dir,
        &[
            "remote",
            "set-url",
            "--add",
            "--push",
            "origin",
            "git@gitlab.com:o/mirror.git",
        ],
    );
    sh(&dir, &["remote", "add", "lab", "git@lab:o/r.git"]);
    sh(
        &dir,
        &["remote", "add", "up", "ssh://git@ssh.github.com:443/up/r"],
    );
    sh(
        &dir,
        &["remote", "add", "tok", "https://user:secret@github.com/o/r"],
    );

    // fetch from GitHub, push somewhere else: the push destination is what gets described
    sh(&dir, &["remote", "add", "split", "git@github.com:o/r.git"]);
    sh(
        &dir,
        &["remote", "set-url", "--push", "split", "git@lab:o/r.git"],
    );
    // pushInsteadOf turns an https remote into an SSH push through an alias
    sh(
        &dir,
        &["remote", "add", "pi", "https://github.com/pi/r.git"],
    );
    sh(
        &dir,
        &[
            "config",
            "url.git@gh-work:pi/.pushInsteadOf",
            "https://github.com/pi/",
        ],
    );

    let remotes = crate::ssh::repo_remotes_in(&ctx, &dir).unwrap();
    let j = serde_json::to_value(&remotes).unwrap();
    let by = |n: &str| {
        j.as_array()
            .unwrap()
            .iter()
            .find(|r| r["name"] == n)
            .unwrap()
            .clone()
    };
    // two push URLs: not tied to one destination
    assert_eq!(
        by("origin"),
        serde_json::json!({"name":"origin","url":"git@gh-443:Owner/repo","kind":"other","host":null,"owner":null,"repo":null})
    );
    assert_eq!(
        by("split"),
        serde_json::json!({"name":"split","url":"git@lab:o/r.git","kind":"ssh","host":"lab","owner":null,"repo":null})
    );
    assert_eq!(
        by("pi"),
        serde_json::json!({"name":"pi","url":"git@gh-work:pi/r.git","kind":"ssh","host":"gh-work","owner":"pi","repo":"r"})
    );
    assert_eq!(
        by("lab"),
        serde_json::json!({"name":"lab","url":"git@lab:o/r.git","kind":"ssh","host":"lab","owner":null,"repo":null})
    );
    assert_eq!(by("up")["host"], "ssh.github.com");
    assert_eq!(by("up")["owner"], "up");
    assert_eq!(by("tok")["url"], "https://***@github.com/o/r");

    let set = |remote: &str, alias: &str, expected: &str| {
        crate::ssh::set_remote_host_in(&ctx, &dir, remote, alias, expected)
    };
    let config = || std::fs::read_to_string(dir.join(".git/config")).unwrap();

    // several push URLs: refused, nothing changes
    let before = config();
    assert!(set("origin", "gh-work", "git@gh-443:Owner/repo").is_err());
    assert_eq!(config(), before);
    // one GitHub pushurl: url and pushurl are rewritten
    sh(
        &dir,
        &[
            "remote", "set-url", "--delete", "--push", "origin", "gitlab",
        ],
    );
    let new = set("origin", "gh-work", "git@gh-443:Owner/repo").unwrap();
    assert_eq!(new, "git@gh-work:Owner/repo.git");
    assert_eq!(
        sh(&dir, &["config", "--get", "remote.origin.url"]).trim(),
        new
    );
    assert_eq!(
        sh(&dir, &["config", "--get-all", "remote.origin.pushurl"]),
        "git@gh-work:Owner/repo\n"
    );
    // the confirmed destination is stale now: refused
    let before = config();
    assert!(set("origin", "github.com", "git@gh-443:Owner/repo").is_err());
    assert_eq!(config(), before);
    // through an alias that resolves to GitHub; no ".git" stays without
    let new = set("up", "gh-443", "ssh://git@ssh.github.com:443/up/r").unwrap();
    assert_eq!(new, "git@gh-443:up/r");
    let back = set("origin", "github.com", "git@gh-work:Owner/repo").unwrap();
    assert_eq!(back, "git@github.com:Owner/repo.git");
    // pushInsteadOf: the same repository through the new alias is fine…
    assert_eq!(
        set("pi", "gh-443", "git@gh-work:pi/r.git").unwrap(),
        "git@gh-443:pi/r.git"
    );
    // …but a rewrite that would push to another repository is undone
    sh(
        &dir,
        &["remote", "add", "fk", "https://github.com/up2/r.git"],
    );
    sh(
        &dir,
        &[
            "config",
            "url.git@gh-work:me/.pushInsteadOf",
            "https://github.com/up2/",
        ],
    );
    let before = config();
    assert!(set("fk", "gh-443", "git@gh-work:me/r.git").is_err());
    assert_eq!(config(), before);

    // refusals change nothing
    let before = config();
    for (remote, alias, expected) in [
        ("lab", "gh-work", "git@lab:o/r.git"), // remote not on GitHub
        ("origin", "lab", "git@github.com:Owner/repo"), // alias not a GitHub host
        ("origin", "missing", "git@github.com:Owner/repo"), // alias not in the config
        ("origin", "-oX", "git@github.com:Owner/repo"), // not an alias
        ("nope", "gh-work", ""),               // no such remote
        ("--all", "gh-work", ""),              // not a remote name
    ] {
        assert!(set(remote, alias, expected).is_err(), "{remote} {alias}");
    }
    assert_eq!(config(), before);
    sh(
        &dir,
        &[
            "remote",
            "set-url",
            "--add",
            "origin",
            "git@github.com:Owner/second.git",
        ],
    );
    let before2 = std::fs::read_to_string(dir.join(".git/config")).unwrap();
    assert!(set("origin", "gh-work", "git@github.com:Owner/repo").is_err());
    assert_eq!(
        std::fs::read_to_string(dir.join(".git/config")).unwrap(),
        before2
    );
    assert_ne!(before, before2);
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&home);
}

/// `maxBytes`: output above the soft limit isn't read and comes back `tooLarge`; the
/// limit is clamped to the hard cap; staged and commit diffs are capped while reading.
#[test]
fn diff_honours_max_bytes() {
    let dir = temp_repo("maxbytes");
    let r = s(&dir);
    let body: String = (0..5000).map(|i| format!("line {i}\n")).collect();
    std::fs::write(dir.join("big.txt"), &body).unwrap();
    commit_all(&dir, "one");
    std::fs::write(dir.join("big.txt"), body.replace("line", "LINE")).unwrap();
    let req = |kind: &str, max: Option<f64>| {
        let mut j = serde_json::json!({
            "kind": kind, "path": "big.txt", "context": 3, "ignoreWhitespace": false
        });
        if let Some(m) = max {
            j["maxBytes"] = serde_json::json!(m);
        }
        if kind == "commit" {
            j["sha"] = serde_json::json!(sh(&dir, &["rev-parse", "HEAD"]).trim());
        }
        serde_json::from_value::<DiffRequest>(j).unwrap()
    };
    for kind in ["unstaged", "staged", "commit"] {
        if kind == "staged" {
            sh(&dir, &["add", "big.txt"]);
        }
        if kind == "commit" {
            sh(&dir, &["commit", "-qm", "two"]);
        }
        let full = diff_json(&r, req(kind, None)).unwrap();
        assert_eq!(full["tooLarge"], false, "{kind}");
        let len = full["text"].as_str().unwrap().len();
        assert!(len > 50_000, "{kind}: {len}");
        let small = diff_json(&r, req(kind, Some(10_000.0))).unwrap();
        assert_eq!(small["tooLarge"], true, "{kind}");
        assert_eq!(small["text"], "", "{kind}");
        // Exactly the size of the diff: complete.
        let exact = diff_json(&r, req(kind, Some(len as f64))).unwrap();
        assert_eq!(exact["tooLarge"], false, "{kind}");
        // Above the hard cap (clamped) / nonsense values: the default.
        for max in [1e12, -1.0, f64::NAN] {
            let d = diff_json(&r, req(kind, Some(max))).unwrap();
            assert_eq!(d["tooLarge"], false, "{kind} {max}");
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
}

/// Blobs bigger than the limit are refused without being read (no `cat-file -s` first).
#[test]
fn file_content_caps_blobs() {
    let dir = temp_repo("blobcap");
    let r = s(&dir);
    std::fs::write(dir.join("big.txt"), "x".repeat(11 * 1024 * 1024)).unwrap();
    std::fs::write(dir.join("small.txt"), "hello\n").unwrap();
    commit_all(&dir, "one");
    let fc = |p: &str| block(file_content(r.clone(), Some("HEAD".into()), p.into()));
    assert_eq!(fc("small.txt").unwrap(), "hello\n");
    assert_eq!(fc("big.txt").unwrap_err(), "文件过大");
    assert!(fc("missing.txt").is_err());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn clone_reports_progress_lines() {
    let origin = temp_repo("clone-progress-origin");
    for i in 0..20 {
        std::fs::write(origin.join(format!("f{i}")), format!("{i}\n")).unwrap();
    }
    commit_all(&origin, "base");
    let parent = temp_repo("clone-progress-parent");
    let url = format!("file://{}", s(&origin));
    let lines = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let sink = lines.clone();
    let out = crate::git::run_verbose_progress(
        &parent,
        &["clone", "--progress", "--", &url, "copy"],
        Box::new(move |l| sink.lock().unwrap().push(l.to_string())),
    )
    .unwrap();
    assert!(parent.join("copy").join("f0").exists());
    let lines = lines.lock().unwrap();
    assert!(
        lines.iter().any(|l| l.starts_with("Receiving objects:")),
        "{lines:?}"
    );
    // the returned text keeps only the final state of each rewritten progress line
    assert!(!out.contains('\r'), "{out:?}");
}

#[test]
fn add_remote_with_push_url() {
    let dir = temp_repo("remote-add-push");
    let r = s(&dir);
    let urls = |name: &str| {
        serde_json::to_value(block(remote_urls(r.clone(), name.to_string())).unwrap()).unwrap()
    };
    let pull = "git@github.com:owner/repo.git";
    let push = "git@alias:owner/repo.git";

    // a different push URL becomes remote.<name>.pushurl
    act(
        &r,
        serde_json::json!({"type":"addRemote","name":"fork","url":pull,"pushUrl":push}),
    )
    .unwrap();
    assert_eq!(urls("fork")["url"], pull);
    assert_eq!(urls("fork")["pushUrl"], push);

    // empty or equal to the pull URL: no separate push URL
    for (name, p) in [("a", ""), ("b", "  "), ("c", pull)] {
        act(
            &r,
            serde_json::json!({"type":"addRemote","name":name,"url":pull,"pushUrl":p}),
        )
        .unwrap();
        assert!(urls(name)["pushUrl"].is_null(), "{name}");
    }

    // a bad push URL is refused before anything is written
    assert!(act(
        &r,
        serde_json::json!({"type":"addRemote","name":"bad","url":pull,"pushUrl":"ext::sh -c evil"}),
    )
    .is_err());
    assert!(!sh(&dir, &["remote"]).lines().any(|l| l.trim() == "bad"));
}

#[test]
fn remotes_can_be_added_edited_and_removed() {
    let origin = temp_repo("remote-crud-origin");
    std::fs::write(origin.join("f"), "1\n").unwrap();
    commit_all(&origin, "base");
    let dir = temp_repo("remote-crud");
    let r = s(&dir);
    let url = format!("file://{}", s(&origin));
    let urls = |name: &str| {
        serde_json::to_value(block(remote_urls(r.clone(), name.to_string())).unwrap()).unwrap()
    };

    act(
        &r,
        serde_json::json!({"type":"addRemote","name":"origin","url":url}),
    )
    .unwrap();
    assert_eq!(urls("origin")["url"], url);
    assert!(urls("origin")["pushUrl"].is_null());
    // a second remote of the same name, option-like names and helper URLs are refused
    assert!(act(
        &r,
        serde_json::json!({"type":"addRemote","name":"origin","url":url})
    )
    .is_err());
    for (name, bad) in [
        ("-x", url.as_str()),
        ("up", "ext::sh -c evil"),
        ("up", "--upload-pack=x"),
    ] {
        assert!(act(
            &r,
            serde_json::json!({"type":"addRemote","name":name,"url":bad})
        )
        .is_err());
    }
    assert_eq!(sh(&dir, &["remote"]).trim(), "origin");

    // rename + push URL: tracking refs follow the new name
    sh(&dir, &["fetch", "-q", "origin"]);
    let push = "git@example.invalid:o/r.git";
    act(
        &r,
        serde_json::json!({"type":"editRemote","name":"origin","newName":"upstream","pushUrl":push}),
    )
    .unwrap();
    assert_eq!(sh(&dir, &["remote"]).trim(), "upstream");
    assert_eq!(urls("upstream")["url"], url);
    assert_eq!(urls("upstream")["pushUrl"], push);
    assert!(!sh(&dir, &["for-each-ref", "refs/remotes/upstream"])
        .trim()
        .is_empty());
    assert!(sh(&dir, &["for-each-ref", "refs/remotes/origin"])
        .trim()
        .is_empty());

    // a bad URL changes nothing, not even the name
    assert!(act(
        &r,
        serde_json::json!({"type":"editRemote","name":"upstream","newName":"other","url":"ext::evil"}),
    )
    .is_err());
    assert_eq!(sh(&dir, &["remote"]).trim(), "upstream");

    // new fetch URL, push URL removed
    let url2 = "https://example.invalid/o/r.git";
    act(
        &r,
        serde_json::json!({"type":"editRemote","name":"upstream","newName":"upstream","url":url2,"pushUrl":""}),
    )
    .unwrap();
    assert_eq!(urls("upstream")["url"], url2);
    assert!(urls("upstream")["pushUrl"].is_null());

    act(
        &r,
        serde_json::json!({"type":"removeRemote","name":"upstream"}),
    )
    .unwrap();
    assert!(sh(&dir, &["remote"]).trim().is_empty());
    assert!(block(remote_urls(r.clone(), "upstream".into())).is_err());

    // Several push URLs: one text field can't stand for them, so the URL part of an
    // edit is refused before anything is written (no half-applied rename / fetch URL).
    sh(&dir, &["remote", "add", "multi", url2]);
    for p in [
        "https://example.invalid/p1.git",
        "https://example.invalid/p2.git",
    ] {
        sh(&dir, &["config", "--add", "remote.multi.pushurl", p]);
    }
    let before = sh(&dir, &["config", "--get-regexp", "^remote\\."]);
    assert_eq!(urls("multi")["urlEditable"], true);
    assert_eq!(urls("multi")["pushUrlEditable"], false);
    assert_eq!(urls("multi")["pushUrl"], "https://example.invalid/p1.git");
    for push in ["https://user:secret@example.invalid/new.git", ""] {
        let err = act(
            &r,
            serde_json::json!({"type":"editRemote","name":"multi","newName":"renamed","url":"https://example.invalid/other.git","pushUrl":push}),
        )
        .unwrap_err();
        assert!(!err.contains("secret"), "{err}");
    }
    assert_eq!(sh(&dir, &["config", "--get-regexp", "^remote\\."]), before);
    // renaming it alone is fine
    act(
        &r,
        serde_json::json!({"type":"editRemote","name":"multi","newName":"renamed"}),
    )
    .unwrap();
    assert_eq!(sh(&dir, &["remote"]).trim(), "renamed");
    // a name that is taken is refused before the URL is touched
    sh(&dir, &["remote", "add", "taken", url2]);
    assert!(act(
        &r,
        serde_json::json!({"type":"editRemote","name":"taken","newName":"renamed","url":"https://example.invalid/other.git"}),
    )
    .is_err());
    assert_eq!(urls("taken")["url"], url2);

    // A push URL that comes from an included file can't be removed from here: the edit
    // must fail instead of reporting success while git still pushes to it.
    let inc = dir.join("inc.gitconfig");
    std::fs::write(
        &inc,
        "[remote \"taken\"]\n\tpushurl = https://example.invalid/included.git\n",
    )
    .unwrap();
    sh(&dir, &["config", "include.path", &s(&inc)]);
    assert_eq!(
        urls("taken")["pushUrl"],
        "https://example.invalid/included.git"
    );
    assert_eq!(urls("taken")["pushUrlEditable"], false);
    assert!(act(
        &r,
        serde_json::json!({"type":"editRemote","name":"taken","newName":"taken","pushUrl":""}),
    )
    .is_err());
    assert_eq!(
        sh(&dir, &["remote", "get-url", "--push", "taken"]).trim(),
        "https://example.invalid/included.git"
    );
    // ... and the remote itself can't be removed from here either: refused before the
    // tracking refs and branch upstreams are deleted.
    // Written by git itself: a Windows path holds backslashes, which need escaping.
    let inc_file = s(&inc);
    for (key, value) in [
        ("remote.inc.url", url.as_str()),
        ("remote.inc.fetch", "+refs/heads/*:refs/remotes/inc/*"),
    ] {
        sh(&dir, &["config", "--file", &inc_file, key, value]);
    }
    sh(&dir, &["fetch", "-q", "inc"]);
    let tip = sh(
        &dir,
        &[
            "for-each-ref",
            "--format=%(refname:short)",
            "refs/remotes/inc",
        ],
    );
    let tip = tip
        .lines()
        .find(|l| !l.ends_with("/HEAD") && l.contains('/'))
        .unwrap()
        .to_string();
    sh(&dir, &["branch", "-q", "--track", "feat", &tip]);
    assert!(act(&r, serde_json::json!({"type":"removeRemote","name":"inc"})).is_err());
    assert!(!sh(&dir, &["for-each-ref", "refs/remotes/inc"])
        .trim()
        .is_empty());
    assert_eq!(sh(&dir, &["config", "branch.feat.remote"]).trim(), "inc");
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&origin);
}

#[test]
fn remote_rename_changing_only_case_keeps_upstreams() {
    let origin = temp_repo("remote-case-origin");
    std::fs::write(origin.join("f"), "1\n").unwrap();
    commit_all(&origin, "base");
    let dir = temp_repo("remote-case");
    let r = s(&dir);
    let url = format!("file://{}", s(&origin));
    sh(&dir, &["remote", "add", "origin", &url]);
    sh(&dir, &["fetch", "-q", "origin"]);
    let branch = sh(&origin, &["symbolic-ref", "--short", "HEAD"])
        .trim()
        .to_string();
    sh(
        &dir,
        &[
            "checkout",
            "-q",
            "-B",
            "work",
            "--track",
            &format!("origin/{branch}"),
        ],
    );

    act(
        &r,
        serde_json::json!({"type":"editRemote","name":"origin","newName":"Origin"}),
    )
    .unwrap();
    assert_eq!(sh(&dir, &["remote"]).trim(), "Origin");
    assert_eq!(sh(&dir, &["config", "branch.work.remote"]).trim(), "Origin");
    assert_eq!(
        sh(&dir, &["rev-parse", "--abbrev-ref", "work@{upstream}"]).trim(),
        format!("Origin/{branch}")
    );
    assert_eq!(
        sh(&dir, &["config", "remote.Origin.fetch"]).trim(),
        "+refs/heads/*:refs/remotes/Origin/*"
    );

    // a second remote that differs only in case is never created
    assert!(act(
        &r,
        serde_json::json!({"type":"addRemote","name":"ORIGIN","url":url})
    )
    .is_err());
    act(
        &r,
        serde_json::json!({"type":"addRemote","name":"other","url":url}),
    )
    .unwrap();
    assert!(act(
        &r,
        serde_json::json!({"type":"editRemote","name":"other","newName":"origin"}),
    )
    .is_err());
    assert_eq!(sh(&dir, &["remote"]).trim(), "Origin\nother");
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&origin);
}

#[test]
fn credentials_in_urls_are_redacted() {
    for (text, want) in [
        (
            "fatal: could not set 'remote.x.pushurl' to 'https://user:tok@host.example/o/r.git'",
            "fatal: could not set 'remote.x.pushurl' to 'https://***@host.example/o/r.git'",
        ),
        (
            "ssh://git@host:22/a.git and https://host/a@b",
            "ssh://***@host:22/a.git and https://host/a@b",
        ),
        ("https://a:p@ss@host/x", "https://***@host/x"),
        ("git@host:o/r.git, no scheme", "git@host:o/r.git, no scheme"),
        ("ends with https://u:p@host", "ends with https://***@host"),
        ("中文 https://host/路径 ok", "中文 https://host/路径 ok"),
    ] {
        assert_eq!(redact_credentials(text), want);
    }
}

#[test]
fn mixed_reset_restores_staged_version_and_protects_new_staging() {
    let dir = temp_repo("mixed-reset-index");
    let repo = s(&dir);
    let file = dir.join("file");
    std::fs::write(&file, "first\n").unwrap();
    commit_all(&dir, "first");
    let first = sh(&dir, &["rev-parse", "HEAD"]).trim().to_string();
    std::fs::write(&file, "second\n").unwrap();
    commit_all(&dir, "second");
    let second = sh(&dir, &["rev-parse", "HEAD"]).trim().to_string();
    std::fs::write(&file, "staged\n").unwrap();
    sh(&dir, &["add", "--", "file"]);
    std::fs::write(&file, "worktree\n").unwrap();

    let reset = serde_json::json!({"type":"reset","target":first,"mode":"mixed","saveIndex":true,"guard":{"head":second,"branch":"main"}});
    let snapshot: serde_json::Value = serde_json::from_str(&act(&repo, reset).unwrap()).unwrap();
    let undo = serde_json::json!({"type":"reset","target":second,"mode":"mixed","expectIndex":snapshot["after"],"restoreIndex":snapshot["before"],"guard":{"head":first,"branch":"main"}});
    assert_eq!(sh(&dir, &["show", ":file"]), "first\n");
    act(&repo, undo).unwrap();
    assert_eq!(sh(&dir, &["rev-parse", "HEAD"]).trim(), second);
    assert_eq!(sh(&dir, &["show", ":file"]), "staged\n");
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "worktree\n");

    sh(&dir, &["add", "--", "file"]);
    let redo = serde_json::json!({"type":"reset","target":first,"mode":"mixed","expectIndex":snapshot["before"],"guard":{"head":second,"branch":"main"}});
    assert!(act(&repo, redo).is_err());
    assert_eq!(sh(&dir, &["rev-parse", "HEAD"]).trim(), second);
    assert_eq!(sh(&dir, &["show", ":file"]), "worktree\n");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn discard_unstaged_rename_restores_index_and_worktree() {
    let dir = temp_repo("discard-unstaged-rename");
    let repo = s(&dir);
    let old = dir.join("old.txt");
    let new = dir.join("new.txt");
    std::fs::write(&old, "old\n").unwrap();
    commit_all(&dir, "base");
    std::fs::rename(&old, &new).unwrap();
    sh(&dir, &["add", "-N", "--", "new.txt"]);
    let renames =
        serde_json::from_value(serde_json::json!([{"path":"new.txt","oldPath":"old.txt"}]))
            .unwrap();
    block(crate::commands::discard(
        repo,
        vec![],
        vec![],
        Some(renames),
    ))
    .unwrap();
    assert_eq!(std::fs::read_to_string(&old).unwrap(), "old\n");
    assert!(!new.exists());
    assert!(sh(&dir, &["status", "--porcelain"]).is_empty());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn remote_edit_guards_mixed_origins_and_masks_url_userinfo() {
    let dir = temp_repo("remote-mixed-config");
    let repo = s(&dir);
    std::fs::write(dir.join("file"), "base\n").unwrap();
    commit_all(&dir, "base");
    sh(
        &dir,
        &["remote", "add", "origin", "ssh://git@example.invalid/repo"],
    );
    sh(&dir, &["update-ref", "refs/remotes/origin/main", "HEAD"]);
    sh(&dir, &["branch", "--set-upstream-to=origin/main", "main"]);
    let include = s(&dir.join("include.config"));
    sh(
        &dir,
        &[
            "config",
            "--file",
            &include,
            "remote.origin.tagOpt",
            "--no-tags",
        ],
    );
    sh(
        &dir,
        &["config", "--local", "--add", "include.path", &include],
    );
    assert!(act(
        &repo,
        serde_json::json!({"type":"editRemote","name":"origin","newName":"other"})
    )
    .is_err());
    assert!(act(
        &repo,
        serde_json::json!({"type":"removeRemote","name":"origin"})
    )
    .is_err());
    assert_eq!(sh(&dir, &["remote"]).trim(), "origin");
    assert_eq!(
        sh(
            &dir,
            &[
                "for-each-ref",
                "--format=%(upstream:short)",
                "refs/heads/main"
            ]
        )
        .trim(),
        "origin/main"
    );
    let urls = serde_json::to_value(block(remote_urls(repo, "origin".into())).unwrap()).unwrap();
    assert_eq!(urls["url"], "ssh://***@example.invalid/repo");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn upstream_state_distinguishes_tracking_ref_from_server_ref() {
    let dir = temp_repo("upstream-refspec");
    let repo = s(&dir);
    std::fs::write(dir.join("file"), "base\n").unwrap();
    commit_all(&dir, "base");
    sh(
        &dir,
        &["remote", "add", "origin", "https://example.invalid/repo"],
    );
    sh(
        &dir,
        &[
            "config",
            "--local",
            "remote.origin.fetch",
            "+refs/heads/*:refs/remotes/origin/mirror/*",
        ],
    );
    sh(
        &dir,
        &["update-ref", "refs/remotes/origin/mirror/main", "HEAD"],
    );
    sh(
        &dir,
        &["branch", "--set-upstream-to=origin/mirror/main", "main"],
    );
    let state = state_json(&repo);
    let branch = state["refs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["full"] == "refs/heads/main")
        .unwrap();
    assert_eq!(branch["upstreamRef"], "refs/remotes/origin/mirror/main");
    assert_eq!(branch["upstreamRemote"], "origin");
    assert_eq!(branch["upstreamRemoteRef"], "refs/heads/main");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn state_exposes_tag_object_date_and_lightweight_commit_date() {
    let dir = temp_repo("tag-dates");
    let repo = s(&dir);
    sh(
        &dir,
        &[
            "commit",
            "--allow-empty",
            "--date=2022-01-01T00:00:00Z",
            "-m",
            "base",
        ],
    );
    sh(&dir, &["tag", "releases/light"]);
    std::process::Command::new("git")
        .current_dir(&dir)
        .env("GIT_COMMITTER_DATE", "2023-01-01T00:00:00Z")
        .args(["tag", "-a", "releases/annotated", "-m", "release"])
        .status()
        .map(|status| assert!(status.success()))
        .unwrap();
    let commit_date: i64 = sh(&dir, &["show", "-s", "--format=%ct"])
        .trim()
        .parse()
        .unwrap();
    let state = state_json(&repo);
    let refs = state["refs"].as_array().unwrap();
    let get = |name: &str| refs.iter().find(|r| r["full"] == name).unwrap();
    assert_eq!(get("refs/tags/releases/light")["tagCreatedAt"], commit_date);
    assert_eq!(
        get("refs/tags/releases/annotated")["tagCreatedAt"],
        1_672_531_200
    );
    assert!(get("refs/heads/main").get("tagCreatedAt").is_none());
    let _ = std::fs::remove_dir_all(&dir);
}

/// `<tmp>/main` (a repository with one commit on `main`) inside a fresh directory where
/// linked worktrees can be created as siblings. Returns (base, main).
fn worktree_family(name: &str) -> (PathBuf, PathBuf) {
    let base = std::env::temp_dir().join(format!("gitdiff-it-{}-{}", name, std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    std::fs::create_dir_all(base.join("main")).unwrap();
    let base = crate::validate::simplify(std::fs::canonicalize(&base).unwrap());
    let main = base.join("main");
    sh(&main, &["init", "-q", "-b", "main"]);
    sh(&main, &["config", "core.autocrlf", "false"]);
    sh(&main, &["config", "user.name", "Tester"]);
    sh(&main, &["config", "user.email", "t@example.com"]);
    sh(&main, &["config", "commit.gpgsign", "false"]);
    std::fs::write(main.join("a.txt"), "a\n").unwrap();
    commit_all(&main, "init");
    (base, main)
}

fn commit_all_empty(dir: &Path) {
    sh(dir, &["commit", "-q", "--allow-empty", "-m", "empty"]);
}

fn worktrees(r: &str) -> Vec<serde_json::Value> {
    state_json(r)["worktrees"].as_array().unwrap().clone()
}

fn repo_info(path: &Path) -> serde_json::Value {
    serde_json::to_value(block(resolve_repo(s(path))).unwrap()).unwrap()
}

#[test]
fn worktree_list_reports_every_kind_of_entry() {
    let (base, main) = worktree_family("wt-list");
    let r = s(&main);
    // No linked worktrees: nothing listed, and no git process spent on it.
    assert!(worktrees(&r).is_empty());
    assert!(!main.join(".git/worktrees").exists());

    let spaced = base.join("wt with space");
    let detached = base.join("wt-detached");
    let locked = base.join("wt-locked");
    let gone = base.join("wt-gone");
    sh(
        &main,
        &["worktree", "add", "-q", "-b", "feat/x", &s(&spaced)],
    );
    sh(&main, &["worktree", "add", "-q", "--detach", &s(&detached)]);
    sh(
        &main,
        &["worktree", "add", "-q", "-b", "locked", &s(&locked)],
    );
    sh(
        &main,
        &[
            "worktree",
            "lock",
            "--reason",
            "on a usb \"stick\"",
            &s(&locked),
        ],
    );
    sh(&main, &["worktree", "add", "-q", "-b", "gone", &s(&gone)]);
    std::fs::remove_dir_all(&gone).unwrap();
    let head = sh(&main, &["rev-parse", "HEAD"]).trim().to_string();

    let list = worktrees(&r);
    assert_eq!(list.len(), 5, "{list:?}");
    let paths: Vec<&str> = list.iter().map(|w| w["path"].as_str().unwrap()).collect();
    // git's order: the main worktree, then the linked ones by path.
    assert_eq!(
        paths,
        [s(&main), s(&spaced), s(&detached), s(&gone), s(&locked)]
    );
    for (i, w) in list.iter().enumerate() {
        assert_eq!(w["head"], head.as_str(), "{w}");
        assert_eq!(w["isMain"], i == 0, "{w}");
        assert_eq!(w["isCurrent"], i == 0, "{w}");
        assert_eq!(w["bare"], false, "{w}");
        assert_eq!(w["detached"], i == 2, "{w}");
        assert_eq!(w["prunable"], i == 3, "{w}");
        assert_eq!(w["locked"], i == 4, "{w}");
    }
    assert_eq!(list[0]["branch"], "main");
    assert_eq!(list[1]["branch"], "feat/x");
    assert!(list[2]["branch"].is_null());
    assert_eq!(list[3]["branch"], "gone");
    assert!(list[3]["prunableReason"]
        .as_str()
        .is_some_and(|x| !x.is_empty()));
    assert_eq!(list[4]["lockReason"], "on a usb \"stick\"");
    assert!(list[0]["lockReason"].is_null() && list[0]["prunableReason"].is_null());

    // The same family read from a linked worktree: only `isCurrent` moves.
    let from_linked = worktrees(&s(&spaced));
    assert_eq!(from_linked.len(), 5);
    for (i, w) in from_linked.iter().enumerate() {
        assert_eq!(w["path"], list[i]["path"]);
        assert_eq!(w["isMain"], i == 0);
        assert_eq!(w["isCurrent"], i == 1);
    }
    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn repo_info_knows_the_common_dir_and_main_root() {
    let (base, main) = worktree_family("wt-info");
    let wt = base.join("linked wt");
    sh(&main, &["worktree", "add", "-q", "-b", "side", &s(&wt)]);

    let info = repo_info(&main);
    assert_eq!(info["root"], s(&main));
    // (the git dir is as git prints it: forward slashes on Windows)
    assert_eq!(
        Path::new(info["gitDir"].as_str().unwrap()),
        main.join(".git")
    );
    assert_eq!(info["commonDir"], s(&main.join(".git")));
    assert_eq!(info["mainRoot"], s(&main));

    let info = repo_info(&wt);
    assert_eq!(info["root"], s(&wt));
    // (git derives the registry name from the directory name.)
    assert_eq!(
        Path::new(info["gitDir"].as_str().unwrap()),
        main.join(".git/worktrees/linked-wt")
    );
    assert_eq!(info["commonDir"], s(&main.join(".git")));
    assert_eq!(info["mainRoot"], s(&main));

    // A sub directory of the linked worktree resolves the same way.
    std::fs::create_dir_all(wt.join("sub")).unwrap();
    let info = repo_info(&wt.join("sub"));
    assert_eq!(info["root"], s(&wt));
    assert_eq!(info["commonDir"], s(&main.join(".git")));

    // Separate git dir: the common dir isn't `<root>/.git`, git names the main root.
    let sep = base.join("sep");
    let sep_git = base.join("sep-git-dir");
    std::fs::create_dir_all(&sep).unwrap();
    sh(&sep, &["init", "-q", "--separate-git-dir", &s(&sep_git)]);
    let info = repo_info(&sep);
    assert_eq!(info["commonDir"], s(&sep_git));
    assert_eq!(info["mainRoot"], s(&sep));
    // ... which a linked worktree of it can only do when `core.worktree` is set
    // (`git worktree list` prints the git dir as the main worktree).
    commit_all_empty(&sep);
    let sep_wt = base.join("sep-wt");
    sh(&sep, &["worktree", "add", "-q", "--detach", &s(&sep_wt)]);
    let info = repo_info(&sep_wt);
    assert_eq!(info["commonDir"], s(&sep_git));
    assert!(info["mainRoot"].is_null(), "{info}");
    sh(&sep, &["config", "core.worktree", &s(&sep)]);
    assert_eq!(repo_info(&sep_wt)["mainRoot"], s(&sep));
    assert_eq!(repo_info(&sep)["mainRoot"], s(&sep));

    // Worktree of a bare repository: there is no main worktree.
    let bare = base.join("bare.git");
    sh(&base, &["clone", "-q", "--bare", &s(&main), &s(&bare)]);
    let bare_wt = base.join("bare-wt");
    sh(&bare, &["worktree", "add", "-q", &s(&bare_wt), "main"]);
    let info = repo_info(&bare_wt);
    assert_eq!(info["commonDir"], s(&bare));
    assert!(info["mainRoot"].is_null(), "{info}");
    let list = worktrees(&s(&bare_wt));
    assert_eq!(list.len(), 2);
    assert_eq!(list[0]["bare"], true);
    assert_eq!(list[0]["isMain"], true);
    assert_eq!(list[1]["isCurrent"], true);
    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn worktree_recreate_replaces_only_the_missing_one() {
    let (base, main) = worktree_family("wt-recreate");
    let r = s(&main);
    let (a, b, c) = (base.join("a"), base.join("b"), base.join("c"));
    sh(&main, &["worktree", "add", "-q", "-b", "a", &s(&a)]);
    sh(&main, &["worktree", "add", "-q", "-b", "b", &s(&b)]);
    sh(&main, &["worktree", "add", "-q", "-b", "c", &s(&c)]);
    std::fs::remove_dir_all(&a).unwrap();
    std::fs::remove_dir_all(&b).unwrap();
    let recreate = |path: &Path, branch: &str| {
        act(
            &r,
            serde_json::json!({
                "type": "worktreeAdd", "path": s(path), "newBranch": null,
                "start": branch, "detach": false, "replaceMissing": true
            }),
        )
    };

    // A directory that is still there is never replaced.
    assert!(recreate(&c, "c").is_err());
    // Not a worktree of this repository at all.
    assert!(recreate(&base.join("nope"), "a").is_err());

    assert_eq!(recreate(&a, "a").unwrap(), s(&a));
    assert_eq!(sh(&a, &["symbolic-ref", "--short", "HEAD"]).trim(), "a");
    // The other missing worktree keeps its registration.
    let list = worktrees(&r);
    assert_eq!(list.len(), 4);
    let of = |p: &Path| list.iter().find(|w| w["path"] == s(p)).unwrap().clone();
    assert_eq!(of(&a)["prunable"], false);
    assert_eq!(of(&b)["prunable"], true);
    assert_eq!(of(&b)["branch"], "b");
    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn worktree_add_in_three_modes() {
    let (base, main) = worktree_family("wt-add");
    let r = s(&main);
    sh(&main, &["branch", "existing"]);
    sh(&main, &["tag", "v1"]);
    let head = sh(&main, &["rev-parse", "HEAD"]).trim().to_string();
    let add = |path: &Path, new_branch: Option<&str>, start: &str, detach: bool| {
        act(
            &r,
            serde_json::json!({
                "type": "worktreeAdd", "path": s(path), "newBranch": new_branch,
                "start": start, "detach": detach
            }),
        )
    };

    // New branch, in a directory with a space whose parent doesn't exist yet.
    let a = base.join("deep dir").join("new branch");
    assert_eq!(add(&a, Some("feat/new"), "HEAD", false).unwrap(), s(&a));
    assert_eq!(
        sh(&a, &["symbolic-ref", "--short", "HEAD"]).trim(),
        "feat/new"
    );
    // Existing local branch, into an existing empty directory.
    let b = base.join("existing");
    std::fs::create_dir_all(&b).unwrap();
    assert_eq!(add(&b, None, "existing", false).unwrap(), s(&b));
    assert_eq!(
        sh(&b, &["symbolic-ref", "--short", "HEAD"]).trim(),
        "existing"
    );
    // Detached.
    let c = base.join("detached");
    assert_eq!(add(&c, None, "v1", true).unwrap(), s(&c));
    assert_ne!(sh_code(&c, &["symbolic-ref", "-q", "HEAD"]), 0);
    assert_eq!(sh(&c, &["rev-parse", "HEAD"]).trim(), head);

    let list = worktrees(&r);
    let got: Vec<(String, Option<&str>, bool)> = list
        .iter()
        .map(|w| {
            (
                w["path"].as_str().unwrap().to_string(),
                w["branch"].as_str(),
                w["detached"].as_bool().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        got,
        [
            (s(&main), Some("main"), false),
            (s(&a), Some("feat/new"), false),
            (s(&c), None, true),
            (s(&b), Some("existing"), false),
        ]
    );

    // Refused before git runs.
    let n = list.len();
    let fresh = base.join("fresh");
    assert!(
        add(&a, Some("other"), "HEAD", false).is_err(),
        "non-empty dir"
    );
    assert!(
        add(&main.join("a.txt"), Some("other"), "HEAD", false).is_err(),
        "a file"
    );
    assert!(add(Path::new("relative/wt"), Some("other"), "HEAD", false).is_err());
    assert!(add(Path::new("--force"), Some("other"), "HEAD", false).is_err());
    assert!(add(Path::new("-b"), None, "existing", true).is_err());
    assert!(add(&base.join("x/../y"), Some("other"), "HEAD", false).is_err());
    assert!(
        add(&fresh, Some("other"), "--detach", false).is_err(),
        "option-like start"
    );
    assert!(
        add(&fresh, Some("-f"), "HEAD", false).is_err(),
        "option-like branch"
    );
    assert!(add(&fresh, Some("bad name"), "HEAD", false).is_err());
    assert!(
        add(&fresh, Some("other"), "HEAD", true).is_err(),
        "branch + detach"
    );
    // Not a local branch: would silently detach.
    assert!(add(&fresh, None, "v1", false).is_err());
    assert!(add(&fresh, None, "HEAD", false).is_err());
    assert!(add(&fresh, None, "nope", false).is_err());
    // git's own refusals surface: branch exists / is checked out elsewhere.
    assert!(add(&fresh, Some("existing"), "HEAD", false).is_err());
    assert!(add(&fresh, None, "existing", false).is_err());
    assert!(!fresh.exists());
    assert_eq!(worktrees(&r).len(), n);
    assert_eq!(sh(&main, &["branch", "--list", "other"]).trim(), "");
    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn worktree_remove_lock_unlock_prune() {
    let (base, main) = worktree_family("wt-remove");
    let r = s(&main);
    let wt = |name: &str| base.join(name);
    for name in ["clean", "dirty", "self", "lock me", "gone"] {
        sh(
            &main,
            &[
                "worktree",
                "add",
                "-q",
                "-b",
                name.replace(' ', "-").as_str(),
                &s(&wt(name)),
            ],
        );
    }
    let remove = |repo: &str, path: &Path, force: bool| {
        act(
            repo,
            serde_json::json!({"type": "worktreeRemove", "path": s(path), "force": force}),
        )
    };
    let listed = |path: &Path| {
        worktrees(&r)
            .into_iter()
            .find(|w| w["path"] == s(path).as_str())
    };

    // Clean: removed, its branch stays.
    remove(&r, &wt("clean"), false).unwrap();
    assert!(!wt("clean").exists() && listed(&wt("clean")).is_none());
    assert_eq!(sh(&main, &["branch", "--list", "clean"]).trim(), "clean");

    // Dirty: git refuses unless forced.
    std::fs::write(wt("dirty").join("a.txt"), "changed\n").unwrap();
    std::fs::write(wt("dirty").join("new.txt"), "new\n").unwrap();
    let err = remove(&r, &wt("dirty"), false).unwrap_err();
    assert!(err.contains("--force"), "{err}");
    assert!(wt("dirty").join("new.txt").exists() && listed(&wt("dirty")).is_some());
    remove(&r, &wt("dirty"), true).unwrap();
    assert!(!wt("dirty").exists() && listed(&wt("dirty")).is_none());

    // The main worktree is never removed, from wherever it is asked, forced or not.
    for repo in [&r, &s(&wt("self"))] {
        assert!(remove(repo, &main, false).is_err());
        assert!(remove(repo, &main, true).is_err());
    }
    assert!(main.join("a.txt").exists());
    // Only worktrees git lists: other directories, relative and option-like paths.
    assert!(remove(&r, &base, true).is_err());
    assert!(remove(&r, &main.join(".git"), true).is_err());
    assert!(remove(&r, Path::new("self"), true).is_err());
    assert!(remove(&r, Path::new("--force"), true).is_err());
    assert!(remove(&r, &base.join("main/../self"), true).is_err());
    assert!(wt("self").exists());

    // Lock (with and without a reason) / unlock; a locked worktree isn't removed.
    let lock = |path: &Path, reason: Option<&str>| {
        act(
            &s(&wt("self")),
            serde_json::json!({"type": "worktreeLock", "path": s(path), "reason": reason}),
        )
    };
    let unlock = |path: &Path| {
        act(
            &r,
            serde_json::json!({"type": "worktreeUnlock", "path": s(path)}),
        )
    };
    lock(&wt("lock me"), Some("  --reason looks like an option  ")).unwrap();
    let w = listed(&wt("lock me")).unwrap();
    assert_eq!(w["locked"], true);
    assert_eq!(w["lockReason"], "--reason looks like an option");
    assert!(lock(&wt("lock me"), None).is_err(), "already locked");
    assert!(remove(&r, &wt("lock me"), false).is_err());
    assert!(
        remove(&r, &wt("lock me"), true).is_err(),
        "single --force keeps locks"
    );
    assert!(wt("lock me").exists());
    unlock(&wt("lock me")).unwrap();
    assert_eq!(listed(&wt("lock me")).unwrap()["locked"], false);
    assert!(unlock(&wt("lock me")).is_err(), "not locked");
    lock(&wt("lock me"), None).unwrap();
    let w = listed(&wt("lock me")).unwrap();
    assert!(w["locked"] == true && w["lockReason"].is_null(), "{w}");
    unlock(&wt("lock me")).unwrap();
    assert!(lock(&main, None).is_err() && unlock(&main).is_err());
    assert!(lock(&base, None).is_err() && unlock(&base).is_err());
    assert!(lock(Path::new("--reason"), None).is_err());

    // Removing the worktree the command was sent to (the active tab).
    let me = s(&wt("self"));
    std::fs::write(wt("self").join("junk.txt"), "x").unwrap();
    assert!(remove(&me, &wt("self"), false).is_err());
    remove(&me, &wt("self"), true).unwrap();
    assert!(!wt("self").exists() && listed(&wt("self")).is_none());
    assert!(main.join("a.txt").exists());

    // Prune drops the entry of a deleted directory and says so.
    std::fs::remove_dir_all(wt("gone")).unwrap();
    assert_eq!(listed(&wt("gone")).unwrap()["prunable"], true);
    let out = act(&r, serde_json::json!({"type": "worktreePrune"})).unwrap();
    assert!(out.contains("gone"), "{out}");
    assert!(listed(&wt("gone")).is_none());
    assert_eq!(
        act(&r, serde_json::json!({"type": "worktreePrune"})).unwrap(),
        ""
    );
    // A prunable entry can also be removed directly.
    sh(
        &main,
        &["worktree", "add", "-q", "--detach", &s(&wt("gone2"))],
    );
    std::fs::remove_dir_all(wt("gone2")).unwrap();
    remove(&r, &wt("gone2"), false).unwrap();
    assert!(listed(&wt("gone2")).is_none());

    let left: Vec<String> = worktrees(&r)
        .iter()
        .map(|w| w["path"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(left, [s(&main), s(&wt("lock me"))]);
    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn cleanup_scan_and_remote_delete_with_lease() {
    use crate::cleanup::{cleanup_scan, delete_remote_branches, MergeKind, RemoteDelete};
    let base = temp_repo("cleanup-base");
    let origin = base.join("origin.git");
    let dir = base.join("work");
    std::fs::create_dir_all(&dir).unwrap();
    sh(
        &base,
        &["init", "-q", "--bare", "-b", "master", &s(&origin)],
    );
    sh(&dir, &["init", "-q", "-b", "master"]);
    sh(&dir, &["config", "commit.gpgsign", "false"]);
    std::fs::write(dir.join("f"), "1\n").unwrap();
    commit_all(&dir, "base");
    // merged: its tip is in master
    sh(&dir, &["branch", "done"]);
    // not merged, old
    sh(&dir, &["checkout", "-q", "-b", "old"]);
    std::fs::write(dir.join("f"), "old\n").unwrap();
    sh(&dir, &["add", "-A"]);
    let o = git_cmd(&dir)
        .args(["commit", "-qm", "old"])
        .env("GIT_COMMITTER_DATE", "2020-01-01T00:00:00Z")
        .output()
        .unwrap();
    assert!(o.status.success());
    // not merged, moved on the remote after the scan
    sh(&dir, &["checkout", "-q", "-b", "moved", "master"]);
    std::fs::write(dir.join("g"), "x\n").unwrap();
    commit_all(&dir, "moved");
    sh(&dir, &["checkout", "-q", "master"]);
    let r = s(&dir);
    sh(&dir, &["remote", "add", "origin", &s(&origin)]);
    sh(
        &dir,
        &["push", "-q", "origin", "master", "done", "old", "moved"],
    );

    // Cleanup must refresh tracking refs without pruning local-only branches or tags.
    sh(&dir, &["branch", "keep-local"]);
    sh(&dir, &["tag", "keep-tag"]);
    sh(&dir, &["remote", "add", "mirror", &s(&origin)]);
    sh(
        &dir,
        &[
            "config",
            "remote.mirror.fetch",
            "+refs/heads/*:refs/heads/*",
        ],
    );
    sh(&dir, &["update-ref", "-d", "refs/remotes/origin/done"]);
    sh(&dir, &["config", "fetch.pruneTags", "true"]);
    crate::cleanup::fetch_for_cleanup(&dir, true, None).unwrap();
    for keep in ["refs/heads/keep-local", "refs/tags/keep-tag"] {
        assert_eq!(sh_code(&dir, &["show-ref", "--verify", keep]), 0);
    }
    let offline = block(cleanup_scan(r.clone(), false, Some(true), None)).unwrap();
    assert_eq!(offline.base.as_deref(), Some("master"));
    assert!(offline.branches.iter().all(|b| b.kind == "local"));
    sh(&dir, &["push", "origin", "master:refs/heads/+release"]);
    let scan = block(cleanup_scan(r.clone(), true, Some(true), None)).unwrap();
    assert_eq!(scan.base.as_deref(), Some("master"));
    assert_eq!(scan.remotes, ["mirror", "origin"]);
    // master has no upstream yet: no push remote is known
    assert_eq!(scan.push_remote, None);
    // one base: origin's master (a remote's before the local one)
    assert_eq!(
        scan.base_ref.as_ref().map(|b| b.full.as_str()),
        Some("refs/remotes/origin/master")
    );
    assert_eq!(
        scan.base_candidates
            .iter()
            .map(|c| c.full.as_str())
            .collect::<Vec<_>>(),
        ["refs/heads/master", "refs/remotes/origin/master"]
    );
    let get = |name: &str| scan.branches.iter().find(|b| b.name == name).unwrap();
    assert!([get("done"), get("origin/done"), get("master")]
        .iter()
        .all(|b| b.merged == Some(MergeKind::Ancestor)));
    assert!(get("old").merged.is_none() && get("moved").merged.is_none());
    assert!(!scan.content_incomplete);
    assert_eq!(get("origin/old").time, 1577836800);
    assert_eq!(get("origin/old").remote.as_deref(), Some("origin"));

    // someone pushes to `moved` after the scan: the lease must reject its deletion
    let other = base.join("other");
    sh(&base, &["clone", "-q", &s(&origin), &s(&other)]);
    sh(&other, &["config", "commit.gpgsign", "false"]);
    sh(&other, &["checkout", "-q", "moved"]);
    std::fs::write(other.join("g"), "y\n").unwrap();
    commit_all(&other, "newer");
    sh(&other, &["push", "-q", "origin", "moved"]);

    let req = |n: &str| RemoteDelete {
        name: n.into(),
        sha: get(&format!("origin/{n}")).sha.clone(),
        content: false,
    };
    let res = block(delete_remote_branches(
        r.clone(),
        "origin".into(),
        vec![
            req("done"),
            req("master"),
            req("old"),
            req("moved"),
            req("+release"),
        ],
        None,
    ))
    .unwrap();
    assert!(res[0].ok && res[2].ok && res[4].ok, "{res:?}");
    assert_eq!(res[1].name, "master");
    assert!(
        !res[1].ok && !res[3].ok && res[3].message.is_some(),
        "{res:?}"
    );
    assert_ne!(
        sh_code(&origin, &["rev-parse", "-q", "--verify", "refs/heads/done"]),
        0
    );
    assert_ne!(
        sh_code(&origin, &["rev-parse", "-q", "--verify", "refs/heads/old"]),
        0
    );
    assert_eq!(
        sh_code(
            &origin,
            &["rev-parse", "-q", "--verify", "refs/heads/moved"]
        ),
        0
    );
    // the remote-tracking refs of deleted branches are gone too
    assert_ne!(
        sh_code(
            &dir,
            &["rev-parse", "-q", "--verify", "refs/remotes/origin/done"]
        ),
        0
    );
    // protected branches are refused whatever the caller sends
    let res = block(delete_remote_branches(
        r.clone(),
        "origin".into(),
        vec![RemoteDelete {
            name: "master".into(),
            sha: get("origin/master").sha.clone(),
            content: false,
        }],
        None,
    ))
    .unwrap();
    assert!(!res[0].ok);
    assert_eq!(
        sh_code(
            &origin,
            &["rev-parse", "-q", "--verify", "refs/heads/master"]
        ),
        0
    );
    sh(&dir, &["branch", "--set-upstream-to=origin/master"]);
    sh(&dir, &["tag", "origin/master"]); // ambiguous short spelling for the upstream
    let scan2 = block(cleanup_scan(r.clone(), true, Some(true), None)).unwrap();
    assert_eq!(scan2.push_remote.as_deref(), Some("origin"));
    assert_eq!(
        scan2.head_upstream.as_deref(),
        Some("refs/remotes/origin/master")
    );
    // A separate push destination can contain a different branch at exactly the scanned tip.
    sh(&dir, &["config", "remote.origin.pushurl", &s(&other)]);
    let split = block(cleanup_scan(r.clone(), true, Some(true), None)).unwrap();
    assert!(split.branches.iter().all(|b| b.kind == "local"));
    assert!(block(delete_remote_branches(
        r.clone(),
        "origin".into(),
        vec![req("moved")],
        None,
    ))
    .is_err());
    sh(&dir, &["config", "--unset", "remote.origin.pushurl"]);
    // invalid names never reach git
    assert!(block(delete_remote_branches(
        r.clone(),
        "origin".into(),
        vec![RemoteDelete {
            name: "*".into(),
            sha: "abcd".into(),
            content: false,
        }],
        None,
    ))
    .is_err());
    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn cleanup_scan_marks_branches_whose_upstream_was_deleted() {
    use crate::cleanup::cleanup_scan;
    let base = temp_repo("cleanup-gone");
    let origin = base.join("origin.git");
    let dir = base.join("work");
    std::fs::create_dir_all(&dir).unwrap();
    sh(
        &base,
        &["init", "-q", "--bare", "-b", "master", &s(&origin)],
    );
    sh(&dir, &["init", "-q", "-b", "master"]);
    sh(&dir, &["config", "commit.gpgsign", "false"]);
    std::fs::write(dir.join("f"), "1\n").unwrap();
    commit_all(&dir, "base");
    sh(&dir, &["remote", "add", "origin", &s(&origin)]);
    for b in ["pr-merged", "alive"] {
        sh(&dir, &["checkout", "-q", "-b", b, "master"]);
        std::fs::write(dir.join(b), "x\n").unwrap();
        commit_all(&dir, b);
    }
    sh(&dir, &["checkout", "-q", "master"]);
    sh(&dir, &["branch", "local-only"]);
    sh(
        &dir,
        &["push", "-q", "-u", "origin", "master", "pr-merged", "alive"],
    );
    // The remote branch is deleted elsewhere (e.g. after its PR was merged).
    sh(&origin, &["branch", "-D", "pr-merged"]);

    let before = block(cleanup_scan(s(&dir), false, Some(false), None)).unwrap();
    assert!(
        before.branches.iter().all(|b| !b.gone),
        "not gone until a fetch prunes it"
    );
    crate::cleanup::fetch_for_cleanup(&dir, false, None).unwrap();
    let scan = block(cleanup_scan(s(&dir), true, Some(false), None)).unwrap();
    let gone: Vec<&str> = scan
        .branches
        .iter()
        .filter(|b| b.gone)
        .map(|b| b.name.as_str())
        .collect();
    assert_eq!(gone, ["pr-merged"]);
    let get = |name: &str| scan.branches.iter().find(|b| b.name == name).unwrap();
    assert_eq!(
        get("pr-merged").upstream.as_deref(),
        Some("refs/remotes/origin/pr-merged")
    );
    assert!(get("pr-merged").merged.is_none());
    assert!(!get("alive").gone && !get("local-only").gone && !get("origin/alive").gone);
}

#[test]
fn cleanup_detects_squash_and_rebase_merges_without_false_positives() {
    use crate::cleanup::{
        cleanup_scan, delete_remote_branches, MergeKind, RemoteBase, RemoteDelete,
    };
    let base = temp_repo("cleanup-content");
    let dir = base.join("work");
    let origin = base.join("origin.git");
    std::fs::create_dir_all(&dir).unwrap();
    sh(&base, &["init", "-q", "--bare", "-b", "main", &s(&origin)]);
    sh(&dir, &["init", "-q", "-b", "main"]);
    sh(&dir, &["config", "commit.gpgsign", "false"]);
    sh(&dir, &["config", "core.autocrlf", "false"]);
    let lines =
        |n: usize, tag: &str| -> String { (0..n).map(|i| format!("{tag} line {i}\n")).collect() };
    let put = |f: &str, body: &str| std::fs::write(dir.join(f), body).unwrap();
    let edit = |f: &str, from: &str, to: &str| {
        let body = std::fs::read_to_string(dir.join(f)).unwrap();
        assert!(body.contains(from), "{f}: {from}");
        std::fs::write(dir.join(f), body.replacen(from, to, 1)).unwrap();
    };
    let head = || sh(&dir, &["rev-parse", "HEAD"]).trim().to_string();
    let checkout = |args: &[&str]| {
        let mut a = vec!["checkout", "-q"];
        a.extend_from_slice(args);
        sh(&dir, &a);
    };
    let squash_into_main = |branch: &str| {
        checkout(&["main"]);
        sh(&dir, &["merge", "-q", "--squash", branch]);
        sh(&dir, &["commit", "-qm", &format!("squash {branch}")]);
    };
    for f in ["a", "b", "c", "d", "e", "w"] {
        put(f, &lines(30, f));
    }
    put("v", "version = 0.1\n");
    std::fs::write(dir.join("img.bin"), [0u8, 1, 2, 3, 255, 0, 7]).unwrap();
    commit_all(&dir, "base");

    // squash merge of two commits, with a binary change
    checkout(&["-b", "squash"]);
    edit("a", "a line 3\n", "a line 3 changed\n");
    commit_all(&dir, "s1");
    edit("a", "a line 20\n", "a line 20 changed\n");
    std::fs::write(dir.join("img.bin"), [9u8, 0, 8, 0, 7]).unwrap();
    commit_all(&dir, "s2");
    squash_into_main("squash");

    // squash merge, then main changes the same line again
    checkout(&["-b", "version", "main"]);
    edit("v", "0.1", "0.2");
    commit_all(&dir, "bump");
    squash_into_main("version");
    edit("v", "0.2", "0.3");
    commit_all(&dir, "bump again");

    // rebase merge: both commits replayed onto main
    checkout(&["-b", "rebased", "main~2"]);
    edit("b", "b line 1\n", "b line 1 x\n");
    commit_all(&dir, "r1");
    edit("b", "b line 25\n", "b line 25 y\n");
    commit_all(&dir, "r2");
    checkout(&["main"]);
    sh(&dir, &["cherry-pick", "main..rebased"]);

    // branch merges main into itself, then gets squash merged
    checkout(&["-b", "synced", "main~3"]);
    edit("c", "c line 2\n", "c line 2 z\n");
    commit_all(&dir, "c1");
    sh(&dir, &["merge", "-q", "--no-edit", "main"]);
    edit("c", "c line 28\n", "c line 28 z\n");
    commit_all(&dir, "c2");
    squash_into_main("synced");

    // squash merged, then the branch got one more commit
    checkout(&["-b", "extra", "main"]);
    edit("d", "d line 4\n", "d line 4 e\n");
    commit_all(&dir, "x1");
    squash_into_main("extra");
    checkout(&["extra"]);
    edit("d", "d line 26\n", "d line 26 e\n");
    commit_all(&dir, "x2 unmerged");

    // only one of two commits made it
    checkout(&["-b", "partial", "main"]);
    edit("e", "e line 5\n", "e line 5 p\n");
    commit_all(&dir, "p1");
    let p1 = head();
    edit("e", "e line 27\n", "e line 27 p\n");
    commit_all(&dir, "p2 unmerged");
    checkout(&["main"]);
    sh(&dir, &["cherry-pick", &p1]);

    // differs from a main change only in whitespace
    checkout(&["-b", "spaces", "main"]);
    edit("w", "w line 6\n", "w line 6 b a r\n");
    commit_all(&dir, "spaces");
    checkout(&["main"]);
    edit("w", "w line 6\n", "w line 6 bar\n");
    commit_all(&dir, "bar");

    // the same change was on main once, but reverted before the branch started
    edit("w", "w line 15\n", "w line 15 again\n");
    commit_all(&dir, "m1");
    sh(&dir, &["revert", "--no-edit", "HEAD"]);
    checkout(&["-b", "redo", "main"]);
    edit("w", "w line 15\n", "w line 15 again\n");
    commit_all(&dir, "redo");

    // no net change
    checkout(&["-b", "empty", "main"]);
    sh(&dir, &["commit", "-q", "--allow-empty", "-m", "nothing"]);
    checkout(&["-b", "undone", "main"]);
    edit("w", "w line 9\n", "w line 9 u\n");
    commit_all(&dir, "u");
    sh(&dir, &["revert", "--no-edit", "HEAD"]);

    // unrelated history
    checkout(&["--orphan", "orphan"]);
    sh(&dir, &["rm", "-rfq", "."]);
    put("o", "o\n");
    commit_all(&dir, "orphan");
    checkout(&["main"]);

    sh(&dir, &["remote", "add", "origin", &s(&origin)]);
    sh(
        &dir,
        &[
            "push", "-q", "origin", "main", "squash", "version", "spaces",
        ],
    );

    // squash merged into the local main only: origin's copy must stay unmerged
    checkout(&["-b", "localonly", "main"]);
    edit("e", "e line 15\n", "e line 15 l\n");
    commit_all(&dir, "l");
    sh(&dir, &["push", "-q", "origin", "localonly"]);
    squash_into_main("localonly");
    sh(&dir, &["fetch", "-q", "origin"]);
    sh(
        &dir,
        &["branch", "-q", "--set-upstream-to=origin/squash", "squash"],
    );
    // someone else's remote: listed, but never compared by content
    sh(&dir, &["remote", "add", "colleague", &s(&origin)]);
    sh(&dir, &["fetch", "-q", "colleague"]);

    let objects = || sh(&dir, &["count-objects", "-v"]);
    let before = objects();
    let scan = block(cleanup_scan(s(&dir), true, Some(true), None)).unwrap();
    assert_eq!(objects(), before, "the scan must not write objects");
    assert_eq!(
        scan.base_ref.as_ref().map(|b| b.full.as_str()),
        Some("refs/remotes/origin/main")
    );
    assert!(!scan.content_incomplete);
    assert_eq!(scan.content_remotes, ["origin"]);
    assert!(scan.all_remotes);
    // by default only the user's own remotes are listed; local branches know their upstream
    let own = block(cleanup_scan(s(&dir), true, Some(false), None)).unwrap();
    assert!(!own.all_remotes);
    assert!(own
        .branches
        .iter()
        .all(|b| b.remote.as_deref() != Some("colleague")));
    assert!(own.branches.iter().any(|b| b.name == "origin/squash"));
    let local_only = own.branches.iter().find(|b| b.name == "localonly").unwrap();
    assert_eq!(local_only.upstream, None);
    let squash = own.branches.iter().find(|b| b.name == "squash").unwrap();
    assert_eq!(
        squash.upstream.as_deref(),
        Some("refs/remotes/origin/squash")
    );
    let kind = |name: &str| {
        scan.branches
            .iter()
            .find(|b| b.name == name)
            .unwrap_or_else(|| panic!("{name}"))
            .merged
    };
    for name in [
        "squash",
        "version",
        "rebased",
        "synced",
        "origin/squash",
        "origin/version",
    ] {
        assert_eq!(kind(name), Some(MergeKind::Content), "{name}");
    }
    // squash merged into the local main only: not merged into origin's main, the base
    for name in [
        "localonly",
        "extra",
        "partial",
        "spaces",
        "redo",
        "empty",
        "undone",
        "orphan",
        "origin/spaces",
        "origin/localonly",
        "colleague/squash",
        "colleague/version",
    ] {
        assert_eq!(kind(name), None, "{name}");
    }
    // with the local main as the base it is; a local base never vouches for a remote branch
    let local_base = block(cleanup_scan(
        s(&dir),
        true,
        Some(true),
        Some("refs/heads/main".into()),
    ))
    .unwrap();
    let local_kind = |name: &str| {
        local_base
            .branches
            .iter()
            .find(|b| b.name == name)
            .unwrap()
            .merged
    };
    assert_eq!(local_kind("localonly"), Some(MergeKind::Content));
    assert_eq!(local_kind("squash"), Some(MergeKind::Content));
    assert_eq!(local_kind("origin/localonly"), None);
    assert_eq!(local_kind("origin/squash"), None);
    // an unknown base falls back to the automatic one
    let unknown = block(cleanup_scan(
        s(&dir),
        true,
        Some(true),
        Some("refs/heads/nope".into()),
    ))
    .unwrap();
    assert_eq!(unknown.base_ref, scan.base_ref);

    // remote delete of a content-merged branch: only while origin's main is unchanged
    let sha_of = |name: &str| {
        scan.branches
            .iter()
            .find(|b| b.name == name)
            .unwrap()
            .sha
            .clone()
    };
    let req = |n: &str| RemoteDelete {
        name: n.into(),
        sha: sha_of(&format!("origin/{n}")),
        content: true,
    };
    let scanned = || {
        Some(RemoteBase {
            remote: Some("origin".into()),
            name: "main".into(),
            sha: sha_of("origin/main"),
        })
    };
    let other = base.join("other");
    sh(&base, &["clone", "-q", &s(&origin), &s(&other)]);
    sh(&other, &["config", "commit.gpgsign", "false"]);
    std::fs::write(other.join("n"), "new\n").unwrap();
    commit_all(&other, "moves main");
    sh(&other, &["push", "-q", "origin", "main"]);
    let res = block(delete_remote_branches(
        s(&dir),
        "origin".into(),
        vec![req("squash")],
        scanned(),
    ))
    .unwrap();
    assert!(!res[0].ok, "{res:?}");
    let res = block(delete_remote_branches(
        s(&dir),
        "origin".into(),
        vec![req("squash")],
        None,
    ))
    .unwrap();
    assert!(!res[0].ok, "{res:?}");
    assert_eq!(
        sh_code(
            &origin,
            &["rev-parse", "-q", "--verify", "refs/heads/squash"]
        ),
        0
    );
    sh(&other, &["push", "-q", "--force", "origin", "HEAD~1:main"]);
    let res = block(delete_remote_branches(
        s(&dir),
        "origin".into(),
        vec![req("squash")],
        scanned(),
    ))
    .unwrap();
    assert!(res[0].ok, "{res:?}");
    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn cleanup_base_is_the_forks_upstream_even_when_it_is_read_only() {
    use crate::cleanup::{
        cleanup_scan, delete_remote_branches, fetch_for_cleanup, MergeKind, RemoteBase,
        RemoteDelete,
    };
    let base = temp_repo("cleanup-fork");
    let upstream = base.join("upstream.git");
    let fork = base.join("fork.git");
    let dir = base.join("work");
    sh(
        &base,
        &["init", "-q", "--bare", "-b", "master", &s(&upstream)],
    );
    sh(&base, &["init", "-q", "--bare", "-b", "master", &s(&fork)]);
    std::fs::create_dir_all(&dir).unwrap();
    sh(&dir, &["init", "-q", "-b", "master"]);
    sh(&dir, &["config", "commit.gpgsign", "false"]);
    std::fs::write(dir.join("f"), "1\n").unwrap();
    commit_all(&dir, "base");
    sh(&dir, &["remote", "add", "origin", &s(&fork)]);
    sh(&dir, &["remote", "add", "upstream", &s(&upstream)]);
    // the usual fork setup: never push to upstream
    sh(&dir, &["config", "remote.upstream.pushurl", "no_push"]);
    sh(&dir, &["push", "-q", "origin", "master"]);
    let up = |args: &[&str]| {
        let mut a = vec!["push", "-q", s(&upstream).leak() as &str];
        a.extend_from_slice(args);
        sh(&dir, &a);
    };
    up(&["master"]);
    // feat goes into upstream's master (the PR was merged there), not into the fork's
    sh(&dir, &["checkout", "-q", "-b", "feat"]);
    std::fs::write(dir.join("g"), "feat\n").unwrap();
    commit_all(&dir, "feat");
    sh(
        &dir,
        &[
            "push",
            "-q",
            "-u",
            "origin",
            "feat",
            "feat:develop",
            "feat:keep",
        ],
    );
    up(&["feat:master"]);
    sh(&dir, &["checkout", "-q", "master"]);
    assert_ne!(
        sh_code(
            &dir,
            &[
                "rev-parse",
                "-q",
                "--verify",
                "refs/remotes/upstream/master"
            ]
        ),
        0,
        "upstream not fetched yet"
    );

    // a refspec of the remote's own that would force-update a local branch is not used
    sh(
        &dir,
        &[
            "config",
            "--add",
            "remote.upstream.fetch",
            "+refs/heads/master:refs/heads/mirror",
        ],
    );
    sh(&dir, &["branch", "mirror", "master"]);
    let mirror = sh(&dir, &["rev-parse", "mirror"]);
    // the base's remote is fetched along with the user's own, though it can't be cleaned up
    assert_eq!(fetch_for_cleanup(&dir, false, None).unwrap(), "");
    assert_eq!(sh(&dir, &["rev-parse", "mirror"]), mirror);
    let scan = block(cleanup_scan(s(&dir), true, Some(true), None)).unwrap();
    let b = scan.base_ref.clone().unwrap();
    assert_eq!(b.full, "refs/remotes/upstream/master");
    assert_eq!(b.remote.as_deref(), Some("upstream"));
    assert_eq!(
        scan.auto_base.as_deref(),
        Some("refs/remotes/upstream/master")
    );
    assert!(scan
        .base_candidates
        .iter()
        .any(|c| c.full == "refs/remotes/origin/master"));
    assert!(scan
        .branches
        .iter()
        .all(|b| b.remote.as_deref() != Some("upstream")));
    let kind = |scan: &crate::cleanup::CleanupScan, name: &str| {
        scan.branches
            .iter()
            .find(|b| b.name == name)
            .unwrap()
            .merged
    };
    assert_eq!(kind(&scan, "feat"), Some(MergeKind::Ancestor));
    assert_eq!(kind(&scan, "origin/feat"), Some(MergeKind::Ancestor));
    // the fork's own master as the base: not merged
    let fork_base = block(cleanup_scan(
        s(&dir),
        true,
        Some(true),
        Some("refs/remotes/origin/master".into()),
    ))
    .unwrap();
    assert_eq!(kind(&fork_base, "feat"), None);

    // content-only deletions are vouched for by the base on its own remote, never by a local one
    let req = |name: &str| RemoteDelete {
        name: name.into(),
        sha: scan
            .branches
            .iter()
            .find(|x| x.name == format!("origin/{name}"))
            .unwrap()
            .sha
            .clone(),
        content: true,
    };
    let local_base = RemoteBase {
        remote: None,
        name: "master".into(),
        sha: b.sha.clone(),
    };
    let res = block(delete_remote_branches(
        s(&dir),
        "origin".into(),
        vec![req("feat")],
        Some(local_base),
    ))
    .unwrap();
    assert!(!res[0].ok, "{res:?}");
    // develop is no longer protected; the remote's default branch is
    sh(&dir, &["remote", "set-head", "origin", "keep"]);
    let up_base = || {
        Some(RemoteBase {
            remote: Some("upstream".into()),
            name: "master".into(),
            sha: b.sha.clone(),
        })
    };
    let res = block(delete_remote_branches(
        s(&dir),
        "origin".into(),
        vec![req("feat"), req("develop"), req("keep")],
        up_base(),
    ))
    .unwrap();
    assert!(res[0].ok && res[1].ok, "{res:?}");
    assert!(!res[2].ok, "{res:?}");
    assert_eq!(
        sh_code(&fork, &["rev-parse", "-q", "--verify", "refs/heads/keep"]),
        0
    );
    // the default the remote has now, though not the one last fetched
    sh(&dir, &["push", "-q", "origin", "feat:rel"]);
    sh(&fork, &["symbolic-ref", "HEAD", "refs/heads/rel"]);
    let rel = RemoteDelete {
        name: "rel".into(),
        sha: sh(&dir, &["rev-parse", "feat"]).trim().to_string(),
        content: false,
    };
    let res = block(delete_remote_branches(
        s(&dir),
        "origin".into(),
        vec![rel],
        up_base(),
    ))
    .unwrap();
    assert!(!res[0].ok, "{res:?}");
    assert_eq!(
        sh_code(&fork, &["rev-parse", "-q", "--verify", "refs/heads/rel"]),
        0
    );
    // the read-only upstream itself is never a cleanup target
    assert!(block(delete_remote_branches(
        s(&dir),
        "upstream".into(),
        vec![req("keep")],
        up_base(),
    ))
    .is_err());
    // upstream moves its default from master to main and deletes master: the stale tracking
    // ref goes and main becomes the base; with `fetch.prune` on, refs its other refspecs put in
    // `refs/remotes/upstream/` stay
    sh(&dir, &["config", "fetch.prune", "true"]);
    sh(&dir, &["update-ref", "refs/remotes/upstream/pr/1", &b.sha]);
    up(&["feat:main"]);
    sh(&upstream, &["symbolic-ref", "HEAD", "refs/heads/main"]);
    up(&[":master"]);
    assert_eq!(fetch_for_cleanup(&dir, false, None).unwrap(), "");
    assert_ne!(
        sh_code(
            &dir,
            &[
                "rev-parse",
                "-q",
                "--verify",
                "refs/remotes/upstream/master"
            ]
        ),
        0
    );
    assert_eq!(
        sh(&dir, &["symbolic-ref", "refs/remotes/upstream/HEAD"]).trim(),
        "refs/remotes/upstream/main"
    );
    assert_eq!(
        sh_code(
            &dir,
            &["rev-parse", "-q", "--verify", "refs/remotes/upstream/pr/1"]
        ),
        0
    );
    let moved = block(cleanup_scan(s(&dir), true, Some(true), None)).unwrap();
    assert_eq!(
        moved.base_ref.map(|b| b.full).as_deref(),
        Some("refs/remotes/upstream/main")
    );
    // an unreachable base remote: the user's own are still fetched, and the dialog is told
    sh(
        &dir,
        &["remote", "set-url", "upstream", &s(&base.join("gone.git"))],
    );
    assert_eq!(
        fetch_for_cleanup(&dir, false, None).unwrap(),
        crate::cleanup::BASE_STALE
    );
    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn cleanup_checks_worktrees_and_removes_only_what_it_saw() {
    use crate::cleanup::cleanup_worktrees;
    let (base, main) = worktree_family("wt-cleanup");
    let r = s(&main);
    let wt = |name: &str| base.join(name);
    for name in [
        "clean", "dirty", "hidden", "bisect", "moved", "gone1", "gone2", "back", "late", "assumed",
    ] {
        sh(&main, &["worktree", "add", "-q", "-b", name, &s(&wt(name))]);
    }
    sh(
        &main,
        &["worktree", "add", "-q", "--detach", &s(&wt("detached"))],
    );
    std::fs::write(wt("dirty").join("a.txt"), "changed\n").unwrap();
    // untracked files count even when the user hides them from `git status`
    sh(
        &wt("hidden"),
        &["config", "status.showUntrackedFiles", "no"],
    );
    std::fs::write(wt("hidden").join("new.txt"), "new\n").unwrap();
    // a bisect in progress leaves the worktree clean
    sh(&wt("bisect"), &["bisect", "start"]);
    // a change `git status` is told not to look at
    sh(
        &wt("assumed"),
        &["update-index", "--assume-unchanged", "a.txt"],
    );
    std::fs::write(wt("assumed").join("a.txt"), "hidden change\n").unwrap();
    // an unborn worktree (git 2.42+): its all-zero HEAD must not lose the others' times
    let _ = sh_code(
        &main,
        &[
            "worktree",
            "add",
            "-q",
            "--orphan",
            "-b",
            "unborn",
            &s(&wt("unborn")),
        ],
    );
    for name in ["gone1", "gone2", "back"] {
        std::fs::remove_dir_all(wt(name)).unwrap();
    }
    let head = sh(&main, &["rev-parse", "HEAD"]).trim().to_string();
    let checks = block(cleanup_worktrees(r.clone(), Some(head.clone()))).unwrap();
    let state = |name: &str| {
        let c = checks
            .iter()
            .find(|c| c.path == s(&wt(name)))
            .unwrap_or_else(|| panic!("{name}"));
        (c.state, c.changes, c.op, c.prunable, c.merged)
    };
    assert_eq!(state("clean"), ("clean", 0, None, false, true));
    assert_eq!(state("dirty"), ("dirty", 1, None, false, true));
    assert_eq!(state("hidden").0, "dirty");
    assert_eq!(state("bisect"), ("op", 0, Some("bisect"), false, true));
    assert_eq!(state("assumed").0, "hidden");
    assert!(
        checks
            .iter()
            .filter(|c| c.path != s(&wt("unborn")))
            .all(|c| c.time > 0 || c.prunable),
        "{checks:?}"
    );
    assert_eq!(state("detached").0, "clean");
    assert_eq!(state("gone1"), ("unchecked", 0, None, true, true));
    let main_check = checks.iter().find(|c| c.is_main).unwrap();
    assert!(main_check.is_current && main_check.state == "unchecked");

    let remove = |path: &Path, expect: serde_json::Value| {
        act(
            &r,
            serde_json::json!({"type": "worktreeRemove", "path": s(path), "force": false, "expect": expect}),
        )
    };
    let expect = |branch: Option<&str>, head: &str, missing: bool| serde_json::json!({"head": head, "branch": branch, "missing": missing});
    let listed = |path: &Path| {
        worktrees(&r)
            .into_iter()
            .find(|w| w["path"] == s(path).as_str())
    };
    // as seen: removed
    remove(&wt("clean"), expect(Some("clean"), &head, false)).unwrap();
    assert!(!wt("clean").exists());
    // moved on since the check: kept
    std::fs::write(wt("moved").join("b.txt"), "b\n").unwrap();
    commit_all(&wt("moved"), "moved on");
    let err = remove(&wt("moved"), expect(Some("moved"), &head, false)).unwrap_err();
    assert!(err.contains("变化"), "{err}");
    assert!(wt("moved").exists());
    // listed as merged into the base: refused once the base no longer holds its commit
    sh(
        &main,
        &["worktree", "add", "-q", "--detach", &s(&wt("det2"))],
    );
    let tree = sh(&main, &["rev-parse", "HEAD^{tree}"]).trim().to_string();
    let unrelated = sh(&main, &["commit-tree", "-m", "other", &tree])
        .trim()
        .to_string();
    sh(&main, &["branch", "rewound", &unrelated]);
    let within =
        |r: &str| serde_json::json!({"head": head, "branch": null, "missing": false, "within": r});
    let err = remove(&wt("det2"), within("refs/heads/rewound")).unwrap_err();
    assert!(err.contains("已不在"), "{err}");
    assert!(remove(&wt("det2"), within("--all")).is_err());
    assert!(wt("det2").exists());
    remove(&wt("det2"), within("refs/heads/clean")).unwrap();
    assert!(!wt("det2").exists());
    // switched to another branch since: kept
    sh(&wt("detached"), &["checkout", "-q", "-b", "later"]);
    assert!(remove(&wt("detached"), expect(None, &head, false)).is_err());
    let err = remove(&wt("assumed"), expect(Some("assumed"), &head, false)).unwrap_err();
    assert!(err.contains("assume-unchanged"), "{err}");
    assert_eq!(
        std::fs::read_to_string(wt("assumed").join("a.txt")).unwrap(),
        "hidden change\n"
    );
    // an operation in progress: kept
    let err = remove(&wt("bisect"), expect(Some("bisect"), &head, false)).unwrap_err();
    assert!(err.contains("bisect"), "{err}");
    assert!(wt("bisect").exists());
    // bulk cleanup never forces
    assert!(act(
        &r,
        serde_json::json!({"type": "worktreeRemove", "path": s(&wt("dirty")), "force": true,
            "expect": expect(Some("dirty"), &head, false)}),
    )
    .is_err());
    assert!(wt("dirty").join("a.txt").exists());
    // an untracked file added after the check, hidden from `git status` and so from
    // `git worktree remove`: still found, nothing deleted
    sh(&wt("late"), &["config", "status.showUntrackedFiles", "no"]);
    std::fs::write(wt("late").join("notes.txt"), "mine\n").unwrap();
    let err = remove(&wt("late"), expect(Some("late"), &head, false)).unwrap_err();
    assert!(err.contains("未提交"), "{err}");
    assert!(wt("late").join("notes.txt").exists());
    // a missing one: only its record goes, the other missing ones stay registered
    remove(&wt("gone1"), expect(Some("gone1"), &head, true)).unwrap();
    assert!(listed(&wt("gone1")).is_none());
    assert_eq!(listed(&wt("gone2")).unwrap()["prunable"], true);
    // its directory came back (a drive mounted again): refused, nothing deleted
    std::fs::create_dir_all(wt("back")).unwrap();
    std::fs::write(wt("back").join("keep.txt"), "x\n").unwrap();
    assert!(remove(&wt("back"), expect(Some("back"), &head, true)).is_err());
    assert!(wt("back").join("keep.txt").exists());
    // a present one can't be taken for missing
    assert!(remove(&wt("dirty"), expect(Some("dirty"), &head, true)).is_err());
    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn compare_tags_fetches_then_diffs_locally() {
    use crate::compare::compare_tags;
    let origin = temp_repo("cmp-origin");
    std::fs::write(origin.join("a.txt"), "one\n").unwrap();
    sh(&origin, &["add", "."]);
    sh(&origin, &["commit", "-qm", "v1"]);
    sh(&origin, &["tag", "v1"]);
    std::fs::write(origin.join("a.txt"), "one\ntwo\n").unwrap();
    std::fs::write(origin.join("b.txt"), "new\n").unwrap();
    sh(&origin, &["add", "."]);
    sh(&origin, &["commit", "-qm", "add b"]);
    sh(&origin, &["commit", "-q", "--allow-empty", "-m", "empty"]);
    sh(&origin, &["tag", "-a", "v2", "-m", "release 2"]);

    // A local repo that has the commits but not the tags.
    let dir = temp_repo("cmp-local");
    sh(&dir, &["remote", "add", "origin", &s(&origin)]);
    sh(&dir, &["fetch", "-q", "--no-tags", "origin", "main"]);
    assert_ne!(
        sh_code(&dir, &["rev-parse", "-q", "--verify", "refs/tags/v1"]),
        0
    );

    let c = block(compare_tags(
        s(&dir),
        Some("origin".into()),
        "v1".into(),
        "v2".into(),
    ))
    .unwrap();
    assert_eq!(c.fetch_error, None);
    assert_eq!(
        c.base_sha,
        sh(&origin, &["rev-parse", "v1^{commit}"]).trim()
    );
    // the annotated tag is peeled to its commit
    assert_eq!(
        c.head_sha,
        sh(&origin, &["rev-parse", "v2^{commit}"]).trim()
    );
    assert_eq!(c.total_commits, 2);
    assert_eq!(c.commits.len(), 2);
    assert_eq!(c.commits[0].subject, "empty"); // newest first
    let files: Vec<(&str, &str, u64, u64)> = c
        .files
        .iter()
        .map(|f| (f.path.as_str(), f.status.as_str(), f.additions, f.deletions))
        .collect();
    assert_eq!(files, [("a.txt", "M", 1, 0), ("b.txt", "A", 1, 0)]);
    // both tags were fetched
    assert_eq!(
        sh_code(&dir, &["rev-parse", "-q", "--verify", "refs/tags/v2"]),
        0
    );

    // A local tag of the same name that points elsewhere is never overwritten: the fetch fails and
    // the local tags are compared.
    sh(&dir, &["tag", "-d", "v2"]);
    sh(&dir, &["tag", "v2", "v1"]);
    let c = block(compare_tags(
        s(&dir),
        Some("origin".into()),
        "v1".into(),
        "v2".into(),
    ))
    .unwrap();
    assert!(c.fetch_error.is_some());
    assert_eq!(c.head_sha, c.base_sha);
    assert!(c.files.is_empty() && c.commits.is_empty());
    assert_eq!(sh(&dir, &["rev-parse", "v2"]).trim(), c.base_sha);

    // Missing everywhere: an error, not an empty comparison.
    assert!(block(compare_tags(
        s(&dir),
        Some("origin".into()),
        "v1".into(),
        "nope".into()
    ))
    .is_err());
    assert!(block(compare_tags(s(&dir), None, "v1".into(), "nope".into())).is_err());
    // Names git accepts under refs/tags/ work even where a refspec part would be refused.
    sh(&dir, &["tag", "+rel", "v1"]);
    let c = block(compare_tags(s(&dir), None, "+rel".into(), "v1".into())).unwrap();
    assert_eq!(c.base_sha, c.head_sha);
    // A remote fetch mapping for tags must not write other refs during a comparison.
    sh(
        &dir,
        &[
            "config",
            "--add",
            "remote.origin.fetch",
            "+refs/tags/*:refs/remotes/origin/tags/*",
        ],
    );
    sh(&dir, &["tag", "-d", "v2"]);
    let c = block(compare_tags(
        s(&dir),
        Some("origin".into()),
        "v1".into(),
        "v2".into(),
    ))
    .unwrap();
    assert_eq!(c.fetch_error, None);
    assert_ne!(
        sh_code(
            &dir,
            &["rev-parse", "-q", "--verify", "refs/remotes/origin/tags/v2"]
        ),
        0
    );
    // Option-like names are refused before git sees them.
    assert!(block(compare_tags(s(&dir), None, "--all".into(), "v2".into())).is_err());
}
