//! Process environment helpers.
//!
//! GUI apps on macOS do not inherit the user's shell `PATH`, so tools such as
//! `claude`, `marimo`, `uv` or Homebrew binaries would be invisible when the app
//! is launched from Finder. We capture the login shell's `PATH` once and use it
//! for every process we spawn.

use std::collections::HashSet;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::LazyLock;
use std::time::{Duration, Instant};

static SEARCH_PATH: LazyLock<String> = LazyLock::new(compute_search_path);

/// Variables identifying a parent Claude Code session (when the IDE itself is
/// launched from one). They must not leak into processes we spawn: the agent
/// would start as that session's child (slower startup, different tools) and
/// terminals would think they run inside Claude Code. User configuration
/// variables (e.g. CLAUDE_CODE_USE_BEDROCK) are deliberately kept.
pub const SCRUBBED_VARS: &[&str] = &[
    "CLAUDECODE",
    "CLAUDE_PID",
    "CLAUDE_EFFORT",
    "CLAUDE_AGENT_SDK_VERSION",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_CODE_SSE_PORT",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_CHILD_SESSION",
    "CLAUDE_CODE_SESSION_ATTENDED",
    "CLAUDE_CODE_MESSAGING_SOCKET",
    "CLAUDE_CODE_MESSAGING_TOKEN",
    "CLAUDE_CODE_TASK_LIST_ID",
    "CLAUDE_CODE_CHILD_NOTES_DIR",
    "CLAUDE_CODE_EXECPATH",
    "CLAUDE_CODE_STARTER_READS_FOLDER_SETTINGS",
];

/// Start resolving the login-shell PATH in the background so the first spawn is fast.
pub fn warm_up() {
    std::thread::spawn(|| {
        LazyLock::force(&SEARCH_PATH);
    });
}

pub fn search_path() -> &'static str {
    &SEARCH_PATH
}

pub fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
}

pub fn user_shell() -> String {
    std::env::var("SHELL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| {
            if cfg!(windows) {
                "powershell.exe".into()
            } else {
                "/bin/zsh".into()
            }
        })
}

/// Find an executable on the augmented search path.
pub fn which(name: &str) -> Option<PathBuf> {
    if name.contains('/') {
        let p = PathBuf::from(name);
        return is_executable(&p).then_some(p);
    }
    let sep = if cfg!(windows) { ';' } else { ':' };
    for dir in search_path().split(sep).filter(|d| !d.is_empty()) {
        let candidate = Path::new(dir).join(name);
        let placeholder = !*DEVELOPER_TOOLS && candidate == Path::new("/usr/bin/python3");
        if is_executable(&candidate) && !placeholder {
            return Some(candidate);
        }
        if cfg!(windows) {
            let exe = Path::new(dir).join(format!("{name}.exe"));
            if is_executable(&exe) {
                return Some(exe);
            }
        }
    }
    None
}

/// Whether Apple's developer tools are there. Every Mac has a `/usr/bin/python3`, a
/// `/usr/bin/git` and so on, but without the tools they are placeholders: they only
/// open a window that offers to install them.
static DEVELOPER_TOOLS: LazyLock<bool> = LazyLock::new(|| {
    !cfg!(target_os = "macos")
        || Command::new("/usr/bin/xcode-select")
            .arg("-p")
            .output()
            .is_ok_and(|o| o.status.success())
});

/// The search path for uv when it installs something. With a new Python it calls
/// `install_name_tool`, which must not be a placeholder.
pub fn install_path() -> String {
    let dirs = search_path().split(':');
    dirs.filter(|dir| *DEVELOPER_TOOLS || *dir != "/usr/bin")
        .collect::<Vec<_>>()
        .join(":")
}

/// Where the app keeps uv. A development build has none and uses the one on PATH.
pub fn bundled_tools() -> Option<PathBuf> {
    let dir = std::env::current_exe()
        .ok()?
        .parent()?
        .parent()?
        .join("Helpers");
    dir.is_dir().then_some(dir)
}

pub fn is_executable(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn compute_search_path() -> String {
    let sep = if cfg!(windows) { ";" } else { ":" };
    let mut parts: Vec<String> = Vec::new();
    if let Some(login) = login_shell_path() {
        parts.extend(login.split(sep).map(str::to_owned));
    }
    if let Ok(current) = std::env::var("PATH") {
        parts.extend(current.split(sep).map(str::to_owned));
    }
    if let Some(home) = home_dir() {
        for rel in [".local/bin", ".cargo/bin"] {
            parts.push(home.join(rel).to_string_lossy().into_owned());
        }
    }
    if cfg!(unix) {
        for p in [
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "/usr/bin",
            "/bin",
            "/usr/sbin",
            "/sbin",
        ] {
            parts.push(p.to_owned());
        }
    }
    // Last, so that a uv of the user's own goes first.
    if let Some(dir) = bundled_tools() {
        parts.push(dir.to_string_lossy().into_owned());
    }
    let mut seen = HashSet::new();
    parts
        .into_iter()
        .filter(|p| !p.is_empty() && seen.insert(p.clone()))
        .collect::<Vec<_>>()
        .join(sep)
}

#[cfg(unix)]
fn login_shell_path() -> Option<String> {
    const MARK: &str = "__AGENTIC_NB_PATH__";
    let shell = user_shell();
    let script = if shell.ends_with("fish") {
        format!("printf '\\n{MARK}%s{MARK}\\n' (string join : $PATH)")
    } else {
        format!("printf '\\n{MARK}%s{MARK}\\n' \"$PATH\"")
    };
    let mut child = Command::new(&shell)
        .args(["-ilc", &script])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut stdout = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut out = String::new();
        let _ = stdout.read_to_string(&mut out);
        out
    });
    let deadline = Instant::now() + Duration::from_secs(6);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(20)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    let out = reader.join().ok()?;
    let start = out.find(MARK)? + MARK.len();
    let end = out[start..].find(MARK)? + start;
    let path = out[start..end].trim().to_owned();
    (!path.is_empty()).then_some(path)
}

#[cfg(not(unix))]
fn login_shell_path() -> Option<String> {
    None
}
