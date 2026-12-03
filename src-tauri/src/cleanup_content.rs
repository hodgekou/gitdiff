//! "Content already in the base": branches whose commits never became part of the base
//! branch's history, but whose changes did (squash merges, rebase merges, cherry-picks).
//!
//! A tip counts only when one of these holds, checked against the base's history after the
//! branch's merge base (so an older, reverted copy of the same change never counts):
//! - its tree equals the base's current tree;
//! - its whole change since the merge base (`diff mb tip`) has the same patch-id as one
//!   base commit (squash merge);
//! - it is linear (no merge commits, at most `MAX_REBASE_COMMITS`) and every one of its
//!   commits has the same patch-id as some base commit (rebase merge).
//!
//! Patch-ids use `git patch-id --verbatim` (whitespace matters) over diffs made with the same
//! explicit options on both sides. Nothing is written to the repository: diffs stream from
//! `git diff-tree` straight into `git patch-id`. Anything unusual (no or several merge
//! bases, empty change, missing objects, errors, time budget used up) leaves the tip
//! unmatched: a wrong "merged" would offer unmerged work for deletion, a missed one only
//! keeps a branch.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::time::Instant;

use crate::git::{self, Piped};

/// Base commits (non-merge, newest first) whose patch-ids are compared.
const MAX_BASE_COMMITS: usize = 1000;
/// First-parent commits of the base used to order commits without spawning git.
const MAX_FIRST_PARENT: usize = 5000;
/// Longest branch (commits since the merge base) checked commit by commit.
const MAX_REBASE_COMMITS: usize = 50;
/// Commits the branch graph may hold; more (e.g. an unrelated history) gives up.
const MAX_GRAPH_BYTES: usize = 32 * 1024 * 1024;
const MAX_PATCH_ID_BYTES: usize = 16 * 1024 * 1024;

/// Identical options on both sides, so equal changes give equal patch-ids whatever the
/// user's diff configuration.
const DIFF_OPTS: &[&str] = &[
    "-p",
    "-U3",
    "--diff-algorithm=myers",
    "--indent-heuristic",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--full-index",
    "--no-renames",
    "--submodule=short",
    "--src-prefix=a/",
    "--dst-prefix=b/",
];
const PATCH_ID: &[&str] = &["patch-id", "--verbatim"];

pub(crate) struct Detected {
    /// Tips whose content is in the base.
    pub found: HashSet<String>,
    /// Some tips weren't fully checked (time budget, size limits, git errors).
    pub incomplete: bool,
}

struct Budget {
    deadline: Instant,
    incomplete: bool,
}

impl Budget {
    /// Time left; marks the result incomplete when there is none.
    fn left(&mut self) -> bool {
        let left = Instant::now() < self.deadline;
        self.incomplete |= !left;
        left
    }
}

fn is_oid(s: &str) -> bool {
    (s.len() == 40 || s.len() == 64) && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Run a read-only pipeline; None (and the budget marked incomplete) unless it finished
/// with exit code 0.
fn piped(
    repo: &Path,
    stages: &[&[&str]],
    stdin: &[u8],
    budget: &mut Budget,
    max: usize,
) -> Option<String> {
    match git::pipeline(repo, stages, stdin, budget.deadline, max) {
        Ok(Piped::Done(out)) if out.code == 0 => Some(String::from_utf8_lossy(&out.stdout).into()),
        _ => {
            budget.incomplete = true;
            None
        }
    }
}

/// `git rev-list --parents --boundary` output: commits outside the base with their parents,
/// and the boundary (base commits that are parents of those).
#[derive(Default, Debug)]
struct Graph {
    parents: HashMap<String, Vec<String>>,
}

fn parse_graph(out: &str) -> Option<Graph> {
    let mut g = Graph::default();
    for line in out.lines().filter(|l| !l.is_empty()) {
        if line.starts_with('-') {
            continue;
        }
        let mut it = line.split(' ');
        let sha = it.next()?;
        let parents: Vec<String> = it.map(str::to_string).collect();
        if !is_oid(sha) || !parents.iter().all(|p| is_oid(p)) {
            return None;
        }
        g.parents.insert(sha.to_string(), parents);
    }
    Some(g)
}

/// What the graph says about one tip.
#[derive(Debug, PartialEq)]
struct Walk {
    /// Base commits the branch's own commits sit on (one = the merge base).
    roots: HashSet<String>,
    /// The branch's own commits.
    commits: Vec<String>,
    has_merge: bool,
}

fn walk(g: &Graph, tip: &str) -> Option<Walk> {
    if !g.parents.contains_key(tip) {
        return None;
    }
    let mut seen: HashSet<&str> = HashSet::new();
    let mut stack = vec![tip];
    let mut w = Walk {
        roots: HashSet::new(),
        commits: Vec::new(),
        has_merge: false,
    };
    while let Some(c) = stack.pop() {
        if !seen.insert(c) {
            continue;
        }
        match g.parents.get(c) {
            Some(ps) => {
                w.commits.push(c.to_string());
                w.has_merge |= ps.len() > 1;
                stack.extend(ps.iter().map(String::as_str));
            }
            None => {
                w.roots.insert(c.to_string());
            }
        }
    }
    Some(w)
}

/// `git patch-id` output (`<patch-id> <commit>` per line).
fn parse_patch_ids(out: &str) -> Vec<(String, String)> {
    out.lines()
        .filter_map(|l| {
            let (pid, id) = l.split_once(' ')?;
            (is_oid(pid) && is_oid(id.trim())).then(|| (pid.to_string(), id.trim().to_string()))
        })
        .collect()
}

/// Is `c` (a base commit) a descendant of, i.e. newer than, `mb`? First-parent positions
/// answer most cases; otherwise git decides. Errors count as "no".
struct Order<'a> {
    repo: &'a Path,
    rank: HashMap<String, usize>,
    cache: HashMap<(String, String), bool>,
}

impl Order<'_> {
    fn after(&mut self, c: &str, mb: &str, budget: &mut Budget) -> bool {
        if c == mb {
            return false;
        }
        if let (Some(rc), Some(rm)) = (self.rank.get(c), self.rank.get(mb)) {
            return rc < rm;
        }
        let key = (c.to_string(), mb.to_string());
        if let Some(&v) = self.cache.get(&key) {
            return v;
        }
        if !budget.left() {
            return false;
        }
        // Exit 1 = `c` is not an ancestor of `mb`; 0 = it is; anything else = unknown.
        let v = matches!(
            git::exec(self.repo, &["merge-base", "--is-ancestor", c, mb], None),
            Ok(out) if out.code == 1
        );
        self.cache.insert(key, v);
        v
    }
}

/// Which of `tips` (not reachable from `base`) have their content in `base`.
pub(crate) fn detect(repo: &Path, base: &str, tips: &[String], deadline: Instant) -> Detected {
    let mut budget = Budget {
        deadline,
        incomplete: false,
    };
    let found = detect_inner(repo, base, tips, &mut budget);
    Detected {
        found,
        incomplete: budget.incomplete,
    }
}

fn detect_inner(repo: &Path, base: &str, tips: &[String], budget: &mut Budget) -> HashSet<String> {
    let mut found = HashSet::new();
    let tips: Vec<&String> = {
        let mut seen = HashSet::new();
        tips.iter()
            .filter(|t| is_oid(t) && t.as_str() != base && seen.insert(t.as_str()))
            .collect()
    };
    if tips.is_empty() || !is_oid(base) || !budget.left() {
        return found;
    }

    // 1. The branches' own commits and where they leave the base.
    let mut input = String::new();
    for t in &tips {
        input.push_str(t);
        input.push('\n');
    }
    input.push('^');
    input.push_str(base);
    input.push('\n');
    let Some(out) = piped(
        repo,
        &[&["rev-list", "--parents", "--boundary", "--stdin"]],
        input.as_bytes(),
        budget,
        MAX_GRAPH_BYTES,
    ) else {
        return found;
    };
    let Some(graph) = parse_graph(&out) else {
        budget.incomplete = true;
        return found;
    };
    struct Cand {
        tip: String,
        mb: String,
        commits: Vec<String>,
        linear: bool,
    }
    let mut cands: Vec<Cand> = Vec::new();
    for t in &tips {
        let Some(w) = walk(&graph, t) else { continue };
        let mb = match w.roots.len() {
            0 => continue, // unrelated history (or a shallow clone's cut)
            1 => w.roots.into_iter().next().unwrap_or_default(),
            _ => {
                if !budget.left() {
                    continue;
                }
                match git::exec(repo, &["merge-base", "--all", base, t.as_str()], None) {
                    Ok(o) if o.code == 0 => {
                        let s = o.stdout_str();
                        let all: Vec<&str> = s.lines().filter(|l| !l.is_empty()).collect();
                        if all.len() != 1 || !is_oid(all[0]) {
                            continue;
                        }
                        all[0].to_string()
                    }
                    _ => continue,
                }
            }
        };
        cands.push(Cand {
            tip: t.to_string(),
            linear: !w.has_merge,
            commits: w.commits,
            mb,
        });
    }
    if cands.is_empty() || !budget.left() {
        return found;
    }

    // 2. Trees: no net change = never a match; same tree as the base = a match.
    let mut input = format!("{base}^{{tree}}\n");
    for c in &cands {
        input.push_str(&format!("{}^{{tree}}\n{}^{{tree}}\n", c.tip, c.mb));
    }
    let Some(out) = piped(
        repo,
        &[&["cat-file", "--batch-check=%(objectname)"]],
        input.as_bytes(),
        budget,
        MAX_PATCH_ID_BYTES,
    ) else {
        return found;
    };
    let trees: Vec<&str> = out.lines().collect();
    if trees.len() != 1 + 2 * cands.len() || !trees.iter().all(|t| is_oid(t)) {
        budget.incomplete = true;
        return found;
    }
    let base_tree = trees[0];
    let mut rest: Vec<Cand> = Vec::new();
    for (i, c) in cands.into_iter().enumerate() {
        let (tip_tree, mb_tree) = (trees[1 + 2 * i], trees[2 + 2 * i]);
        if tip_tree == mb_tree {
            continue;
        }
        if tip_tree == base_tree {
            found.insert(c.tip);
        } else {
            rest.push(c);
        }
    }
    if rest.is_empty() || !budget.left() {
        return found;
    }

    // 3. Patch-ids of the base's recent commits.
    let max = MAX_BASE_COMMITS.to_string();
    let Some(list) = piped(
        repo,
        &[&["rev-list", "--no-merges", "--max-count", &max, base]],
        b"",
        budget,
        MAX_PATCH_ID_BYTES,
    ) else {
        return found;
    };
    let mut diff_stdin: Vec<&str> = vec!["diff-tree", "--stdin"];
    diff_stdin.extend_from_slice(DIFF_OPTS);
    let Some(out) = piped(
        repo,
        &[&diff_stdin, PATCH_ID],
        list.as_bytes(),
        budget,
        MAX_PATCH_ID_BYTES,
    ) else {
        return found;
    };
    let mut index: HashMap<String, Vec<String>> = HashMap::new();
    for (pid, commit) in parse_patch_ids(&out) {
        index.entry(pid).or_default().push(commit);
    }
    let max = MAX_FIRST_PARENT.to_string();
    let rank: HashMap<String, usize> = piped(
        repo,
        &[&["rev-list", "--first-parent", "--max-count", &max, base]],
        b"",
        budget,
        MAX_PATCH_ID_BYTES,
    )
    .map(|s| {
        s.lines()
            .enumerate()
            .map(|(i, l)| (l.to_string(), i))
            .collect()
    })
    .unwrap_or_default();
    let mut order = Order {
        repo,
        rank,
        cache: HashMap::new(),
    };
    let mut in_base_after = |pid: &str, mb: &str, budget: &mut Budget| -> bool {
        index
            .get(pid)
            .is_some_and(|cs| cs.iter().any(|c| order.after(c, mb, budget)))
    };

    // 4. Squash: the branch's whole change as one patch.
    let mut diff_two: Vec<&str> = vec!["diff-tree"];
    diff_two.extend_from_slice(DIFF_OPTS);
    let mut rebase: Vec<Cand> = Vec::new();
    for c in rest {
        if !budget.left() {
            return found;
        }
        let mut args = diff_two.clone();
        args.extend([c.mb.as_str(), c.tip.as_str()]);
        let Some(out) = piped(repo, &[&args, PATCH_ID], b"", budget, MAX_PATCH_ID_BYTES) else {
            continue;
        };
        let ids = parse_patch_ids(&out);
        if ids.len() == 1 && in_base_after(&ids[0].0, &c.mb, budget) {
            found.insert(c.tip);
        } else if c.linear && (1..=MAX_REBASE_COMMITS).contains(&c.commits.len()) {
            rebase.push(c);
        }
    }
    if rebase.is_empty() || !budget.left() {
        return found;
    }

    // 5. Rebase: every commit of a linear branch, one by one.
    let mut input = String::new();
    let mut listed = HashSet::new();
    for c in &rebase {
        for commit in &c.commits {
            if listed.insert(commit.as_str()) {
                input.push_str(commit);
                input.push('\n');
            }
        }
    }
    let Some(out) = piped(
        repo,
        &[&diff_stdin, PATCH_ID],
        input.as_bytes(),
        budget,
        MAX_PATCH_ID_BYTES,
    ) else {
        return found;
    };
    let mut pid_of: HashMap<String, String> = HashMap::new();
    for (pid, commit) in parse_patch_ids(&out) {
        // A commit listed twice (shouldn't happen) is ambiguous: never matches.
        if pid_of.insert(commit.clone(), pid).is_some() {
            pid_of.insert(commit, String::new());
        }
    }
    for c in rebase {
        // An empty commit has no patch-id: the branch then isn't matched.
        let all = c.commits.iter().all(|commit| {
            pid_of
                .get(commit)
                .filter(|p| !p.is_empty())
                .is_some_and(|pid| in_base_after(pid, &c.mb, budget))
        });
        if all {
            found.insert(c.tip);
        }
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    fn oid(c: char) -> String {
        std::iter::repeat_n(c, 40).collect()
    }

    #[test]
    fn walks_the_branch_graph() {
        let (a, b, c, d, m1, m2) = (oid('a'), oid('b'), oid('c'), oid('d'), oid('1'), oid('2'));
        // a <- b (tip1) on base m1; c merges m2 into b; d is unrelated
        let out = format!("{b} {a}\n{a} {m1}\n{c} {b} {m2}\n{d}\n-{m1} 0000\n-{m2}\n");
        let g = parse_graph(&out).unwrap();
        let w = walk(&g, &b).unwrap();
        assert_eq!(w.roots, HashSet::from([m1.clone()]));
        assert_eq!(w.commits.len(), 2);
        assert!(!w.has_merge);
        let w = walk(&g, &c).unwrap();
        assert_eq!(w.roots, HashSet::from([m1, m2]));
        assert!(w.has_merge);
        let w = walk(&g, &d).unwrap();
        assert!(w.roots.is_empty());
        assert!(walk(&g, &oid('e')).is_none());
        assert!(parse_graph("xyz abc\n").is_none());
    }

    #[test]
    fn parses_patch_ids() {
        let out = format!(
            "{} {}\nbad line\n{} {}\n",
            oid('a'),
            oid('b'),
            oid('c'),
            oid('0')
        );
        assert_eq!(
            parse_patch_ids(&out),
            vec![(oid('a'), oid('b')), (oid('c'), oid('0'))]
        );
    }
}
