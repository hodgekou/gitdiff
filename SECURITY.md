# Security

GitDiff runs `git` on whatever repository you open and has an integrated terminal, so a flaw in how it handles repository content can let a crafted repository run code on your machine or damage your work. That is a security issue.

## Reporting a vulnerability

Please do not open a public issue. Use GitHub's private vulnerability reporting instead: on the repository page, open the **Security** tab and choose **Report a vulnerability**.

Include what you found, how to reproduce it (a script that builds the repository is ideal), and the GitDiff, git and operating system versions.

## What to expect

GitDiff is maintained by volunteers, so there is no guaranteed response time. Reports are read and answered as soon as possible, and fixes are credited to the reporter unless they prefer otherwise.

## Scope

In scope:

- A repository, remote or file name that makes GitDiff run a program, or read or write files outside the repository, without your confirmation. This includes getting past the repository trust prompt.
- Values that reach a git command line as options or are interpreted by a shell.
- Script injection through commit messages, branch names, file names or file contents shown in the interface.
- Operations that lose work without saying so, such as an undo, discard or force push that overwrites changes it was not meant to touch.
- The install scripts (`scripts/install.sh`, `scripts/install.ps1`) installing anything other than the release asset whose SHA-256 matches the release's `SHA256SUMS.txt`, or replacing files that are not GitDiff's.

Out of scope: what a repository you chose to trust does through its own hooks, filters or configuration, vulnerabilities in git itself, and anything that needs an attacker who can already run code as your user.
