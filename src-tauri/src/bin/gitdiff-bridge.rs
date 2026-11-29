//! Dev-only HTTP bridge for browser-based E2E testing (cargo feature "bridge").
//!
//!   cargo run --features bridge --bin gitdiff-bridge -- --root /path/to/test/repos
//!
//! Listens on 127.0.0.1:17420 (override with GITDIFF_BRIDGE_PORT) and serves
//! `POST /invoke {"cmd": "...", "args": {...}}` -> `{"ok": true, "value": ...}` or
//! `{"ok": false, "error": "..."}`, running the same `commands::*` code as the app.
//! Every repository / path argument must resolve inside `--root` (or
//! GITDIFF_BRIDGE_ROOT), so a test run can never touch other repositories. Only
//! requests from a localhost origin (the vite dev server) are accepted.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{json, Value};

const MAX_HEADER: usize = 64 * 1024;
const MAX_BODY: usize = 64 * 1024 * 1024;

struct Config {
    root: PathBuf,
    port: u16,
}

fn main() {
    let mut root: Option<String> = std::env::var("GITDIFF_BRIDGE_ROOT").ok();
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        if a == "--root" {
            root = args.next();
        }
    }
    let Some(root) = root.filter(|r| !r.is_empty()) else {
        eprintln!("usage: gitdiff-bridge --root <dir>   (or set GITDIFF_BRIDGE_ROOT)");
        std::process::exit(2);
    };
    let root = match std::fs::canonicalize(&root) {
        Ok(p) if p.is_dir() => p,
        _ => {
            eprintln!("--root must be an existing directory: {root}");
            std::process::exit(2);
        }
    };
    let port = std::env::var("GITDIFF_BRIDGE_PORT")
        .ok()
        .and_then(|p| p.parse().ok())
        .unwrap_or(17420);
    let listener = TcpListener::bind(("127.0.0.1", port)).unwrap_or_else(|e| {
        eprintln!("cannot bind 127.0.0.1:{port}: {e}");
        std::process::exit(1);
    });
    eprintln!(
        "gitdiff-bridge listening on http://127.0.0.1:{port} (root: {})",
        root.display()
    );
    let cfg = Arc::new(Config { root, port });
    for stream in listener.incoming().flatten() {
        let cfg = cfg.clone();
        std::thread::spawn(move || {
            if let Err(e) = handle(stream, &cfg) {
                eprintln!("connection error: {e}");
            }
        });
    }
}

struct Request {
    method: String,
    path: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl Request {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
}

fn read_request(stream: &TcpStream) -> Result<Request, String> {
    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    reader.read_line(&mut line).map_err(|e| e.to_string())?;
    let mut parts = line.split_whitespace();
    let method = parts.next().unwrap_or_default().to_string();
    let path = parts.next().unwrap_or_default().to_string();
    let mut headers = Vec::new();
    let mut total = line.len();
    loop {
        let mut h = String::new();
        let n = reader.read_line(&mut h).map_err(|e| e.to_string())?;
        total += n;
        if n == 0 || total > MAX_HEADER {
            return Err("bad request headers".into());
        }
        let h = h.trim_end_matches(['\r', '\n']);
        if h.is_empty() {
            break;
        }
        if let Some((k, v)) = h.split_once(':') {
            headers.push((k.trim().to_string(), v.trim().to_string()));
        }
    }
    let len: usize = headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("content-length"))
        .and_then(|(_, v)| v.parse().ok())
        .unwrap_or(0);
    if len > MAX_BODY {
        return Err("body too large".into());
    }
    let mut body = vec![0u8; len];
    reader.read_exact(&mut body).map_err(|e| e.to_string())?;
    Ok(Request {
        method,
        path,
        headers,
        body,
    })
}

/// Only the vite dev server (any localhost port) may call the bridge.
fn origin_allowed(origin: &str) -> bool {
    ["http://localhost:", "http://127.0.0.1:"].iter().any(|p| {
        origin
            .strip_prefix(p)
            .is_some_and(|port| !port.is_empty() && port.chars().all(|c| c.is_ascii_digit()))
    })
}

fn respond(
    mut stream: &TcpStream,
    status: &str,
    origin: Option<&str>,
    body: &str,
) -> std::io::Result<()> {
    let mut head = format!(
        "HTTP/1.1 {status}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n",
        body.len()
    );
    if let Some(o) = origin {
        head.push_str(&format!(
            "Access-Control-Allow-Origin: {o}\r\nVary: Origin\r\nAccess-Control-Allow-Methods: POST, OPTIONS\r\nAccess-Control-Allow-Headers: content-type\r\nAccess-Control-Max-Age: 600\r\n"
        ));
    }
    head.push_str("\r\n");
    stream.write_all(head.as_bytes())?;
    stream.write_all(body.as_bytes())?;
    stream.flush()
}

fn handle(stream: TcpStream, cfg: &Config) -> Result<(), String> {
    let req = read_request(&stream)?;
    let io = |e: std::io::Error| e.to_string();
    // Host check guards against DNS rebinding.
    let host_ok = req.header("host").is_some_and(|h| {
        h == format!("127.0.0.1:{}", cfg.port) || h == format!("localhost:{}", cfg.port)
    });
    let origin = req.header("origin").filter(|o| origin_allowed(o));
    if !host_ok || (req.header("origin").is_some() && origin.is_none()) {
        return respond(
            &stream,
            "403 Forbidden",
            None,
            r#"{"ok":false,"error":"forbidden"}"#,
        )
        .map_err(io);
    }
    match (req.method.as_str(), req.path.as_str()) {
        ("OPTIONS", "/invoke") => respond(&stream, "204 No Content", origin, "").map_err(io),
        ("POST", "/invoke") => {
            let out = match serde_json::from_slice::<Value>(&req.body) {
                Ok(v) => {
                    let cmd = v
                        .get("cmd")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string();
                    let args = v.get("args").cloned().unwrap_or(Value::Null);
                    let res = check_paths(&cmd, &args, &cfg.root)
                        .and_then(|_| gitdiff_lib::bridge::dispatch(&cmd, &args));
                    if let Err(e) = &res {
                        eprintln!("{cmd}: error: {}", e.lines().next().unwrap_or_default());
                    }
                    match res {
                        Ok(value) => json!({ "ok": true, "value": value }),
                        Err(error) => json!({ "ok": false, "error": error }),
                    }
                }
                Err(e) => json!({ "ok": false, "error": format!("bad json: {e}") }),
            };
            respond(&stream, "200 OK", origin, &out.to_string()).map_err(io)
        }
        _ => respond(
            &stream,
            "404 Not Found",
            origin,
            r#"{"ok":false,"error":"not found"}"#,
        )
        .map_err(io),
    }
}

/// Every absolute directory argument must resolve inside the sandbox root.
fn check_paths(cmd: &str, args: &Value, root: &Path) -> Result<(), String> {
    let mut keys = vec!["repo", "parent"];
    if matches!(cmd, "resolve_repo" | "init_repo") {
        keys.push("path");
    }
    for k in keys {
        let Some(p) = args.get(k).and_then(Value::as_str) else {
            continue;
        };
        let canon = std::fs::canonicalize(p).map_err(|e| format!("{p}: {e}"))?;
        if !canon.starts_with(root) {
            return Err(format!(
                "bridge: {p} is outside the sandbox root {}",
                root.display()
            ));
        }
    }
    Ok(())
}
