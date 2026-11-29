# Changelog

All notable changes to GitDiff are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- A default GitHub account. GitHub repositories without a binding of their own are bound to it when opened, and "Apply to all repositories" in Settings binds every open and recent repository in one step. A repository is left for you to decide when its remote belongs to another of your accounts, when it has a commit name or email of its own, or when its fetch and push would not run as the default account.

### Changed

- The account badge and the binding suggestion in the toolbar appear only when two or more GitHub accounts are detected, or when the repository is already bound.

## [0.1.0] - 2026-11-29

The first release, for macOS (universal, Apple silicon and Intel) and Windows (x64).

### Added

- Commit graph drawn with horizontal and vertical lines only, showing local and remote branches, tags, stashes and uncommitted work, with resizable columns.
- Diff view with two independent choices: unified or split layout, and only the changes or the full file. Syntax highlighting, staging and unstaging by hunk or by single line, blame and file history.
- Sidebar with local branches, remotes, stashes, tags and submodules. It folds into an icon rail.
- Conflict view for resolving merge, rebase and cherry-pick conflicts.
- Branch, merge, rebase, cherry-pick, revert, reset, tag, stash, fetch, pull and push, with undo and redo. An undo is refused when the repository has changed since.
- Integrated terminal for each repository, and the `gd` command, which opens a folder in GitDiff from any terminal.
- Open the repository or a file in an installed editor or IDE, remembered for each repository.
- GitHub accounts, detected from the host aliases in `~/.ssh/config`. Each repository can be bound to one account, with the commit name and email to use for it.
- Interface in Simplified Chinese and English.
- Light and dark themes, or follow the system.
- A trust prompt before running git in a repository whose own configuration would start programs.
- One-line install scripts for macOS (`scripts/install.sh`) and Windows (`scripts/install.ps1`) that check each download against the release's `SHA256SUMS.txt`.

[Unreleased]: https://github.com/hodgekou/gitdiff/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/hodgekou/gitdiff/releases/tag/v0.1.0
