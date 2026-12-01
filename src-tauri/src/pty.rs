//! Integrated terminal: a real PTY (ConPTY on Windows) running the user's shell.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use tauri::ipc::Channel;
use tauri::State;

use crate::env;
use crate::validate as v;

type SharedMaster = Arc<Mutex<Box<dyn MasterPty + Send>>>;

/// One terminal. Commands only touch it briefly under the `sessions` lock (clone a
/// handle, then release); all blocking I/O happens on the session's own threads:
/// - reader: PTY output -> frontend channel
/// - writer: `input` channel -> PTY (a slow/stuck shell never blocks a command)
/// - waiter: waits for the shell to exit, then removes the session and closes the PTY
///   (needed on Windows, where ConPTY output only reaches EOF once the PTY is closed).
///
/// The reader only ends at EOF, i.e. once *every* process holding the terminal is gone,
/// not just the shell: a background job (`sleep 1000 &`, a dev server, ...) keeps it
/// open. So closing a terminal hangs up everything attached to it (`hang_up`), and
/// `closed` stops the reader from forwarding anything once the frontend is done.
struct Session {
    master: SharedMaster,
    input: mpsc::Sender<Vec<u8>>,
    killer: Box<dyn ChildKiller + Send + Sync>,
    /// The shell's pid (= its session / process group id on Unix).
    pid: Option<u32>,
    /// The terminal device (`/dev/ttys003`, `/dev/pts/3`); Unix only.
    #[cfg_attr(windows, allow(dead_code))]
    tty: Option<PathBuf>,
    closed: Arc<AtomicBool>,
    #[cfg_attr(windows, allow(dead_code))]
    reader_done: Arc<AtomicBool>,
}

#[derive(Default)]
pub struct PtyState {
    sessions: Arc<Mutex<HashMap<u32, Session>>>,
    next: AtomicU32,
    /// Reader threads still running (diagnostics / tests).
    readers: Arc<AtomicUsize>,
}

/// Unix: signal every process whose controlling terminal is `tty` (the shell, its
/// jobs, whatever they started; listed with `ps -t`, as `pkill -t` doesn't work on every
/// macOS), and the shell's process group.
#[cfg(unix)]
fn signal_terminal(tty: Option<&Path>, pid: Option<u32>, sig: &str) {
    use std::process::{Command, Stdio};
    let find = |names: &[&'static str]| names.iter().copied().find(|p| Path::new(p).exists());
    let Some(kill) = find(&["/bin/kill", "/usr/bin/kill"]) else {
        return;
    };
    // `ps -t` takes the name without /dev/ (`ttys003`, `pts/3`).
    let name = tty
        .and_then(|t| t.strip_prefix("/dev/").ok())
        .map(|t| t.to_string_lossy().into_owned())
        .filter(|t| !t.is_empty() && !t.starts_with('-'));
    let mut targets: Vec<String> = Vec::new();
    if let (Some(name), Some(ps)) = (name, find(&["/bin/ps", "/usr/bin/ps"])) {
        let me = std::process::id();
        if let Ok(o) = Command::new(ps)
            .args(["-t", &name, "-o", "pid="])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
        {
            targets.extend(
                String::from_utf8_lossy(&o.stdout)
                    .split_whitespace()
                    .filter_map(|p| p.parse::<u32>().ok())
                    .filter(|p| *p > 1 && *p != me)
                    .map(|p| p.to_string()),
            );
        }
    }
    if let Some(pid) = pid.filter(|p| *p > 1) {
        targets.push(format!("-{pid}"));
    }
    if targets.is_empty() {
        return;
    }
    let _ = Command::new(kill)
        .arg(format!("-{sig}"))
        .arg("--")
        .args(&targets)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

/// End everything running in a closed terminal. Unix: SIGHUP (what closing a terminal
/// window sends) to every process on the terminal, and SIGKILL 2 s later if something
/// still holds it open (the reader hasn't reached EOF). While anything holds the
/// terminal, its name and the shell's session id can't be reused, so the delayed signal
/// can't hit an unrelated process. Windows: kill the shell's process tree.
fn hang_up(s: &mut Session) {
    s.closed.store(true, Ordering::SeqCst);
    #[cfg(unix)]
    {
        signal_terminal(s.tty.as_deref(), s.pid, "HUP");
        let _ = s.killer.kill();
        let (tty, pid, done) = (s.tty.clone(), s.pid, s.reader_done.clone());
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(2));
            if !done.load(Ordering::SeqCst) {
                signal_terminal(tty.as_deref(), pid, "KILL");
            }
        });
    }
    #[cfg(windows)]
    {
        // Before TerminateProcess: `taskkill /T` finds the children through the shell.
        if let Some(pid) = s.pid {
            crate::git::kill_tree(pid, true);
        }
        let _ = s.killer.kill();
    }
}

/// Messages on the `pty_spawn` channel (`PtyEvent` in src/api/git.ts). The exit notice
/// is out of band, so no output a program prints can be mistaken for it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum PtyEvent {
    Data { data: String },
    Exit { code: Option<i32> },
}

#[cfg(windows)]
fn windows_dir(var: &str) -> Option<PathBuf> {
    std::env::var_os(var)
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
}

#[cfg(windows)]
fn system32() -> PathBuf {
    windows_dir("SystemRoot")
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"))
        .join("System32")
}

/// PowerShell 7: on PATH (MSI / winget / Store app alias in WindowsApps / dotnet tool),
/// else the usual install locations.
#[cfg(windows)]
fn find_pwsh() -> Option<PathBuf> {
    if let Some(p) = env::find_executable("pwsh.exe") {
        return Some(p);
    }
    let mut candidates = Vec::new();
    for var in ["ProgramFiles", "ProgramW6432", "ProgramFiles(x86)"] {
        if let Some(d) = windows_dir(var) {
            candidates.push(d.join(r"PowerShell\7\pwsh.exe"));
            candidates.push(d.join(r"PowerShell\7-preview\pwsh.exe"));
        }
    }
    if let Some(d) = windows_dir("LOCALAPPDATA") {
        candidates.push(d.join(r"Microsoft\WindowsApps\pwsh.exe"));
        candidates.push(d.join(r"Microsoft\PowerShell\pwsh.exe"));
    }
    if let Some(d) = windows_dir("USERPROFILE") {
        candidates.push(d.join(r".dotnet\tools\pwsh.exe"));
    }
    candidates.into_iter().find(|p| env::is_executable(p))
}

/// Git Bash. Never `System32\bash.exe` / the WindowsApps alias: that is WSL's launcher.
#[cfg(windows)]
fn find_git_bash() -> Option<PathBuf> {
    let sys_root = windows_dir("SystemRoot");
    let on_path = env::shell_path()
        .split(';')
        .map(|d| Path::new(d).join("bash.exe"))
        .filter(|p| {
            let s = p.to_string_lossy().to_ascii_lowercase();
            !s.contains(r"\windowsapps\")
                && !sys_root
                    .as_ref()
                    .is_some_and(|r| s.starts_with(&r.to_string_lossy().to_ascii_lowercase()))
        })
        .find(|p| env::is_executable(p));
    if on_path.is_some() {
        return on_path;
    }
    // <git root>\cmd\git.exe -> <git root>\bin\bash.exe
    let from_git = crate::git::git_path()
        .and_then(|g| g.parent()?.parent().map(|root| root.join(r"bin\bash.exe")));
    let mut candidates: Vec<PathBuf> = from_git.into_iter().collect();
    for var in ["ProgramFiles", "ProgramW6432", "ProgramFiles(x86)"] {
        if let Some(d) = windows_dir(var) {
            candidates.push(d.join(r"Git\bin\bash.exe"));
        }
    }
    if let Some(d) = windows_dir("LOCALAPPDATA") {
        candidates.push(d.join(r"Programs\Git\bin\bash.exe"));
    }
    candidates.into_iter().find(|p| env::is_executable(p))
}

/// Absolute path for a well-known shell name on Windows.
#[cfg(windows)]
fn resolve_known_shell(name: &str) -> Option<PathBuf> {
    let sys = system32();
    let p = match name {
        "pwsh.exe" => return find_pwsh(),
        "bash.exe" => return find_git_bash(),
        "powershell.exe" => sys.join(r"WindowsPowerShell\v1.0\powershell.exe"),
        "cmd.exe" => sys.join("cmd.exe"),
        "wsl.exe" => sys.join("wsl.exe"),
        _ => return None,
    };
    env::is_executable(&p).then_some(p)
}

fn default_shell() -> (String, Vec<String>) {
    #[cfg(windows)]
    {
        let shell = find_pwsh()
            .or_else(|| resolve_known_shell("powershell.exe"))
            .or_else(|| resolve_known_shell("cmd.exe"));
        match shell {
            Some(p) => {
                let is_cmd = p
                    .file_name()
                    .is_some_and(|n| n.eq_ignore_ascii_case("cmd.exe"));
                let args = if is_cmd {
                    vec![]
                } else {
                    vec!["-NoLogo".into()]
                };
                (p.to_string_lossy().into_owned(), args)
            }
            None => (
                system32()
                    .join(r"WindowsPowerShell\v1.0\powershell.exe")
                    .to_string_lossy()
                    .into_owned(),
                vec!["-NoLogo".into()],
            ),
        }
    }
    #[cfg(not(windows))]
    {
        let shell = std::env::var("SHELL")
            .ok()
            .and_then(|s| {
                let p = PathBuf::from(&s);
                if p.is_absolute() {
                    env::is_executable(&p).then_some(p)
                } else {
                    env::find_executable(&s)
                }
            })
            .or_else(|| {
                ["/bin/zsh", "/bin/bash", "/bin/sh"]
                    .iter()
                    .map(PathBuf::from)
                    .find(|p| env::is_executable(p))
            })
            .unwrap_or_else(|| PathBuf::from("/bin/sh"));
        (shell.to_string_lossy().into_owned(), vec!["-l".into()])
    }
}

/// A user-configured shell: an absolute path to an executable, or a bare name that is
/// resolved to an absolute path via the sanitized PATH (on Windows only the well-known
/// shells: powershell.exe, pwsh.exe, cmd.exe, bash.exe = Git Bash, wsl.exe).
fn custom_shell(s: &str) -> Result<(String, Vec<String>), String> {
    let s = s.trim();
    let not_found = || format!("找不到 shell：{s}");
    let p = Path::new(s);
    let program = if p.is_absolute() {
        if !p.is_file() {
            return Err(not_found());
        }
        p.to_path_buf()
    } else if s.contains(['/', '\\']) || s.contains('\0') {
        return Err(not_found());
    } else {
        #[cfg(windows)]
        let found = resolve_known_shell(&s.to_ascii_lowercase());
        #[cfg(not(windows))]
        let found = env::find_executable(s);
        found.ok_or_else(not_found)?
    };
    #[cfg(not(windows))]
    let args = vec!["-l".to_string()];
    #[cfg(windows)]
    let args = vec![];
    Ok((program.to_string_lossy().into_owned(), args))
}

/// Decode as much valid UTF-8 as possible, keeping an incomplete trailing sequence.
fn drain_utf8(pending: &mut Vec<u8>) -> String {
    let mut out = String::new();
    loop {
        match std::str::from_utf8(pending) {
            Ok(s) => {
                out.push_str(s);
                pending.clear();
                return out;
            }
            Err(e) => {
                let valid = e.valid_up_to();
                out.push_str(std::str::from_utf8(&pending[..valid]).unwrap_or_default());
                match e.error_len() {
                    Some(bad) => {
                        out.push('\u{FFFD}');
                        pending.drain(..valid + bad);
                    }
                    None => {
                        pending.drain(..valid);
                        return out;
                    }
                }
            }
        }
    }
}

/// Receives terminal events; returns false once nobody is listening any more.
type Sink = Arc<dyn Fn(PtyEvent) -> bool + Send + Sync>;

impl PtyState {
    fn spawn(&self, cmd: CommandBuilder, cols: u16, rows: u16, sink: Sink) -> Result<u32, String> {
        let pair = native_pty_system()
            .openpty(PtySize {
                rows: rows.max(2),
                cols: cols.max(10),
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| e.to_string())?;
        let mut child = pair.slave.spawn_command(cmd).map_err(|e| e.to_string())?;
        drop(pair.slave);
        let killer = child.clone_killer();
        let pid = child.process_id();
        #[cfg(unix)]
        let tty = pair.master.tty_name();
        #[cfg(not(unix))]
        let tty = None;
        let closed = Arc::new(AtomicBool::new(false));
        let reader_done = Arc::new(AtomicBool::new(false));
        let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
        let mut writer = pair.master.take_writer().map_err(|e| e.to_string())?;

        // Reader thread.
        let (reader_done_tx, reader_done_rx) = mpsc::channel::<()>();
        {
            let sink = sink.clone();
            let (closed, done, readers) =
                (closed.clone(), reader_done.clone(), self.readers.clone());
            readers.fetch_add(1, Ordering::SeqCst);
            std::thread::spawn(move || {
                let mut buf = [0u8; 16384];
                let mut pending = Vec::new();
                loop {
                    match reader.read(&mut buf) {
                        Ok(0) | Err(_) => break,
                        // Closed: nobody listens any more. Keep draining until EOF
                        // (that also keeps the terminal name reserved until everything
                        // on it is gone, see `hang_up`), but forward nothing.
                        Ok(_) if closed.load(Ordering::SeqCst) => pending.clear(),
                        Ok(n) => {
                            pending.extend_from_slice(&buf[..n]);
                            let s = drain_utf8(&mut pending);
                            if !s.is_empty() && !sink(PtyEvent::Data { data: s }) {
                                break;
                            }
                        }
                    }
                }
                done.store(true, Ordering::SeqCst);
                readers.fetch_sub(1, Ordering::SeqCst);
                let _ = reader_done_tx.send(());
            });
        }

        // Writer thread: ends when the session (and with it the sender) is dropped.
        let (input, input_rx) = mpsc::channel::<Vec<u8>>();
        std::thread::spawn(move || {
            for data in input_rx {
                if writer
                    .write_all(&data)
                    .and_then(|_| writer.flush())
                    .is_err()
                {
                    break;
                }
            }
        });

        // Register before starting the waiter so it always finds the session to remove.
        let id = self.next.fetch_add(1, Ordering::SeqCst) + 1;
        let master: SharedMaster = Arc::new(Mutex::new(pair.master));
        self.sessions.lock().map_err(|e| e.to_string())?.insert(
            id,
            Session {
                master,
                input,
                killer,
                pid,
                tty,
                closed: closed.clone(),
                reader_done,
            },
        );

        // Waiter thread.
        let sessions = self.sessions.clone();
        std::thread::spawn(move || {
            let code = child.wait().ok().map(|s| s.exit_code() as i32);
            // Remove under the lock, drop outside it: closing a ConPTY can block briefly.
            let session = sessions.lock().ok().and_then(|mut m| m.remove(&id));
            drop(session);
            // Let the reader deliver the remaining output first (it normally hits EOF
            // now); don't wait forever if something else still holds the PTY open (e.g.
            // a background job). Only the waiter sends `Exit`, so it is sent exactly once.
            let _ = reader_done_rx.recv_timeout(Duration::from_secs(2));
            // Nothing after Exit.
            closed.store(true, Ordering::SeqCst);
            sink(PtyEvent::Exit { code });
        });
        Ok(id)
    }

    fn write(&self, id: u32, data: Vec<u8>) -> Result<(), String> {
        let input = {
            let map = self.sessions.lock().map_err(|e| e.to_string())?;
            map.get(&id).ok_or("terminal not found")?.input.clone()
        };
        input.send(data).map_err(|_| "terminal closed".to_string())
    }

    fn resize(&self, id: u32, cols: u16, rows: u16) -> Result<(), String> {
        let master = {
            let map = self.sessions.lock().map_err(|e| e.to_string())?;
            map.get(&id).ok_or("terminal not found")?.master.clone()
        };
        let master = master.lock().map_err(|e| e.to_string())?;
        master
            .resize(PtySize {
                rows: rows.max(2),
                cols: cols.max(10),
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| e.to_string())
    }

    fn kill(&self, id: u32) -> Result<(), String> {
        // Remove under the lock; kill and drop (closing the PTY) outside it.
        let session = self.sessions.lock().map_err(|e| e.to_string())?.remove(&id);
        if let Some(mut s) = session {
            hang_up(&mut s);
        }
        Ok(())
    }

    pub(crate) fn kill_all(&self) -> Result<u32, String> {
        let sessions: Vec<Session> = {
            let mut map = self.sessions.lock().map_err(|e| e.to_string())?;
            map.drain().map(|(_, s)| s).collect()
        };
        let n = sessions.len() as u32;
        for mut s in sessions {
            hang_up(&mut s);
        }
        Ok(n)
    }

    // Only the unix-only session tests use it.
    #[cfg(all(test, unix))]
    fn contains(&self, id: u32) -> bool {
        self.sessions.lock().unwrap().contains_key(&id)
    }
}

#[tauri::command(async)]
pub fn pty_spawn(
    state: State<'_, PtyState>,
    cwd: String,
    cols: u16,
    rows: u16,
    shell: Option<String>,
    on_data: Channel<PtyEvent>,
) -> Result<u32, String> {
    let cwd = v::dir(&cwd)?;
    let (program, args) = match shell.as_deref().filter(|s| !s.trim().is_empty()) {
        Some(s) => custom_shell(s)?,
        None => default_shell(),
    };
    let mut cmd = CommandBuilder::new(&program);
    cmd.args(&args);
    cmd.cwd(&cwd);
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("TERM_PROGRAM", "GitDiff");
    // A GIT_DIR / GIT_WORK_TREE from whoever launched us would point every git the
    // user types at another repository.
    for k in crate::git::REPO_LOCATION_ENV {
        cmd.env_remove(k);
    }
    #[cfg(not(windows))]
    if std::env::var("LANG").map(|l| l.is_empty()).unwrap_or(true) {
        cmd.env("LANG", "en_US.UTF-8");
    }
    let sink: Sink = Arc::new(move |e: PtyEvent| on_data.send(e).is_ok());
    state.spawn(cmd, cols, rows, sink)
}

// `pty_write` / `pty_resize` stay synchronous on purpose: they never block (a short
// map lookup + channel send / resize ioctl) and running them in IPC order guarantees
// keystrokes reach the shell in the order they were typed, which concurrently
// scheduled async commands would not.
#[tauri::command]
pub fn pty_write(state: State<'_, PtyState>, id: u32, data: String) -> Result<(), String> {
    state.write(id, data.into_bytes())
}

#[tauri::command]
pub fn pty_resize(state: State<'_, PtyState>, id: u32, cols: u16, rows: u16) -> Result<(), String> {
    state.resize(id, cols, rows)
}

#[tauri::command(async)]
pub fn pty_kill(state: State<'_, PtyState>, id: u32) -> Result<(), String> {
    state.kill(id)
}

/// Kill every terminal session. The frontend calls this on page load: a webview reload
/// loses the ids of the shells that are still running.
#[tauri::command(async)]
pub fn pty_kill_all(state: State<'_, PtyState>) -> Result<(), String> {
    state.kill_all().map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Collects events until `Exit`; returns (concatenated output, exit events, code).
    #[cfg(unix)]
    fn collect(rx: &mpsc::Receiver<PtyEvent>) -> (String, usize, Option<i32>) {
        let mut out = String::new();
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        loop {
            let left = deadline.saturating_duration_since(std::time::Instant::now());
            match rx.recv_timeout(left).expect("exit event") {
                PtyEvent::Data { data } => out.push_str(&data),
                PtyEvent::Exit { code } => {
                    // Nothing else may follow except (late) data; no second Exit.
                    let extra = rx
                        .recv_timeout(Duration::from_millis(300))
                        .ok()
                        .filter(|e| matches!(e, PtyEvent::Exit { .. }))
                        .map_or(0, |_| 1);
                    return (out, 1 + extra, code);
                }
            }
        }
    }

    /// Shell exits on its own: output arrives, a single out-of-band Exit with the exit
    /// code is sent, and the session is removed from the map. Printing the old in-band
    /// marker text doesn't end anything.
    #[cfg(unix)]
    #[test]
    fn session_ends_when_process_exits() {
        let state = PtyState::default();
        let (tx, rx) = mpsc::channel::<PtyEvent>();
        let sink: Sink = Arc::new(move |e| tx.send(e).is_ok());
        let mut cmd = CommandBuilder::new("/bin/sh");
        cmd.args([
            "-c",
            "echo '[进程已退出]'; read line; echo got:$line; exit 3",
        ]);
        let id = state.spawn(cmd, 80, 24, sink).unwrap();
        assert!(state.contains(id));
        state.write(id, b"hello\n".to_vec()).unwrap();
        let (out, exits, code) = collect(&rx);
        assert!(out.contains("got:hello"), "{out}");
        assert_eq!(exits, 1);
        assert_eq!(code, Some(3));
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while state.contains(id) && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(!state.contains(id), "session removed after exit");
        assert!(state.write(id, b"x".to_vec()).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn kill_removes_session() {
        let state = PtyState::default();
        let (tx, rx) = mpsc::channel::<PtyEvent>();
        let sink: Sink = Arc::new(move |e| tx.send(e).is_ok());
        let mut cmd = CommandBuilder::new("/bin/sh");
        cmd.args(["-c", "sleep 30"]);
        let id = state.spawn(cmd, 80, 24, sink).unwrap();
        state.kill(id).unwrap();
        assert!(!state.contains(id));
        let (_, exits, _) = collect(&rx);
        assert_eq!(exits, 1);
    }

    #[cfg(unix)]
    #[test]
    fn kill_all_ends_every_session() {
        let state = PtyState::default();
        let mut rxs = Vec::new();
        let mut ids = Vec::new();
        for _ in 0..3 {
            let (tx, rx) = mpsc::channel::<PtyEvent>();
            let sink: Sink = Arc::new(move |e| tx.send(e).is_ok());
            let mut cmd = CommandBuilder::new("/bin/sh");
            cmd.args(["-c", "sleep 30"]);
            ids.push(state.spawn(cmd, 80, 24, sink).unwrap());
            rxs.push(rx);
        }
        assert_eq!(state.kill_all().unwrap(), 3);
        assert!(ids.iter().all(|id| !state.contains(*id)));
        for rx in &rxs {
            assert_eq!(collect(rx).1, 1);
        }
        assert_eq!(state.kill_all().unwrap(), 0);
    }

    /// Closing a terminal ends everything on it, including a background job that
    /// ignores SIGHUP and keeps the terminal open: the reader thread ends (no thread or
    /// PTY leak) and nothing is forwarded after the close.
    #[cfg(unix)]
    #[test]
    fn kill_ends_background_jobs_and_reader() {
        let state = PtyState::default();
        let (tx, rx) = mpsc::channel::<PtyEvent>();
        let sink: Sink = Arc::new(move |e| tx.send(e).is_ok());
        let mut cmd = CommandBuilder::new("/bin/sh");
        // The job ignores SIGHUP (inherited across exec) and prints every 100 ms.
        cmd.args([
            "-c",
            "trap '' HUP; (while :; do echo tick; sleep 0.1; done) & echo ready; sleep 1000",
        ]);
        let id = state.spawn(cmd, 80, 24, sink).unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        let mut out = String::new();
        while !out.contains("tick") {
            let left = deadline.saturating_duration_since(std::time::Instant::now());
            if let PtyEvent::Data { data } = rx.recv_timeout(left).expect("output") {
                out.push_str(&data);
            }
        }
        assert_eq!(state.readers.load(Ordering::SeqCst), 1);
        state.kill(id).unwrap();
        // Up to the Exit event late data may still arrive; nothing after it.
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        loop {
            let left = deadline.saturating_duration_since(std::time::Instant::now());
            if let PtyEvent::Exit { .. } = rx.recv_timeout(left).expect("exit") {
                break;
            }
        }
        let deadline = std::time::Instant::now() + Duration::from_secs(8);
        while state.readers.load(Ordering::SeqCst) > 0 && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert_eq!(
            state.readers.load(Ordering::SeqCst),
            0,
            "reader thread ended"
        );
        assert!(
            rx.recv_timeout(Duration::from_millis(500)).is_err(),
            "nothing after close"
        );
    }

    #[test]
    fn events_serialize_like_the_ts_contract() {
        let data = serde_json::to_value(PtyEvent::Data { data: "hi".into() }).unwrap();
        assert_eq!(data, serde_json::json!({"type": "data", "data": "hi"}));
        let exit = serde_json::to_value(PtyEvent::Exit { code: Some(0) }).unwrap();
        assert_eq!(exit, serde_json::json!({"type": "exit", "code": 0}));
        let exit = serde_json::to_value(PtyEvent::Exit { code: None }).unwrap();
        assert_eq!(exit, serde_json::json!({"type": "exit", "code": null}));
    }

    #[cfg(unix)]
    #[test]
    fn shells_resolve_to_absolute_paths() {
        let (sh, args) = default_shell();
        assert!(Path::new(&sh).is_absolute(), "{sh}");
        assert_eq!(args, vec!["-l"]);
        let (sh, _) = custom_shell("sh").unwrap();
        assert!(Path::new(&sh).is_absolute(), "{sh}");
        assert!(custom_shell("/bin/sh").is_ok());
        assert!(custom_shell("./sh").is_err());
        assert!(custom_shell("bin/sh").is_err());
        assert!(custom_shell("no-such-shell-xyz").is_err());
    }

    #[test]
    fn keeps_partial_utf8() {
        let bytes = "你好".as_bytes();
        let mut pending = bytes[..4].to_vec();
        assert_eq!(drain_utf8(&mut pending), "你");
        assert_eq!(pending.len(), 1);
        pending.extend_from_slice(&bytes[4..]);
        assert_eq!(drain_utf8(&mut pending), "好");
        assert!(pending.is_empty());
    }
}
