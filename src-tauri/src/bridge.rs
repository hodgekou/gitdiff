//! Dev-only JSON dispatcher over the git commands in `commands`, used by the
//! `gitdiff-bridge` binary (feature "bridge") so the real frontend can run in a plain
//! browser against the real backend code for E2E testing. Only the git commands are
//! exposed (plus the SSH connection commands that need no GUI): no pty, file watcher,
//! opener or Windows service elevation.

use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::Value;
use tauri::async_runtime::block_on;

use crate::commands as c;
use crate::ssh;

fn arg<T: DeserializeOwned>(args: &Value, key: &str) -> Result<T, String> {
    serde_json::from_value(args.get(key).cloned().unwrap_or(Value::Null))
        .map_err(|e| format!("invalid argument `{key}`: {e}"))
}

fn val<T: Serialize>(r: Result<T, String>) -> Result<Value, String> {
    r.and_then(|v| serde_json::to_value(v).map_err(|e| e.to_string()))
}

/// Run command `cmd` with the camelCase `args` object the frontend passes to `invoke`.
pub fn dispatch(cmd: &str, args: &Value) -> Result<Value, String> {
    let a = args;
    match cmd {
        "resolve_repo" => val(block_on(c::resolve_repo(arg(a, "path")?))),
        "init_repo" => val(block_on(c::init_repo(arg(a, "path")?))),
        "clone_repo" => val(block_on(c::clone_repo(
            arg(a, "url")?,
            arg(a, "parent")?,
            arg(a, "name")?,
            arg::<Option<String>>(a, "sshAlias").ok().flatten(),
            // no progress over the bridge
            tauri::ipc::Channel::new(|_| Ok(())),
        ))),
        "repo_state" => val(block_on(c::repo_state(arg(a, "repo")?))),
        "remote_urls" => val(block_on(c::remote_urls(arg(a, "repo")?, arg(a, "name")?))),
        "cleanup_scan" => val(block_on(crate::cleanup::cleanup_scan(
            arg(a, "repo")?,
            arg(a, "includeRemotes")?,
            arg(a, "allRemotes")?,
            arg(a, "base")?,
        ))),
        "cleanup_worktrees" => val(block_on(crate::cleanup::cleanup_worktrees(
            arg(a, "repo")?,
            arg(a, "base")?,
        ))),
        "delete_remote_branches" => val(block_on(crate::cleanup::delete_remote_branches(
            arg(a, "repo")?,
            arg(a, "remote")?,
            arg(a, "branches")?,
            arg(a, "base")?,
        ))),
        "log" => block_on(c::log_json(
            arg(a, "repo")?,
            arg(a, "tips")?,
            arg(a, "limit")?,
        ))
        .and_then(|json| serde_json::from_str(&json).map_err(|e| e.to_string())),
        "commit_detail" => val(block_on(c::commit_detail(arg(a, "repo")?, arg(a, "sha")?))),
        "status" => val(block_on(c::status(arg(a, "repo")?))),
        "diff" => val(block_on(c::diff(arg(a, "repo")?, arg(a, "req")?))),
        "file_content" => val(block_on(c::file_content(
            arg(a, "repo")?,
            arg(a, "rev")?,
            arg(a, "path")?,
        ))),
        "blame" => val(block_on(c::blame(
            arg(a, "repo")?,
            arg(a, "rev")?,
            arg(a, "path")?,
        ))),
        "file_history" => val(block_on(c::file_history(
            arg(a, "repo")?,
            arg(a, "path")?,
            arg(a, "limit")?,
            arg::<Option<String>>(a, "rev").ok().flatten(),
        ))),
        "head_message" => val(block_on(c::head_message(arg(a, "repo")?))),
        "stage" => val(block_on(c::stage(arg(a, "repo")?, arg(a, "paths")?))),
        "unstage" => val(block_on(c::unstage(arg(a, "repo")?, arg(a, "paths")?))),
        "discard" => val(block_on(c::discard(
            arg(a, "repo")?,
            arg(a, "tracked")?,
            arg(a, "untracked")?,
            arg(a, "renames")?,
        ))),
        "discard_all" => val(block_on(c::discard_all(arg(a, "repo")?))),
        "apply_patch" => val(block_on(c::apply_patch(
            arg(a, "repo")?,
            arg(a, "patch")?,
            arg(a, "cached")?,
            arg(a, "reverse")?,
        ))),
        "commit" => val(block_on(c::commit(
            arg(a, "repo")?,
            arg(a, "message")?,
            arg(a, "amend")?,
        ))),
        "ignore_path" => val(block_on(c::ignore_path(
            arg(a, "repo")?,
            arg(a, "pattern")?,
        ))),
        "action" => val(block_on(c::action(arg(a, "repo")?, arg(a, "action")?))),
        "ssh_list" => val(block_on(ssh::ssh_list(arg(a, "refresh")?))),
        "ssh_verify" => val(block_on(ssh::ssh_verify(arg(a, "alias")?))),
        // ssh_add / ssh_fix_key_permissions / ssh_use_port_443 are not exposed: they write the
        // real ~/.ssh (keys, config, modes), which the bridge's --root sandbox cannot confine.
        "ssh_public_key" => val(block_on(ssh::ssh_public_key(arg(a, "alias")?))),
        "ssh_repo_remotes" => val(block_on(ssh::ssh_repo_remotes(arg(a, "repo")?))),
        "ssh_set_remote_host" => val(block_on(ssh::ssh_set_remote_host(
            arg(a, "repo")?,
            arg(a, "remote")?,
            arg(a, "alias")?,
            arg(a, "expected")?,
        ))),
        "initial_path" => Ok(Value::Null),
        _ => Err(format!("command not exposed by the bridge: {cmd}")),
    }
}
