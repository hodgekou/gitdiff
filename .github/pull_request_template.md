## What and why

<!-- What does this change, and what problem does it solve? Link the issue if there is one. -->

## How it was checked

- [ ] `npm run typecheck` and `npm test` pass
- [ ] `cargo fmt --all --check`, `cargo clippy --all-targets -- -D warnings` and `cargo test` pass (in `src-tauri`)
- [ ] New logic has tests (`src/lib/*.test.ts` or `src-tauri/src/integration_tests.rs`)
- [ ] New interface text is in both languages (`src/i18n/locales/`)
- [ ] `shellcheck scripts/*.sh bin/gd` passes, if it changes a script
- [ ] Tried in the running app (`npm run tauri dev`), if it changes the interface or a git operation — say what you tried

## Platforms

- [ ] Tried on macOS
- [ ] Tried on Windows, or the change cannot affect Windows

<!-- Changes that touch paths, the terminal, the launcher, the installer or the install scripts behave differently on the two platforms. -->
