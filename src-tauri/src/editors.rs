//! "Open in editor / IDE": detect installed editors and IDEs from a built-in catalog and
//! launch them on a repository (or a file in it, optionally at a line).
//!
//! Nothing here ever goes through a shell: every launch is a program plus an argv. The
//! repository is validated with `validate::dir`, files with `validate::rel_file_path` and
//! are resolved through symlinks, and must stay inside the repository.
//!
//! Detection is platform-specific but all of it is compiled (and linted) everywhere; only
//! the dispatch in `detect` picks the platform at run time:
//! - macOS: `.app` bundles by bundle id (Spotlight via `mdfind`, plus a scan of the usual
//!   Applications folders, which also works when Spotlight indexing is off).
//! - Windows: known install dirs, JetBrains install dirs, registry (App Paths, Uninstall
//!   entries) via `reg query`, launchers on PATH and JetBrains Toolbox scripts.
//! - Linux / other: executables on PATH.

use std::ffi::OsString;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{mpsc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::validate as v;

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

/// How an editor takes its arguments (and which `kind` the frontend sees).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Style {
    /// VS Code family: `code <repo> -g <file>:<line>`.
    Vscode,
    /// JetBrains IDEs (and Android Studio): `<ide> <repo> --line <n> <file>`.
    Jetbrains,
    /// `zed <repo> <file>:<line>`.
    Zed,
    /// `subl <repo> <file>:<line>`.
    Sublime,
    /// `xed --line <n> <file>` / `xed <repo>`.
    Xcode,
    /// `devenv <repo>` / `devenv /edit <file>` (no line).
    VisualStudio,
}

impl Style {
    fn kind(self) -> &'static str {
        match self {
            Style::Vscode => "vscode",
            Style::Jetbrains => "jetbrains",
            Style::Zed => "zed",
            Style::Sublime => "sublime",
            Style::Xcode => "xcode",
            Style::VisualStudio => "other",
        }
    }
}

/// JetBrains install layout on Windows.
#[derive(Debug)]
struct Jb {
    /// Install dir names: exactly one of these, or one followed by ` <version>`
    /// (`GoLand`, `GoLand 2024.3`, but not `IntelliJ IDEA Community Edition` for `IntelliJ IDEA`).
    dirs: &'static [&'static str],
    /// `bin\<exe>` inside the install dir.
    exe: &'static str,
    /// JetBrains Toolbox shell scripts (`%LOCALAPPDATA%\JetBrains\Toolbox\scripts\<name>.cmd`).
    scripts: &'static [&'static str],
}

#[derive(Debug)]
struct Entry {
    /// Stable id shared with the frontend (`src/api/editors.ts`).
    id: &'static str,
    name: &'static str,
    style: Style,
    /// macOS bundle identifiers, preferred first (release before preview / EAP).
    mac_ids: &'static [&'static str],
    /// macOS: command-line launchers inside the bundle, relative to `<App>.app/Contents`.
    /// The first executable one is used; without one the app gets documents only (no line).
    mac_cli: &'static [&'static str],
    /// Windows: (environment variable naming a base dir, `\`-separated path below it).
    win_known: &'static [(&'static str, &'static str)],
    /// Windows: executable file names, matched in registry install locations / PATH.
    win_exes: &'static [&'static str],
    /// Windows: launchers on PATH (`code.cmd` lives in `<install>\bin`).
    win_path: &'static [&'static str],
    jb: Option<Jb>,
    /// Linux / other Unix: executables looked up on PATH.
    unix_bins: &'static [&'static str],
}

const BASE: Entry = Entry {
    id: "",
    name: "",
    style: Style::Vscode,
    mac_ids: &[],
    mac_cli: &[],
    win_known: &[],
    win_exes: &[],
    win_path: &[],
    jb: None,
    unix_bins: &[],
};

/// Installed editors are listed in this order.
static CATALOG: &[Entry] = &[
    Entry {
        id: "vscode",
        name: "Visual Studio Code",
        mac_ids: &["com.microsoft.VSCode"],
        mac_cli: &["Resources/app/bin/code"],
        win_known: &[
            ("LOCALAPPDATA", r"Programs\Microsoft VS Code\Code.exe"),
            ("ProgramFiles", r"Microsoft VS Code\Code.exe"),
        ],
        win_exes: &["Code.exe"],
        win_path: &["code.cmd"],
        unix_bins: &["code"],
        ..BASE
    },
    Entry {
        id: "cursor",
        name: "Cursor",
        mac_ids: &["com.todesktop.230313mzl4w4u92"],
        mac_cli: &["Resources/app/bin/cursor", "Resources/app/bin/code"],
        win_known: &[
            ("LOCALAPPDATA", r"Programs\cursor\Cursor.exe"),
            ("ProgramFiles", r"Cursor\Cursor.exe"),
        ],
        win_exes: &["Cursor.exe"],
        win_path: &["cursor.cmd"],
        unix_bins: &["cursor"],
        ..BASE
    },
    Entry {
        id: "windsurf",
        name: "Windsurf",
        mac_ids: &["com.exafunction.windsurf"],
        mac_cli: &["Resources/app/bin/windsurf", "Resources/app/bin/code"],
        win_known: &[
            ("LOCALAPPDATA", r"Programs\Windsurf\Windsurf.exe"),
            ("ProgramFiles", r"Windsurf\Windsurf.exe"),
        ],
        win_exes: &["Windsurf.exe"],
        win_path: &["windsurf.cmd"],
        unix_bins: &["windsurf"],
        ..BASE
    },
    Entry {
        id: "zed",
        name: "Zed",
        style: Style::Zed,
        mac_ids: &["dev.zed.Zed", "dev.zed.Zed-Preview"],
        mac_cli: &["MacOS/cli"],
        win_known: &[("LOCALAPPDATA", r"Programs\Zed\Zed.exe")],
        win_exes: &["Zed.exe"],
        win_path: &["zed.exe"],
        unix_bins: &["zed", "zeditor"],
        ..BASE
    },
    Entry {
        id: "sublime",
        name: "Sublime Text",
        style: Style::Sublime,
        mac_ids: &["com.sublimetext.4", "com.sublimetext.3"],
        mac_cli: &["SharedSupport/bin/subl"],
        win_known: &[
            ("ProgramFiles", r"Sublime Text\subl.exe"),
            ("ProgramFiles", r"Sublime Text 3\subl.exe"),
        ],
        win_exes: &["subl.exe", "sublime_text.exe"],
        win_path: &["subl.exe"],
        unix_bins: &["subl"],
        ..BASE
    },
    Entry {
        id: "vscodium",
        name: "VSCodium",
        mac_ids: &["com.vscodium", "com.vscodium.VSCodiumInsiders"],
        mac_cli: &[
            "Resources/app/bin/codium",
            "Resources/app/bin/codium-insiders",
        ],
        win_known: &[
            ("LOCALAPPDATA", r"Programs\VSCodium\VSCodium.exe"),
            ("ProgramFiles", r"VSCodium\VSCodium.exe"),
        ],
        win_exes: &["VSCodium.exe"],
        win_path: &["codium.cmd"],
        unix_bins: &["codium"],
        ..BASE
    },
    Entry {
        id: "vscode-insiders",
        name: "Visual Studio Code - Insiders",
        mac_ids: &["com.microsoft.VSCodeInsiders"],
        mac_cli: &["Resources/app/bin/code-insiders", "Resources/app/bin/code"],
        win_known: &[
            (
                "LOCALAPPDATA",
                r"Programs\Microsoft VS Code Insiders\Code - Insiders.exe",
            ),
            (
                "ProgramFiles",
                r"Microsoft VS Code Insiders\Code - Insiders.exe",
            ),
        ],
        win_exes: &["Code - Insiders.exe"],
        win_path: &["code-insiders.cmd"],
        unix_bins: &["code-insiders"],
        ..BASE
    },
    Entry {
        id: "idea",
        name: "IntelliJ IDEA",
        style: Style::Jetbrains,
        mac_ids: &["com.jetbrains.intellij", "com.jetbrains.intellij-EAP"],
        jb: Some(Jb {
            dirs: &["IntelliJ IDEA", "IntelliJ IDEA Ultimate"],
            exe: "idea64.exe",
            scripts: &["idea", "idea-ultimate"],
        }),
        unix_bins: &["idea", "intellij-idea-ultimate"],
        ..BASE
    },
    Entry {
        id: "idea-ce",
        name: "IntelliJ IDEA Community Edition",
        style: Style::Jetbrains,
        mac_ids: &["com.jetbrains.intellij.ce"],
        jb: Some(Jb {
            dirs: &["IntelliJ IDEA Community Edition", "IntelliJ IDEA Community"],
            exe: "idea64.exe",
            scripts: &["idea-ce", "idea-community"],
        }),
        unix_bins: &["idea-community", "intellij-idea-community"],
        ..BASE
    },
    Entry {
        id: "goland",
        name: "GoLand",
        style: Style::Jetbrains,
        mac_ids: &["com.jetbrains.goland", "com.jetbrains.goland-EAP"],
        jb: Some(Jb {
            dirs: &["GoLand"],
            exe: "goland64.exe",
            scripts: &["goland"],
        }),
        unix_bins: &["goland"],
        ..BASE
    },
    Entry {
        id: "pycharm",
        name: "PyCharm",
        style: Style::Jetbrains,
        mac_ids: &["com.jetbrains.pycharm", "com.jetbrains.pycharm-EAP"],
        jb: Some(Jb {
            dirs: &[
                "PyCharm",
                "PyCharm Professional",
                "PyCharm Professional Edition",
            ],
            exe: "pycharm64.exe",
            scripts: &["pycharm", "pycharm-professional"],
        }),
        unix_bins: &["pycharm", "pycharm-professional"],
        ..BASE
    },
    Entry {
        id: "pycharm-ce",
        name: "PyCharm Community Edition",
        style: Style::Jetbrains,
        mac_ids: &["com.jetbrains.pycharm.ce"],
        jb: Some(Jb {
            dirs: &["PyCharm Community Edition", "PyCharm Community"],
            exe: "pycharm64.exe",
            scripts: &["pycharm-ce", "pycharm-community"],
        }),
        unix_bins: &["pycharm-community"],
        ..BASE
    },
    Entry {
        id: "webstorm",
        name: "WebStorm",
        style: Style::Jetbrains,
        mac_ids: &["com.jetbrains.WebStorm", "com.jetbrains.WebStorm-EAP"],
        jb: Some(Jb {
            dirs: &["WebStorm"],
            exe: "webstorm64.exe",
            scripts: &["webstorm"],
        }),
        unix_bins: &["webstorm"],
        ..BASE
    },
    Entry {
        id: "rustrover",
        name: "RustRover",
        style: Style::Jetbrains,
        mac_ids: &["com.jetbrains.rustrover", "com.jetbrains.rustrover-EAP"],
        jb: Some(Jb {
            dirs: &["RustRover"],
            exe: "rustrover64.exe",
            scripts: &["rustrover"],
        }),
        unix_bins: &["rustrover"],
        ..BASE
    },
    Entry {
        id: "clion",
        name: "CLion",
        style: Style::Jetbrains,
        mac_ids: &["com.jetbrains.CLion", "com.jetbrains.CLion-EAP"],
        jb: Some(Jb {
            dirs: &["CLion"],
            exe: "clion64.exe",
            scripts: &["clion"],
        }),
        unix_bins: &["clion"],
        ..BASE
    },
    Entry {
        id: "phpstorm",
        name: "PhpStorm",
        style: Style::Jetbrains,
        mac_ids: &["com.jetbrains.PhpStorm", "com.jetbrains.PhpStorm-EAP"],
        jb: Some(Jb {
            dirs: &["PhpStorm"],
            exe: "phpstorm64.exe",
            scripts: &["phpstorm"],
        }),
        unix_bins: &["phpstorm"],
        ..BASE
    },
    Entry {
        id: "rider",
        name: "Rider",
        style: Style::Jetbrains,
        mac_ids: &["com.jetbrains.rider", "com.jetbrains.rider-EAP"],
        jb: Some(Jb {
            dirs: &["JetBrains Rider", "Rider"],
            exe: "rider64.exe",
            scripts: &["rider"],
        }),
        unix_bins: &["rider"],
        ..BASE
    },
    Entry {
        id: "datagrip",
        name: "DataGrip",
        style: Style::Jetbrains,
        mac_ids: &["com.jetbrains.datagrip", "com.jetbrains.datagrip-EAP"],
        jb: Some(Jb {
            dirs: &["DataGrip"],
            exe: "datagrip64.exe",
            scripts: &["datagrip"],
        }),
        unix_bins: &["datagrip"],
        ..BASE
    },
    Entry {
        id: "android-studio",
        name: "Android Studio",
        style: Style::Jetbrains,
        mac_ids: &["com.google.android.studio", "com.google.android.studio-EAP"],
        win_known: &[
            ("ProgramFiles", r"Android\Android Studio\bin\studio64.exe"),
            ("LOCALAPPDATA", r"Programs\Android Studio\bin\studio64.exe"),
        ],
        jb: Some(Jb {
            dirs: &["Android Studio"],
            exe: "studio64.exe",
            scripts: &["studio"],
        }),
        unix_bins: &["android-studio"],
        ..BASE
    },
    Entry {
        id: "xcode",
        name: "Xcode",
        style: Style::Xcode,
        mac_ids: &["com.apple.dt.Xcode"],
        mac_cli: &["Developer/usr/bin/xed"],
        ..BASE
    },
    Entry {
        id: "visual-studio",
        name: "Visual Studio",
        style: Style::VisualStudio,
        ..BASE
    },
];

fn entry(id: &str) -> Option<&'static Entry> {
    CATALOG.iter().find(|e| e.id == id)
}

// ---------------------------------------------------------------------------
// Detection result + cache
// ---------------------------------------------------------------------------

/// How a detected editor is started.
#[derive(Clone, Debug, PartialEq, Eq)]
enum Launcher {
    /// Run this executable (CLI inside a bundle, `.exe`, `.cmd` launcher) directly.
    Exe(PathBuf),
    /// macOS: `open -n -a <app> --args …` (JetBrains: the new process hands over to a
    /// running instance; this is what JetBrains' own launcher scripts do).
    MacNewInstance(PathBuf),
    /// macOS: `open -a <app> <paths…>`: documents only, no line.
    MacDocuments(PathBuf),
}

#[derive(Clone, Debug)]
struct Found {
    entry: &'static Entry,
    /// `.app` bundle on macOS, executable / launcher elsewhere.
    path: PathBuf,
    launcher: Launcher,
}

impl Found {
    fn supports_line(&self) -> bool {
        self.entry.style != Style::VisualStudio
            && !matches!(self.launcher, Launcher::MacDocuments(_))
    }

    fn info(&self) -> EditorInfo {
        EditorInfo {
            id: self.entry.id,
            name: self.entry.name,
            kind: self.entry.style.kind(),
            path: self.path.to_string_lossy().into_owned(),
            supports_line: self.supports_line(),
        }
    }
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct EditorInfo {
    id: &'static str,
    name: &'static str,
    kind: &'static str,
    path: String,
    supports_line: bool,
}

static CACHE: Mutex<Option<Vec<Found>>> = Mutex::new(None);

/// Detected editors (cached; `refresh` rescans).
fn installed(refresh: bool) -> Vec<Found> {
    let mut cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if refresh || cache.is_none() {
        *cache = Some(detect());
    }
    cache.clone().unwrap_or_default()
}

fn detect() -> Vec<Found> {
    if cfg!(target_os = "macos") {
        detect_macos()
    } else if cfg!(windows) {
        detect_windows()
    } else {
        detect_unix_path()
    }
}

// ---------------------------------------------------------------------------
// Detection: macOS
// ---------------------------------------------------------------------------

fn is_catalog_mac_id(id: &str) -> bool {
    CATALOG
        .iter()
        .flat_map(|e| e.mac_ids)
        .any(|m| m.eq_ignore_ascii_case(id))
}

fn detect_macos() -> Vec<Found> {
    let mut apps: Vec<(String, PathBuf)> = Vec::new();
    let mut roots: Vec<(PathBuf, usize)> = vec![(PathBuf::from("/Applications"), 1)];
    if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
        // Depth 1 covers `Applications/JetBrains Toolbox/*.app`.
        roots.push((home.join("Applications"), 1));
        // JetBrains Toolbox 1.x: apps/<IDE>/ch-0/<build>/<IDE>.app
        roots.push((
            home.join("Library/Application Support/JetBrains/Toolbox/apps"),
            4,
        ));
    }
    for (root, depth) in &roots {
        scan_apps(root, *depth, &mut apps);
    }
    for p in mdfind_apps() {
        if apps.iter().any(|(_, q)| *q == p) {
            continue;
        }
        if let Some(id) = bundle_id(&p).filter(|id| is_catalog_mac_id(id)) {
            apps.push((id, p));
        }
    }
    CATALOG
        .iter()
        .filter_map(|e| {
            let app = e.mac_ids.iter().find_map(|id| {
                apps.iter()
                    .find(|(b, _)| b.eq_ignore_ascii_case(id))
                    .map(|(_, p)| p.clone())
            })?;
            let launcher = mac_launcher(e, &app);
            Some(Found {
                entry: e,
                path: app,
                launcher,
            })
        })
        .collect()
}

/// `.app` bundles below `dir` (descending `depth` levels into plain folders) whose bundle
/// id is in the catalog.
fn scan_apps(dir: &Path, depth: usize, out: &mut Vec<(String, PathBuf)>) {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    for ent in rd.flatten() {
        let path = ent.path();
        let is_app = path
            .extension()
            .is_some_and(|x| x.eq_ignore_ascii_case("app"));
        if is_app {
            if path.is_dir() {
                if let Some(id) = bundle_id(&path).filter(|id| is_catalog_mac_id(id)) {
                    out.push((id, path));
                }
            }
        } else if depth > 0 && ent.file_type().is_ok_and(|t| t.is_dir()) {
            scan_apps(&path, depth - 1, out);
        }
    }
}

/// Spotlight lookup of every catalog bundle id in one query (fast, finds apps anywhere).
/// Empty when Spotlight is off or slow.
fn mdfind_apps() -> Vec<PathBuf> {
    let query = CATALOG
        .iter()
        .flat_map(|e| e.mac_ids)
        .map(|id| format!("kMDItemCFBundleIdentifier == '{id}'"))
        .collect::<Vec<_>>()
        .join(" || ");
    let mut cmd = Command::new("/usr/bin/mdfind");
    cmd.arg("-0").arg(query);
    let Some(out) = capture(cmd, Duration::from_secs(3)) else {
        return Vec::new();
    };
    String::from_utf8_lossy(&out)
        .split('\0')
        .map(str::trim)
        .filter(|p| {
            p.ends_with(".app")
                && p.starts_with('/')
                && !p.contains("/.Trash/")
                // Not a helper app nested inside another bundle.
                && !p[..p.len() - 4].contains(".app/")
        })
        .map(PathBuf::from)
        .filter(|p| p.is_dir())
        .collect()
}

/// `CFBundleIdentifier` of an `.app` bundle.
fn bundle_id(app: &Path) -> Option<String> {
    let plist = app.join("Contents").join("Info.plist");
    let meta = std::fs::metadata(&plist).ok()?;
    if !meta.is_file() || meta.len() > 4 * 1024 * 1024 {
        return None;
    }
    let bytes = std::fs::read(&plist).ok()?;
    if bytes.starts_with(b"bplist") {
        // Binary plist: only ask PlistBuddy when a catalog id occurs in it at all.
        let candidate = CATALOG.iter().flat_map(|e| e.mac_ids).any(|id| {
            bytes
                .windows(id.len())
                .any(|w| w.eq_ignore_ascii_case(id.as_bytes()))
        });
        if !candidate {
            return None;
        }
        let mut cmd = Command::new("/usr/libexec/PlistBuddy");
        cmd.arg("-c").arg("Print :CFBundleIdentifier").arg(&plist);
        let out = capture(cmd, Duration::from_secs(3))?;
        let id = String::from_utf8_lossy(&out).trim().to_string();
        return (!id.is_empty()).then_some(id);
    }
    xml_plist_bundle_id(&String::from_utf8_lossy(&bytes))
}

/// `CFBundleIdentifier` from an XML property list (the first `<key>` with that name and
/// the `<string>` right after it).
fn xml_plist_bundle_id(xml: &str) -> Option<String> {
    let key = "<key>CFBundleIdentifier</key>";
    let rest = &xml[xml.find(key)? + key.len()..];
    let rest = rest.trim_start().strip_prefix("<string>")?;
    let id = rest[..rest.find("</string>")?].trim();
    (!id.is_empty()).then(|| id.to_string())
}

fn mac_launcher(e: &Entry, app: &Path) -> Launcher {
    if e.style == Style::Jetbrains {
        return Launcher::MacNewInstance(app.to_path_buf());
    }
    let contents = app.join("Contents");
    e.mac_cli
        .iter()
        .map(|rel| contents.join(rel))
        .find(|p| crate::env::is_executable(p))
        .map(Launcher::Exe)
        .unwrap_or_else(|| Launcher::MacDocuments(app.to_path_buf()))
}

// ---------------------------------------------------------------------------
// Detection: Windows
// ---------------------------------------------------------------------------

fn env_dir(name: &str) -> Option<PathBuf> {
    std::env::var_os(name)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

/// `base` joined with a `\`-separated relative path (component by component, so the
/// result uses the platform separator).
fn join_rel(base: &Path, rel: &str) -> PathBuf {
    rel.split(['\\', '/'])
        .filter(|c| !c.is_empty())
        .fold(base.to_path_buf(), |p, c| p.join(c))
}

fn detect_windows() -> Vec<Found> {
    let registry = win_registry_exes();
    CATALOG
        .iter()
        .filter_map(|e| {
            let path = win_find(e, &registry)?;
            Some(Found {
                entry: e,
                launcher: Launcher::Exe(path.clone()),
                path,
            })
        })
        .collect()
}

fn win_find(e: &Entry, registry: &[PathBuf]) -> Option<PathBuf> {
    if e.style == Style::VisualStudio {
        return win_visual_studio();
    }
    for (var, rel) in e.win_known {
        if let Some(p) = env_dir(var).map(|b| join_rel(&b, rel)) {
            if p.is_file() {
                return Some(p);
            }
        }
    }
    if let Some(p) = e.jb.as_ref().and_then(win_jb_install) {
        return Some(p);
    }
    if let Some(p) = registry
        .iter()
        .find(|p| win_exe_matches(e, &p.to_string_lossy()))
    {
        return Some(p.clone());
    }
    for name in e.win_path {
        if let Some(p) = crate::env::find_executable(name).and_then(|l| win_from_launcher(e, &l)) {
            return Some(p);
        }
    }
    let jb = e.jb.as_ref()?;
    let scripts = join_rel(&env_dir("LOCALAPPDATA")?, r"JetBrains\Toolbox\scripts");
    for s in jb.scripts {
        let cmd = scripts.join(format!("{s}.cmd"));
        if cmd.is_file() {
            // Prefer the IDE executable the script starts; else run the script itself
            // (std quotes `.cmd` arguments safely; `check_batch_args` adds a stricter check).
            return Some(win_from_launcher(e, &cmd).unwrap_or(cmd));
        }
    }
    None
}

/// Newest JetBrains install dir (`%ProgramFiles%\JetBrains\GoLand 2024.3`, Toolbox 2.x
/// `%LOCALAPPDATA%\Programs\GoLand`) containing `bin\<exe>`.
fn win_jb_install(jb: &Jb) -> Option<PathBuf> {
    let bases = [
        env_dir("ProgramFiles").map(|p| p.join("JetBrains")),
        env_dir("LOCALAPPDATA").map(|p| p.join("Programs")),
        env_dir("ProgramFiles").map(|p| p.join("Android")),
    ];
    for base in bases.into_iter().flatten() {
        let Ok(rd) = std::fs::read_dir(&base) else {
            continue;
        };
        let mut dirs: Vec<String> = rd
            .flatten()
            .filter_map(|d| d.file_name().into_string().ok())
            .filter(|n| jb_dir_matches(n, jb.dirs))
            .collect();
        // Newest version first.
        dirs.sort();
        dirs.reverse();
        if let Some(p) = dirs
            .iter()
            .map(|d| base.join(d).join("bin").join(jb.exe))
            .find(|p| p.is_file())
        {
            return Some(p);
        }
    }
    None
}

/// `name` is one of `prefixes`, or one of them followed by ` <version>`.
fn jb_dir_matches(name: &str, prefixes: &[&str]) -> bool {
    prefixes.iter().any(|p| {
        if name.len() < p.len() || !name.is_char_boundary(p.len()) {
            return false;
        }
        let (head, rest) = name.split_at(p.len());
        head.eq_ignore_ascii_case(p)
            && (rest.is_empty()
                || rest
                    .strip_prefix(' ')
                    .is_some_and(|r| r.starts_with(|c: char| c.is_ascii_digit())))
    })
}

/// Components of a Windows-style path (works on any OS, for tests too).
fn win_components(p: &str) -> Vec<&str> {
    p.split(['\\', '/']).filter(|c| !c.is_empty()).collect()
}

/// Whether the executable at `path` (Windows path string) is this catalog entry.
fn win_exe_matches(e: &Entry, path: &str) -> bool {
    let comps = win_components(path);
    let Some(name) = comps.last() else {
        return false;
    };
    if e.win_exes.iter().any(|x| x.eq_ignore_ascii_case(name)) {
        return true;
    }
    let Some(jb) = &e.jb else {
        return false;
    };
    let n = comps.len();
    jb.exe.eq_ignore_ascii_case(name)
        && n >= 3
        && comps[n - 2].eq_ignore_ascii_case("bin")
        && jb_dir_matches(comps[n - 3], jb.dirs)
}

/// The editor executable behind a launcher found on PATH or in Toolbox's scripts dir.
fn win_from_launcher(e: &Entry, launcher: &Path) -> Option<PathBuf> {
    let s = launcher.to_string_lossy();
    if s.to_ascii_lowercase().ends_with(".exe") {
        return win_exe_matches(e, &s).then(|| launcher.to_path_buf());
    }
    // `<install>\bin\code.cmd` → `<install>\Code.exe`
    let install = launcher
        .parent()
        .filter(|b| b.file_name().is_some_and(|n| n.eq_ignore_ascii_case("bin")))
        .and_then(Path::parent);
    if let Some(root) = install {
        if let Some(p) = e
            .win_exes
            .iter()
            .map(|x| root.join(x))
            .find(|p| p.is_file())
        {
            return Some(p);
        }
    }
    // JetBrains Toolbox script: `start "" "C:\…\bin\goland64.exe" %*`
    let jb = e.jb.as_ref()?;
    let meta = std::fs::metadata(launcher).ok()?;
    if meta.len() > 64 * 1024 {
        return None;
    }
    let text = std::fs::read(launcher).ok()?;
    let exe = PathBuf::from(script_exe(&String::from_utf8_lossy(&text))?);
    let name_ok = exe
        .file_name()
        .is_some_and(|n| n.eq_ignore_ascii_case(jb.exe));
    (name_ok && exe.is_file()).then_some(exe)
}

/// First quoted absolute `.exe` path in a launcher script.
fn script_exe(text: &str) -> Option<String> {
    text.split('"')
        .skip(1)
        .step_by(2)
        .map(str::trim)
        .find(|q| {
            let b = q.as_bytes();
            q.to_ascii_lowercase().ends_with(".exe")
                && b.len() > 3
                && b[0].is_ascii_alphabetic()
                && b[1] == b':'
                && (b[2] == b'\\' || b[2] == b'/')
        })
        .map(str::to_string)
}

/// Existing executables registered in App Paths / Uninstall entries (DisplayIcon,
/// InstallLocation + every catalog executable name).
fn win_registry_exes() -> Vec<PathBuf> {
    const APP_PATHS: &str = r"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths";
    const UNINSTALL: &[&str] = &[
        r"HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall",
        r"HKLM\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall",
        r"HKCU\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall",
    ];
    let reg = join_rel(
        &env_dir("SystemRoot").unwrap_or_else(|| PathBuf::from(r"C:\Windows")),
        r"System32\reg.exe",
    );
    // (key, value name or None for the default value, value is an install dir)
    let mut queries: Vec<(String, Option<&str>, bool)> = vec![
        (format!(r"HKLM\{APP_PATHS}"), None, false),
        (format!(r"HKCU\{APP_PATHS}"), None, false),
    ];
    for k in UNINSTALL {
        queries.push((k.to_string(), Some("DisplayIcon"), false));
        queries.push((k.to_string(), Some("InstallLocation"), true));
    }
    let results: Vec<(Vec<String>, bool)> = std::thread::scope(|s| {
        let handles: Vec<_> = queries
            .iter()
            .map(|(key, value, is_dir)| {
                let reg = &reg;
                s.spawn(move || {
                    let mut cmd = Command::new(reg);
                    cmd.arg("query").arg(key).arg("/s");
                    match value {
                        Some(v) => cmd.arg("/v").arg(v),
                        None => cmd.arg("/ve"),
                    };
                    let out = capture(cmd, Duration::from_secs(5)).unwrap_or_default();
                    (parse_reg_values(&String::from_utf8_lossy(&out)), *is_dir)
                })
            })
            .collect();
        handles.into_iter().filter_map(|h| h.join().ok()).collect()
    });
    let lookup = |name: &str| std::env::var(name).ok();
    let mut out: Vec<PathBuf> = Vec::new();
    for (values, is_dir) in results {
        for raw in values {
            let p = clean_reg_path(&expand_env(&raw, lookup));
            if p.is_empty() {
                continue;
            }
            let p = PathBuf::from(p);
            if is_dir {
                for e in CATALOG {
                    out.extend(e.win_exes.iter().map(|x| p.join(x)));
                    if let Some(jb) = &e.jb {
                        out.push(p.join("bin").join(jb.exe));
                    }
                }
            } else {
                out.push(p);
            }
        }
    }
    out.retain(|p| p.is_file());
    out.dedup();
    out
}

/// Values of `reg query` output lines (`    Name    REG_SZ    value`).
fn parse_reg_values(text: &str) -> Vec<String> {
    text.lines()
        .filter_map(|l| {
            ["    REG_SZ    ", "    REG_EXPAND_SZ    "]
                .iter()
                .find_map(|t| l.find(t).map(|i| l[i + t.len()..].trim().to_string()))
        })
        .filter(|v| !v.is_empty())
        .collect()
}

/// Expand `%NAME%` references (REG_EXPAND_SZ); unknown ones are kept as they are.
fn expand_env(s: &str, lookup: impl Fn(&str) -> Option<String>) -> String {
    let mut out = String::new();
    let mut rest = s;
    while let Some(i) = rest.find('%') {
        out.push_str(&rest[..i]);
        let after = &rest[i + 1..];
        match after.find('%') {
            Some(j) if j > 0 => match lookup(&after[..j]) {
                Some(val) => {
                    out.push_str(&val);
                    rest = &after[j + 1..];
                }
                None => {
                    out.push('%');
                    rest = after;
                }
            },
            _ => {
                out.push('%');
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

/// A registry path value without quotes or a trailing icon index (`"C:\x.exe",0`).
fn clean_reg_path(v: &str) -> String {
    let v = v.trim();
    if let Some(q) = v.strip_prefix('"') {
        return q.split('"').next().unwrap_or("").trim().to_string();
    }
    match v.rsplit_once(',') {
        Some((p, idx))
            if !idx.trim().is_empty()
                && idx
                    .trim()
                    .trim_start_matches('-')
                    .bytes()
                    .all(|b| b.is_ascii_digit()) =>
        {
            p.trim().to_string()
        }
        _ => v.to_string(),
    }
}

/// `devenv.exe` of the newest Visual Studio, via vswhere.
fn win_visual_studio() -> Option<PathBuf> {
    let vswhere = join_rel(
        &env_dir("ProgramFiles(x86)")?,
        r"Microsoft Visual Studio\Installer\vswhere.exe",
    );
    if !vswhere.is_file() {
        return None;
    }
    let mut cmd = Command::new(vswhere);
    cmd.args(["-latest", "-property", "productPath", "-nologo", "-utf8"]);
    let out = capture(cmd, Duration::from_secs(5))?;
    let text = String::from_utf8_lossy(&out);
    let p = PathBuf::from(text.lines().next()?.trim());
    p.is_file().then_some(p)
}

// ---------------------------------------------------------------------------
// Detection: Linux / other Unix
// ---------------------------------------------------------------------------

fn detect_unix_path() -> Vec<Found> {
    CATALOG
        .iter()
        .filter_map(|e| {
            let p = e
                .unix_bins
                .iter()
                .find_map(|b| crate::env::find_executable(b))?;
            Some(Found {
                entry: e,
                launcher: Launcher::Exe(p.clone()),
                path: p,
            })
        })
        .collect()
}

/// Run `cmd` (no stdin, stderr discarded, no console window) and return its stdout if it
/// succeeds within `timeout`.
fn capture(mut cmd: Command, timeout: Duration) -> Option<Vec<u8>> {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    crate::git::hide_window(&mut cmd);
    let mut child = cmd.spawn().ok()?;
    let (tx, rx) = mpsc::channel::<Vec<u8>>();
    if let Some(mut stdout) = child.stdout.take() {
        std::thread::spawn(move || {
            let mut out = Vec::new();
            let _ = stdout.read_to_end(&mut out);
            let _ = tx.send(out);
        });
    }
    let out = rx.recv_timeout(timeout).ok();
    if out.is_none() {
        let _ = child.kill();
    }
    let ok = child.wait().is_ok_and(|s| s.success());
    out.filter(|_| ok)
}

// ---------------------------------------------------------------------------
// Recommendation by project markers
// ---------------------------------------------------------------------------

enum Marker {
    /// A file / directory with this exact name at the repo root.
    Name(&'static str),
    /// Any root entry with this extension (`.sln`, `.xcodeproj`), case-insensitive.
    Ext(&'static str),
    /// A file at this path below the root.
    File(&'static str),
}

/// Most specific first: a Go backend with a `package.json` is a GoLand project.
static RULES: &[(&[Marker], &[&str])] = &[
    (
        &[Marker::File("app/src/main/AndroidManifest.xml")],
        &["android-studio"],
    ),
    (
        &[Marker::Name("go.mod"), Marker::Name("go.work")],
        &["goland"],
    ),
    (&[Marker::Name("Cargo.toml")], &["rustrover"]),
    (
        &[
            Marker::Name("pyproject.toml"),
            Marker::Name("requirements.txt"),
            Marker::Name("setup.py"),
            Marker::Name("setup.cfg"),
            Marker::Name("Pipfile"),
        ],
        &["pycharm", "pycharm-ce"],
    ),
    (
        &[
            Marker::Name("pom.xml"),
            Marker::Name("build.gradle"),
            Marker::Name("build.gradle.kts"),
            Marker::Name("settings.gradle"),
            Marker::Name("settings.gradle.kts"),
        ],
        &["idea", "idea-ce"],
    ),
    (&[Marker::Name("composer.json")], &["phpstorm"]),
    (
        &[
            Marker::Ext("sln"),
            Marker::Ext("csproj"),
            Marker::Ext("fsproj"),
        ],
        &["rider", "visual-studio"],
    ),
    (&[Marker::Name("CMakeLists.txt")], &["clion"]),
    (
        &[
            Marker::Ext("xcodeproj"),
            Marker::Ext("xcworkspace"),
            Marker::Name("Package.swift"),
        ],
        &["xcode"],
    ),
    (
        &[Marker::Name("package.json"), Marker::Name("tsconfig.json")],
        &["webstorm"],
    ),
];

fn recommend(root: &Path) -> Vec<String> {
    let names: Vec<String> = std::fs::read_dir(root)
        .map(|rd| {
            rd.flatten()
                .filter_map(|d| d.file_name().into_string().ok())
                .collect()
        })
        .unwrap_or_default();
    let hit = |m: &Marker| match m {
        Marker::Name(n) => names.iter().any(|x| x == n),
        Marker::Ext(ext) => names.iter().any(|x| {
            Path::new(x)
                .extension()
                .is_some_and(|e| e.eq_ignore_ascii_case(ext))
        }),
        Marker::File(rel) => join_rel(root, rel).is_file(),
    };
    let mut out: Vec<String> = Vec::new();
    let ids = RULES
        .iter()
        .filter(|(markers, _)| markers.iter().any(hit))
        .flat_map(|(_, ids)| ids.iter());
    // Only marker-based ids: with no match the frontend falls back to the user's global default
    // (general-purpose editors here would always shadow it).
    for id in ids {
        if !out.iter().any(|x| x == id) {
            out.push(id.to_string());
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Launching
// ---------------------------------------------------------------------------

/// What to open: always the repository, optionally a file in it at a line.
#[derive(Debug)]
struct Target {
    repo: PathBuf,
    file: Option<PathBuf>,
    line: Option<u32>,
}

/// Validate the repository and the repo-relative file (resolved through symlinks; the
/// real file must be inside the repository).
fn resolve_target(repo: &str, path: Option<&str>, line: Option<u32>) -> Result<Target, String> {
    let root = v::dir(repo)?;
    let file = match path.filter(|p| !p.is_empty()) {
        None => None,
        Some(p) => {
            let rel = v::rel_file_path(p)?;
            Some(crate::commands::real_file_in_repo(repo, &rel)?)
        }
    };
    let line = line.filter(|&n| n >= 1 && file.is_some());
    Ok(Target {
        repo: root,
        file,
        line,
    })
}

/// `<file>:<line>` syntax is ambiguous when the file name itself contains a colon.
fn line_suffix_ok(file: &Path) -> bool {
    file.file_name()
        .is_some_and(|n| !n.to_string_lossy().contains(':'))
}

fn with_line(file: &Path, line: u32) -> OsString {
    let mut s = file.as_os_str().to_os_string();
    s.push(format!(":{line}"));
    s
}

/// Arguments for the editor itself (its CLI / executable).
fn editor_args(style: Style, t: &Target) -> Vec<OsString> {
    let repo = t.repo.as_os_str().to_os_string();
    let Some(file) = &t.file else {
        return vec![repo];
    };
    let f = file.as_os_str().to_os_string();
    match (style, t.line) {
        (Style::Vscode, Some(n)) if line_suffix_ok(file) => {
            vec![repo, "-g".into(), with_line(file, n)]
        }
        (Style::Zed | Style::Sublime, Some(n)) if line_suffix_ok(file) => {
            vec![repo, with_line(file, n)]
        }
        (Style::Vscode | Style::Zed | Style::Sublime, _) => vec![repo, f],
        (Style::Jetbrains, Some(n)) => vec![repo, "--line".into(), n.to_string().into(), f],
        (Style::Jetbrains, None) => vec![repo, f],
        (Style::Xcode, Some(n)) => vec!["--line".into(), n.to_string().into(), f],
        (Style::Xcode, None) => vec![f],
        (Style::VisualStudio, _) => vec!["/edit".into(), f],
    }
}

const OPEN: &str = "/usr/bin/open";

/// Program and argv for a detected editor.
fn launch_command(style: Style, launcher: &Launcher, t: &Target) -> (PathBuf, Vec<OsString>) {
    match launcher {
        Launcher::Exe(p) => (p.clone(), editor_args(style, t)),
        Launcher::MacNewInstance(app) => {
            let mut a: Vec<OsString> = vec!["-n".into(), "-a".into(), app.into(), "--args".into()];
            a.extend(editor_args(style, t));
            (OPEN.into(), a)
        }
        Launcher::MacDocuments(app) => {
            let mut a: Vec<OsString> = vec!["-a".into(), app.into()];
            match &t.file {
                None => a.push(t.repo.clone().into()),
                Some(f) => {
                    if style != Style::Xcode {
                        a.push(t.repo.clone().into());
                    }
                    a.push(f.clone().into());
                }
            }
            (OPEN.into(), a)
        }
    }
}

/// `.cmd` / `.bat` programs run through cmd.exe. std quotes their arguments, but cmd's
/// parsing is notoriously fragile, so refuse anything with a cmd metacharacter.
fn check_batch_args(program: &Path, args: &[OsString]) -> Result<(), String> {
    let batch = program
        .extension()
        .is_some_and(|x| x.eq_ignore_ascii_case("cmd") || x.eq_ignore_ascii_case("bat"));
    if !batch {
        return Ok(());
    }
    for a in args {
        let s = a.to_string_lossy();
        if s.chars().any(|c| "\"%!^&|<>\r\n".contains(c)) {
            return Err(format!(
                "路径包含 .cmd 启动器无法安全传递的字符（\" % ! ^ & | < >）：{s}"
            ));
        }
    }
    Ok(())
}

/// Start `program` detached: no stdio, not waited for (a reaper thread collects it).
fn spawn_detached(program: &Path, args: &[OsString], cwd: &Path) -> Result<(), String> {
    check_batch_args(program, args)?;
    let mut cmd = Command::new(program);
    cmd.args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if !cfg!(windows) {
        // Launched from Finder/Dock we have a minimal PATH; editor CLIs (and the editors
        // they start) should see the user's.
        cmd.env("PATH", crate::env::shell_path());
    }
    for k in crate::git::REPO_LOCATION_ENV {
        cmd.env_remove(k);
    }
    crate::git::hide_window(&mut cmd);
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("无法启动 {}：{e}", program.display()))?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

// ---------------------------------------------------------------------------
// Custom editors
// ---------------------------------------------------------------------------

/// A user-defined editor from the frontend settings (`id` is ignored here).
#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CustomEditor {
    name: String,
    command: String,
    #[serde(default)]
    args: Vec<String>,
}

const MAX_CUSTOM_ARGS: usize = 64;
const MAX_ARG_LEN: usize = 4096;

/// Expand `{path}` (repo root), `{file}` (file, or the repo when opening the repo) and
/// `{line}` in one pass (substituted text is never expanded again). An argument that
/// contains `{line}` is dropped when there is no line. No arguments means `{file}`.
fn expand_args(args: &[String], t: &Target) -> Vec<OsString> {
    let default = ["{file}".to_string()];
    let args = if args.is_empty() { &default[..] } else { args };
    let file = t.file.as_deref().unwrap_or(&t.repo);
    args.iter()
        .filter_map(|a| {
            if a.contains("{line}") && t.line.is_none() {
                return None;
            }
            let mut out = OsString::new();
            let mut rest = a.as_str();
            while let Some(i) = rest.find('{') {
                out.push(&rest[..i]);
                let tail = &rest[i..];
                if let Some(r) = tail.strip_prefix("{path}") {
                    out.push(t.repo.as_os_str());
                    rest = r;
                } else if let Some(r) = tail.strip_prefix("{file}") {
                    out.push(file.as_os_str());
                    rest = r;
                } else if let Some(r) = tail.strip_prefix("{line}") {
                    out.push(t.line.map(|n| n.to_string()).unwrap_or_default());
                    rest = r;
                } else {
                    out.push("{");
                    rest = &tail[1..];
                }
            }
            out.push(rest);
            Some(out)
        })
        .collect()
}

/// Program and argv for a custom editor, after validating it.
fn custom_command(c: &CustomEditor, t: &Target) -> Result<(PathBuf, Vec<OsString>), String> {
    let name = c.name.chars().take(100).collect::<String>();
    if c.command.is_empty() || c.command.contains('\0') || c.command.len() > MAX_ARG_LEN {
        return Err(format!("自定义编辑器「{name}」的命令无效"));
    }
    if c.args.len() > MAX_CUSTOM_ARGS
        || c.args
            .iter()
            .any(|a| a.len() > MAX_ARG_LEN || a.contains('\0'))
    {
        return Err(format!(
            "自定义编辑器「{name}」的参数无效（最多 {MAX_CUSTOM_ARGS} 个，每个不超过 {MAX_ARG_LEN} 字节）"
        ));
    }
    let program = PathBuf::from(&c.command);
    if !program.is_absolute() {
        return Err(format!(
            "自定义编辑器「{name}」的命令必须是绝对路径：{}",
            c.command
        ));
    }
    let meta = std::fs::metadata(&program)
        .map_err(|_| format!("自定义编辑器「{name}」的命令不存在：{}", c.command))?;
    let args = expand_args(&c.args, t);
    if meta.is_dir() {
        let is_app = program
            .extension()
            .is_some_and(|x| x.eq_ignore_ascii_case("app"));
        if !(cfg!(target_os = "macos") && is_app) {
            return Err(format!(
                "自定义编辑器「{name}」的命令是目录而不是可执行文件：{}",
                c.command
            ));
        }
        let mut a: Vec<OsString> = vec!["-a".into(), program.into(), "--args".into()];
        a.extend(args);
        return Ok((OPEN.into(), a));
    }
    let runnable_ext = program.extension().is_some_and(|x| {
        ["exe", "com", "bat", "cmd"]
            .iter()
            .any(|e| x.eq_ignore_ascii_case(e))
    });
    if !crate::env::is_executable(&program) || (cfg!(windows) && !runnable_ext) {
        return Err(format!(
            "自定义编辑器「{name}」的命令不是可执行文件：{}",
            c.command
        ));
    }
    Ok((program, args))
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

async fn blocking<T, F>(f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
}

/// Installed editors from the catalog, in catalog order (cached; `refresh` rescans).
#[tauri::command]
pub async fn editors_list(refresh: bool) -> Result<Vec<EditorInfo>, String> {
    blocking(move || Ok(installed(refresh).iter().map(Found::info).collect())).await
}

/// Catalog ids recommended for the repository by its root markers, best first (may
/// include editors that aren't installed).
#[tauri::command]
pub async fn editors_recommend(repo: String) -> Result<Vec<String>, String> {
    blocking(move || Ok(recommend(&v::dir(&repo)?))).await
}

/// Open the repository (or a file in it, optionally at a line) in a detected editor.
#[tauri::command]
pub async fn editors_open(
    repo: String,
    editor: String,
    path: Option<String>,
    line: Option<u32>,
) -> Result<(), String> {
    blocking(move || {
        let e = entry(&editor).ok_or_else(|| format!("未知的编辑器：{editor}"))?;
        let t = resolve_target(&repo, path.as_deref(), line)?;
        let find = |refresh: bool| {
            installed(refresh)
                .into_iter()
                .find(|f| f.entry.id == e.id && f.path.exists())
        };
        // Uninstalled / moved since the last scan: rescan once before giving up.
        let found = find(false)
            .or_else(|| find(true))
            .ok_or_else(|| format!("未检测到 {}，请确认已安装后在设置中刷新编辑器列表", e.name))?;
        let (program, args) = launch_command(e.style, &found.launcher, &t);
        spawn_detached(&program, &args, &t.repo)
    })
    .await
}

/// Same with a user-defined editor.
#[tauri::command]
pub async fn editors_open_custom(
    repo: String,
    custom: CustomEditor,
    path: Option<String>,
    line: Option<u32>,
) -> Result<(), String> {
    blocking(move || {
        let t = resolve_target(&repo, path.as_deref(), line)?;
        let (program, args) = custom_command(&custom, &t)?;
        spawn_detached(&program, &args, &t.repo)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn tmp(name: &str) -> PathBuf {
        static N: AtomicUsize = AtomicUsize::new(0);
        let p = std::env::temp_dir().join(format!(
            "gitdiff-editors-{name}-{}-{}",
            std::process::id(),
            N.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&p);
        std::fs::create_dir_all(&p).unwrap();
        v::simplify(std::fs::canonicalize(&p).unwrap())
    }

    fn touch(root: &Path, rel: &str) {
        let p = join_rel(root, rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, "x").unwrap();
    }

    fn strs(v: &[OsString]) -> Vec<String> {
        v.iter().map(|s| s.to_string_lossy().into_owned()).collect()
    }

    fn target(file: bool, line: Option<u32>) -> Target {
        Target {
            repo: PathBuf::from("/r/repo"),
            file: file.then(|| PathBuf::from("/r/repo/src/main.rs")),
            line,
        }
    }

    #[test]
    fn catalog_is_consistent() {
        for (i, e) in CATALOG.iter().enumerate() {
            assert!(!e.id.is_empty() && !e.name.is_empty());
            assert!(
                CATALOG[..i].iter().all(|o| o.id != e.id),
                "duplicate {}",
                e.id
            );
            assert_eq!(e.style == Style::Jetbrains, e.jb.is_some(), "{}", e.id);
        }
        for id in RULES.iter().flat_map(|(_, ids)| ids.iter()) {
            assert!(entry(id).is_some(), "recommended id {id} not in catalog");
        }
        // Ids the frontend relies on.
        for id in [
            "vscode",
            "vscode-insiders",
            "cursor",
            "windsurf",
            "vscodium",
            "zed",
            "sublime",
            "idea",
            "idea-ce",
            "goland",
            "pycharm",
            "pycharm-ce",
            "webstorm",
            "rustrover",
            "clion",
            "phpstorm",
            "rider",
            "datagrip",
            "android-studio",
            "xcode",
            "visual-studio",
        ] {
            assert!(entry(id).is_some(), "{id}");
        }
    }

    #[test]
    fn recommends_by_markers() {
        let empty = tmp("empty");
        assert!(
            recommend(&empty).is_empty(),
            "no markers → no recommendation"
        );

        let go = tmp("go");
        touch(&go, "go.mod");
        touch(&go, "web/package.json");
        touch(&go, "package.json");
        let r = recommend(&go);
        assert_eq!(r, ["goland", "webstorm"]);

        let rust = tmp("rust");
        touch(&rust, "Cargo.toml");
        assert_eq!(recommend(&rust)[0], "rustrover");

        let py = tmp("py");
        touch(&py, "requirements.txt");
        touch(&py, "pyproject.toml");
        assert_eq!(&recommend(&py)[..2], ["pycharm", "pycharm-ce"]);

        let android = tmp("android");
        touch(&android, "build.gradle.kts");
        touch(&android, "app/src/main/AndroidManifest.xml");
        assert_eq!(
            &recommend(&android)[..3],
            ["android-studio", "idea", "idea-ce"]
        );

        let jvm = tmp("jvm");
        touch(&jvm, "pom.xml");
        assert_eq!(&recommend(&jvm)[..2], ["idea", "idea-ce"]);

        let dotnet = tmp("dotnet");
        touch(&dotnet, "App.SLN");
        assert_eq!(&recommend(&dotnet)[..2], ["rider", "visual-studio"]);

        let xc = tmp("xcode");
        std::fs::create_dir_all(xc.join("App.xcodeproj")).unwrap();
        assert_eq!(recommend(&xc)[0], "xcode");

        let misc = tmp("misc");
        touch(&misc, "composer.json");
        touch(&misc, "CMakeLists.txt");
        touch(&misc, "tsconfig.json");
        assert_eq!(&recommend(&misc)[..3], ["phpstorm", "clion", "webstorm"]);

        // A marker below the root doesn't count.
        let nested = tmp("nested");
        touch(&nested, "sub/go.mod");
        assert!(recommend(&nested).is_empty());
    }

    #[test]
    fn vscode_args() {
        let exe = Launcher::Exe(PathBuf::from("/A.app/Contents/Resources/app/bin/code"));
        let (p, a) = launch_command(Style::Vscode, &exe, &target(false, None));
        assert_eq!(p, PathBuf::from("/A.app/Contents/Resources/app/bin/code"));
        assert_eq!(strs(&a), ["/r/repo"]);
        let (_, a) = launch_command(Style::Vscode, &exe, &target(true, None));
        assert_eq!(strs(&a), ["/r/repo", "/r/repo/src/main.rs"]);
        let (_, a) = launch_command(Style::Vscode, &exe, &target(true, Some(42)));
        assert_eq!(strs(&a), ["/r/repo", "-g", "/r/repo/src/main.rs:42"]);
        // A colon in the file name would be read as a line: open without the line.
        let t = Target {
            repo: "/r/repo".into(),
            file: Some("/r/repo/a:1.txt".into()),
            line: Some(3),
        };
        let (_, a) = launch_command(Style::Vscode, &exe, &t);
        assert_eq!(strs(&a), ["/r/repo", "/r/repo/a:1.txt"]);
    }

    #[test]
    fn jetbrains_args() {
        let mac = Launcher::MacNewInstance(PathBuf::from("/Applications/GoLand.app"));
        let (p, a) = launch_command(Style::Jetbrains, &mac, &target(false, None));
        assert_eq!(p, PathBuf::from("/usr/bin/open"));
        assert_eq!(
            strs(&a),
            ["-n", "-a", "/Applications/GoLand.app", "--args", "/r/repo"]
        );
        let (_, a) = launch_command(Style::Jetbrains, &mac, &target(true, Some(7)));
        assert_eq!(
            strs(&a),
            [
                "-n",
                "-a",
                "/Applications/GoLand.app",
                "--args",
                "/r/repo",
                "--line",
                "7",
                "/r/repo/src/main.rs"
            ]
        );
        let win = Launcher::Exe(PathBuf::from(r"C:\JB\GoLand\bin\goland64.exe"));
        let (p, a) = launch_command(Style::Jetbrains, &win, &target(true, None));
        assert_eq!(p, PathBuf::from(r"C:\JB\GoLand\bin\goland64.exe"));
        assert_eq!(strs(&a), ["/r/repo", "/r/repo/src/main.rs"]);
    }

    #[test]
    fn zed_sublime_xcode_args() {
        let cli = Launcher::Exe(PathBuf::from("/Zed.app/Contents/MacOS/cli"));
        let (_, a) = launch_command(Style::Zed, &cli, &target(true, Some(3)));
        assert_eq!(strs(&a), ["/r/repo", "/r/repo/src/main.rs:3"]);
        let (_, a) = launch_command(Style::Sublime, &cli, &target(true, None));
        assert_eq!(strs(&a), ["/r/repo", "/r/repo/src/main.rs"]);
        let (_, a) = launch_command(Style::Sublime, &cli, &target(false, None));
        assert_eq!(strs(&a), ["/r/repo"]);

        let xed = Launcher::Exe(PathBuf::from("/X.app/Contents/Developer/usr/bin/xed"));
        let (_, a) = launch_command(Style::Xcode, &xed, &target(true, Some(9)));
        assert_eq!(strs(&a), ["--line", "9", "/r/repo/src/main.rs"]);
        let (_, a) = launch_command(Style::Xcode, &xed, &target(false, None));
        assert_eq!(strs(&a), ["/r/repo"]);

        // No CLI in the bundle: documents via `open -a`, no line.
        let docs = Launcher::MacDocuments(PathBuf::from("/Applications/Xcode.app"));
        let (p, a) = launch_command(Style::Xcode, &docs, &target(true, Some(9)));
        assert_eq!(p, PathBuf::from("/usr/bin/open"));
        assert_eq!(
            strs(&a),
            ["-a", "/Applications/Xcode.app", "/r/repo/src/main.rs"]
        );
        let docs = Launcher::MacDocuments(PathBuf::from("/Applications/Cursor.app"));
        let (_, a) = launch_command(Style::Vscode, &docs, &target(true, Some(9)));
        assert_eq!(
            strs(&a),
            [
                "-a",
                "/Applications/Cursor.app",
                "/r/repo",
                "/r/repo/src/main.rs"
            ]
        );

        let vs = Launcher::Exe(PathBuf::from(r"C:\VS\devenv.exe"));
        let (_, a) = launch_command(Style::VisualStudio, &vs, &target(true, Some(9)));
        assert_eq!(strs(&a), ["/edit", "/r/repo/src/main.rs"]);
    }

    #[test]
    fn supports_line_per_launcher() {
        let found = |id: &str, launcher| Found {
            entry: entry(id).unwrap(),
            path: PathBuf::from("/x"),
            launcher,
        };
        assert!(found("vscode", Launcher::Exe("/c".into())).supports_line());
        assert!(!found("vscode", Launcher::MacDocuments("/c".into())).supports_line());
        assert!(found("goland", Launcher::MacNewInstance("/c".into())).supports_line());
        assert!(!found("visual-studio", Launcher::Exe("/c".into())).supports_line());
        let info = found("idea-ce", Launcher::MacNewInstance("/c".into())).info();
        let json = serde_json::to_value(&info).unwrap();
        assert_eq!(json["id"], "idea-ce");
        assert_eq!(json["kind"], "jetbrains");
        assert_eq!(json["supportsLine"], true);
    }

    #[test]
    fn custom_arg_templates() {
        let args = |a: &[&str]| a.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let t = target(true, Some(12));
        assert_eq!(
            strs(&expand_args(
                &args(&["--goto", "{file}:{line}", "-p={path}", "{x}", "{"]),
                &t
            )),
            ["--goto", "/r/repo/src/main.rs:12", "-p=/r/repo", "{x}", "{"]
        );
        // No line: args using {line} are dropped.
        let t = target(true, None);
        assert_eq!(
            strs(&expand_args(&args(&["{file}", "--line", "{line}"]), &t)),
            ["/r/repo/src/main.rs", "--line"]
        );
        // Opening the repo: {file} falls back to the repo; no args means {file}.
        let t = target(false, None);
        assert_eq!(strs(&expand_args(&args(&["{file}"]), &t)), ["/r/repo"]);
        assert_eq!(strs(&expand_args(&[], &t)), ["/r/repo"]);
        // Substituted text is not expanded again.
        let t = Target {
            repo: "/r/{line}".into(),
            file: None,
            line: None,
        };
        assert_eq!(strs(&expand_args(&args(&["{path}"]), &t)), ["/r/{line}"]);
    }

    #[test]
    fn custom_command_validation() {
        let t = target(true, Some(1));
        let custom = |command: &str, args: Vec<String>| CustomEditor {
            name: "Mine".into(),
            command: command.into(),
            args,
        };
        assert!(custom_command(&custom("vim", vec![]), &t).is_err());
        assert!(custom_command(&custom("", vec![]), &t).is_err());
        let missing = tmp("missing").join("nope");
        assert!(custom_command(&custom(&missing.to_string_lossy(), vec![]), &t).is_err());
        let dir = tmp("custom");
        assert!(custom_command(&custom(&dir.to_string_lossy(), vec![]), &t).is_err());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let exe = dir.join("ed");
            std::fs::write(&exe, "#!/bin/sh\n").unwrap();
            let s = exe.to_string_lossy().into_owned();
            // Not executable yet.
            assert!(custom_command(&custom(&s, vec![]), &t).is_err());
            std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o755)).unwrap();
            let (p, a) =
                custom_command(&custom(&s, vec!["+{line}".into(), "{file}".into()]), &t).unwrap();
            assert_eq!(p, exe);
            assert_eq!(strs(&a), ["+1", "/r/repo/src/main.rs"]);
            let too_many = vec!["a".to_string(); MAX_CUSTOM_ARGS + 1];
            assert!(custom_command(&custom(&s, too_many), &t).is_err());
            assert!(custom_command(&custom(&s, vec!["a\0b".into()]), &t).is_err());
            assert!(custom_command(&custom(&s, vec!["x".repeat(MAX_ARG_LEN + 1)]), &t).is_err());
        }
        #[cfg(target_os = "macos")]
        {
            let app = dir.join("My Editor.app");
            std::fs::create_dir_all(&app).unwrap();
            let s = app.to_string_lossy().into_owned();
            let (p, a) = custom_command(&custom(&s, vec!["{file}".into()]), &t).unwrap();
            assert_eq!(p, PathBuf::from("/usr/bin/open"));
            assert_eq!(
                strs(&a),
                ["-a", s.as_str(), "--args", "/r/repo/src/main.rs"]
            );
        }
    }

    #[test]
    fn batch_launchers_reject_metacharacters() {
        let cmd = Path::new(r"C:\Users\me\AppData\Local\JetBrains\Toolbox\scripts\goland.CMD");
        assert!(check_batch_args(cmd, &[r"C:\repo\a.go".into()]).is_ok());
        for bad in ["a&b", "a|b", "100%", "a^b", "a\"b", "a!b", "a<b", "a>b"] {
            assert!(check_batch_args(cmd, &[bad.into()]).is_err(), "{bad}");
        }
        // Not a batch file: anything goes (argv, no shell).
        assert!(check_batch_args(Path::new(r"C:\x\Code.exe"), &["a&b".into()]).is_ok());
    }

    #[test]
    fn target_paths_stay_in_repo() {
        let root = tmp("target");
        touch(&root, "src/a.rs");
        let repo = root.to_string_lossy().into_owned();
        let t = resolve_target(&repo, Some("src/a.rs"), Some(5)).unwrap();
        assert_eq!(t.repo, root);
        assert_eq!(
            t.file.as_deref(),
            Some(root.join("src").join("a.rs").as_path())
        );
        assert_eq!(t.line, Some(5));
        // No file: no line; line 0 is ignored.
        let t = resolve_target(&repo, None, Some(5)).unwrap();
        assert!(t.file.is_none() && t.line.is_none());
        assert_eq!(
            resolve_target(&repo, Some("src/a.rs"), Some(0))
                .unwrap()
                .line,
            None
        );
        for bad in ["../x", "/etc/passwd", ".", "src/../../x", "missing.rs"] {
            assert!(resolve_target(&repo, Some(bad), None).is_err(), "{bad}");
        }
        assert!(resolve_target("relative/repo", None, None).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn symlink_escape_is_refused() {
        let outside = tmp("outside");
        touch(&outside, "secret.txt");
        let root = tmp("symlinks");
        touch(&root, "inner.txt");
        std::os::unix::fs::symlink(outside.join("secret.txt"), root.join("link.txt")).unwrap();
        std::os::unix::fs::symlink(&outside, root.join("dir")).unwrap();
        std::os::unix::fs::symlink(root.join("inner.txt"), root.join("ok.txt")).unwrap();
        let repo = root.to_string_lossy().into_owned();
        assert!(resolve_target(&repo, Some("link.txt"), None).is_err());
        assert!(resolve_target(&repo, Some("dir/secret.txt"), None).is_err());
        let t = resolve_target(&repo, Some("ok.txt"), None).unwrap();
        assert_eq!(t.file, Some(root.join("inner.txt")));
    }

    #[test]
    fn parses_xml_plist() {
        let xml = r#"<?xml version="1.0"?><plist><dict>
            <key>CFBundleDocumentTypes</key><array><dict><key>CFBundleTypeName</key><string>x</string></dict></array>
            <key>CFBundleIdentifier</key>
            	<string> com.jetbrains.goland </string>
            <key>CFBundleName</key><string>GoLand</string></dict></plist>"#;
        assert_eq!(
            xml_plist_bundle_id(xml).as_deref(),
            Some("com.jetbrains.goland")
        );
        assert_eq!(xml_plist_bundle_id("<key>CFBundleName</key>"), None);
        assert_eq!(
            xml_plist_bundle_id("<key>CFBundleIdentifier</key><string></string>"),
            None
        );
        assert!(is_catalog_mac_id("COM.microsoft.vscode"));
        assert!(!is_catalog_mac_id("com.apple.Safari"));
    }

    #[test]
    fn jetbrains_dir_names() {
        let idea = entry("idea").unwrap().jb.as_ref().unwrap();
        let ce = entry("idea-ce").unwrap().jb.as_ref().unwrap();
        assert!(jb_dir_matches("IntelliJ IDEA 2024.3.1", idea.dirs));
        assert!(jb_dir_matches("IntelliJ IDEA Ultimate", idea.dirs));
        assert!(jb_dir_matches("IntelliJ IDEA", idea.dirs));
        assert!(!jb_dir_matches(
            "IntelliJ IDEA Community Edition 2024.3",
            idea.dirs
        ));
        assert!(jb_dir_matches(
            "IntelliJ IDEA Community Edition 2024.3",
            ce.dirs
        ));
        assert!(!jb_dir_matches("IntelliJ IDEA 2024.3", ce.dirs));
        assert!(!jb_dir_matches("GoLandX", &["GoLand"]));
        assert!(!jb_dir_matches("GoLand beta", &["GoLand"]));
        assert!(jb_dir_matches("goland 2025.1", &["GoLand"]));
    }

    #[test]
    fn windows_exe_matching() {
        let vscode = entry("vscode").unwrap();
        let insiders = entry("vscode-insiders").unwrap();
        let idea = entry("idea").unwrap();
        let ce = entry("idea-ce").unwrap();
        let p = r"C:\Users\me\AppData\Local\Programs\Microsoft VS Code\Code.exe";
        assert!(win_exe_matches(vscode, p));
        assert!(!win_exe_matches(insiders, p));
        assert!(win_exe_matches(
            insiders,
            r"C:\Program Files\Microsoft VS Code Insiders\Code - Insiders.exe"
        ));
        let u = r"C:\Program Files\JetBrains\IntelliJ IDEA 2024.3\bin\idea64.exe";
        let c = r"C:\Program Files\JetBrains\IntelliJ IDEA Community Edition 2024.3\bin\idea64.exe";
        assert!(win_exe_matches(idea, u) && !win_exe_matches(ce, u));
        assert!(win_exe_matches(ce, c) && !win_exe_matches(idea, c));
        assert!(!win_exe_matches(idea, r"C:\tmp\idea64.exe"));
    }

    #[test]
    fn windows_registry_parsing() {
        let out = "\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{1}_is1\r\n    DisplayIcon    REG_SZ    \"C:\\Program Files\\Microsoft VS Code\\Code.exe\",0\r\n\r\nHKEY_LOCAL_MACHINE\\...\\GoLand\r\n    InstallLocation    REG_EXPAND_SZ    %ProgramFiles%\\JetBrains\\GoLand 2024.3\r\n    Empty    REG_SZ    \r\n\r\nEnd of search: 2 match(es) found.\r\n";
        let vals = parse_reg_values(out);
        assert_eq!(
            vals,
            [
                r#""C:\Program Files\Microsoft VS Code\Code.exe",0"#,
                r"%ProgramFiles%\JetBrains\GoLand 2024.3",
            ]
        );
        assert_eq!(
            clean_reg_path(&vals[0]),
            r"C:\Program Files\Microsoft VS Code\Code.exe"
        );
        assert_eq!(clean_reg_path(r"C:\x\idea64.exe,0"), r"C:\x\idea64.exe");
        assert_eq!(clean_reg_path(r"C:\a,b\x.exe"), r"C:\a,b\x.exe");
        let lookup = |k: &str| (k == "ProgramFiles").then(|| r"C:\Program Files".to_string());
        assert_eq!(
            expand_env(&vals[1], lookup),
            r"C:\Program Files\JetBrains\GoLand 2024.3"
        );
        assert_eq!(expand_env("100% %NOPE% %%", lookup), "100% %NOPE% %%");
        assert_eq!(
            script_exe(
                "@echo off\r\nstart \"\" \"C:\\Users\\me\\AppData\\Local\\Programs\\GoLand\\bin\\goland64.exe\" %*\r\n"
            )
            .as_deref(),
            Some(r"C:\Users\me\AppData\Local\Programs\GoLand\bin\goland64.exe")
        );
        assert_eq!(script_exe("start \"\" goland64.exe %*"), None);
    }

    /// Manual smoke test: `cargo test editors::tests::smoke_detect -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn smoke_detect() {
        let t = std::time::Instant::now();
        let list = block(editors_list(true)).unwrap();
        println!("detected {} editors in {:?}", list.len(), t.elapsed());
        for e in &list {
            println!("{}", serde_json::to_string(e).unwrap());
        }
        let found = installed(false);
        for f in &found {
            println!("{:<16} {:?}", f.entry.id, f.launcher);
        }
        let t = std::time::Instant::now();
        let mdfind = mdfind_apps();
        println!("mdfind: {} apps in {:?}", mdfind.len(), t.elapsed());
    }

    fn block<T>(f: impl std::future::Future<Output = T>) -> T {
        tauri::async_runtime::block_on(f)
    }
}
