//! The setup window. wolab brings uv along, and uv downloads the rest: Python and
//! the packages behind Claude Code, Jupyter and the data previews. When something
//! is missing at the start, this window comes first and wolab's own window opens
//! after it. Later it is in the menu.

use std::collections::HashMap;
use std::io::{BufRead, BufReader};
use std::path::Path;
use std::sync::mpsc;
use std::time::Duration;

use portable_pty::{CommandBuilder, PtySize, native_pty_system};
use serde::Serialize;
use tauri::ipc::Channel;
use tauri::{AppHandle, Emitter, Manager, WebviewWindow, WebviewWindowBuilder};

use crate::sidecar::{self, Sidecar};
use crate::{AppState, claude, data, env, jupyter, process, python};

/// What uv installs besides the Python for the user's projects.
const HELPERS: [(&str, &Sidecar); 3] = [
    ("claude", &claude::BRIDGE),
    ("jupyter", &jupyter::HOST),
    ("data", &data::SERVICE),
];

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SetupStatus {
    /// "python", "claude", "jupyter" and "data", if they aren't there.
    missing: Vec<&'static str>,
    /// The Python version for new projects.
    python: String,
}

#[derive(Serialize, Clone)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum InstallEvent {
    Start {
        id: &'static str,
    },
    /// How much of the part has been downloaded.
    Progress {
        bytes: u64,
    },
    Done {
        id: &'static str,
    },
}

/// Open the first window: the setup when something is missing, else wolab itself.
pub fn start(app: AppHandle) {
    std::thread::spawn(move || {
        let (tx, rx) = mpsc::channel();
        let handle = app.clone();
        std::thread::spawn(move || tx.send(missing(&handle)));
        // This takes a moment, unless another copy of wolab is installing something.
        let missing = rx.recv_timeout(Duration::from_secs(10)).unwrap_or_default();
        open(&app, if missing.is_empty() { "main" } else { "setup" });
    });
}

/// Show a window of `tauri.conf.json`.
pub fn open(app: &AppHandle, label: &str) {
    let result = match app.get_webview_window(label) {
        Some(window) => window.set_focus(),
        None => app
            .config()
            .app
            .windows
            .iter()
            .find(|w| w.label == label)
            .ok_or(tauri::Error::WindowNotFound)
            .and_then(|config| WebviewWindowBuilder::from_config(app, config)?.build())
            .map(show_anyway),
    };
    if let Err(e) = result {
        eprintln!("Cannot open the window {label}: {e}");
    }
}

/// A window shows itself once its page is there (`fit_window`). It must not stay hidden
/// if that goes wrong.
fn show_anyway(window: WebviewWindow) {
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(5));
        if window.is_visible().is_ok_and(|visible| !visible) {
            let _ = window.show();
        }
    });
}

/// What has to be downloaded.
fn missing(app: &AppHandle) -> Vec<&'static str> {
    // Without uv, in a development build, the features that need it say so themselves.
    let Some(uv) = sidecar::uv() else {
        return Vec::new();
    };
    std::thread::scope(|s| {
        let python = s.spawn(|| python::is_installed(&uv, &python::default_version()));
        let helpers = HELPERS.map(|(id, helper)| (id, s.spawn(|| helper.is_ready(app, &uv))));
        [("python", python)]
            .into_iter()
            .chain(helpers)
            .filter_map(|(id, check)| (!check.join().unwrap_or(false)).then_some(id))
            .collect()
    })
}

#[tauri::command]
pub async fn setup_status(app: AppHandle) -> Result<SetupStatus, String> {
    tauri::async_runtime::spawn_blocking(move || SetupStatus {
        missing: missing(&app),
        python: python::default_version(),
    })
    .await
    .map_err(|e| e.to_string())
}

/// Download what is missing. `python` is the version for the user's projects.
#[tauri::command]
pub async fn setup_install(
    app: AppHandle,
    python: String,
    on_event: Channel<InstallEvent>,
) -> Result<(), String> {
    if !python::is_version(&python) {
        return Err(format!("Not a Python version: {python}"));
    }
    let uv = sidecar::uv().ok_or("uv was not found.")?;
    tauri::async_runtime::spawn_blocking(move || {
        let step = |id: &'static str, args: &[String]| {
            let _ = on_event.send(InstallEvent::Start { id });
            run_uv(&app, &uv, args, &|bytes| {
                let _ = on_event.send(InstallEvent::Progress { bytes });
            })?;
            let _ = on_event.send(InstallEvent::Done { id });
            Ok::<_, String>(())
        };
        // For the projects and for the helpers, which can be the same one. Without a
        // `python3.13` command for the whole Mac.
        let install = ["python", "install", "--no-bin", &python, sidecar::PYTHON];
        step("python", &install.map(str::to_owned))?;
        python::set_default_version(&python)?;
        for (id, helper) in HELPERS {
            step(id, &helper.sync_args(&app)?)?;
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn setup_open(app: AppHandle) {
    open(&app, "setup");
}

/// Go on in wolab's own window, with or without the missing parts.
#[tauri::command]
pub async fn setup_close(app: AppHandle) {
    open(&app, "main");
    let _ = app.emit_to("main", "setup-closed", ());
    // The setup stays until the other window has drawn its page and is there.
    std::thread::spawn(move || {
        let is_there = |label| {
            app.get_webview_window(label)
                .is_none_or(|w| w.is_visible().unwrap_or(true))
        };
        for _ in 0..500 {
            if is_there("main") {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        if let Some(window) = app.get_webview_window("setup") {
            let _ = window.close();
        }
    });
}

/// Stop a running download.
pub fn cancel(app: &AppHandle) {
    if let Some(pid) = app.state::<AppState>().setup.lock().unwrap().take() {
        process::terminate_pid(pid, Duration::from_secs(2));
    }
}

/// Run uv in a terminal of its own: only there it tells how far its downloads are.
fn run_uv(
    app: &AppHandle,
    uv: &Path,
    args: &[String],
    on_bytes: &dyn Fn(u64),
) -> Result<(), String> {
    let size = PtySize {
        rows: 60,
        cols: 160,
        pixel_width: 0,
        pixel_height: 0,
    };
    let pty = native_pty_system()
        .openpty(size)
        .map_err(|e| e.to_string())?;
    let mut cmd = CommandBuilder::new(uv);
    cmd.args(args);
    cmd.env("PATH", env::install_path());
    cmd.env("TERM", "xterm-256color");
    cmd.env_remove("NO_COLOR");
    cmd.env_remove("VIRTUAL_ENV");
    let mut child = pty
        .slave
        .spawn_command(cmd)
        .map_err(|e| format!("Cannot run uv: {e}"))?;
    drop(pty.slave);
    let running = &app.state::<AppState>().setup;
    *running.lock().unwrap() = child.process_id();

    let mut output = BufReader::new(pty.master.try_clone_reader().map_err(|e| e.to_string())?);
    let mut downloads: HashMap<String, u64> = HashMap::new();
    let (mut raw, mut last, mut messages) = (Vec::new(), String::new(), Vec::new());
    while output.read_until(b'\r', &mut raw).is_ok_and(|n| n > 0) {
        // A line of text ends with \r\n, a drawing of the progress bars with \r alone.
        if raw[0] == b'\n' {
            messages.push(last);
        }
        last = plain(&String::from_utf8_lossy(&raw));
        raw.clear();
        let bars = bars(&last);
        if !bars.is_empty() {
            downloads.extend(bars);
            on_bytes(downloads.values().sum());
        }
    }
    let status = child.wait().map_err(|e| e.to_string())?;
    *running.lock().unwrap() = None;
    if status.success() {
        return Ok(());
    }
    let error = messages.iter().rposition(|m| m.starts_with("error"));
    Err(messages[error.unwrap_or(messages.len().saturating_sub(8))..].join("\n"))
}

/// Text without the codes that move the cursor and set colours.
fn plain(text: &str) -> String {
    let mut out = String::new();
    let mut chars = text.chars();
    while let Some(c) = chars.next() {
        if c != '\u{1b}' {
            out.push(c);
        } else if chars.next() == Some('[') {
            // Until the letter that ends the code.
            chars.by_ref().find(|c| c.is_ascii_alphabetic());
        }
    }
    out.trim_matches(['\r', '\n', ' ']).to_owned()
}

/// The downloads in a drawing of uv's progress bars and how many bytes of each are
/// there: "jedi      ------------ 1011.56 KiB/1.50 MiB".
fn bars(text: &str) -> Vec<(String, u64)> {
    // The name of a Python comes with "(download)".
    let words: Vec<&str> = text
        .split_whitespace()
        .filter(|w| !w.starts_with('('))
        .collect();
    let bar = |w: &[&str]| {
        let [name, bar, amount, unit] = w else {
            return None;
        };
        if bar.len() < 10 || !bar.bytes().all(|b| b == b'-') {
            return None;
        }
        let unit = match unit.split('/').next()? {
            "B" => 1.0,
            "KiB" => 1024.0,
            "MiB" => 1024.0 * 1024.0,
            "GiB" => 1024.0 * 1024.0 * 1024.0,
            _ => return None,
        };
        Some((
            (*name).to_owned(),
            (amount.parse::<f64>().ok()? * unit) as u64,
        ))
    };
    words.windows(4).filter_map(bar).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn progress_is_read_from_uv() {
        let drawing = "\u{1b}[2K\u{1b}[1A\u{1b}[37m⠼\u{1b}[0m \u{1b}[2mPreparing packages...\u{1b}[0m (1/3)   \
            \u{1b}[2mjedi      \u{1b}[0m \u{1b}[32m-------------------\u{1b}[30m\u{1b}[2m-----------\u{1b}[0m\u{1b}[0m 1011.50 KiB/1.50 MiB  \
            \u{1b}[2mpyarrow   \u{1b}[0m \u{1b}[32m\u{1b}[30m\u{1b}[2m------------------------------\u{1b}[0m\u{1b}[0m 0 B/37.00 MiB\r";
        assert_eq!(
            bars(&plain(drawing)),
            [("jedi".to_owned(), 1_035_776), ("pyarrow".to_owned(), 0)]
        );
        let python = "cpython-3.13.15-macos-aarch64-none (download) ---------- 512 B/24.00 MiB";
        assert_eq!(
            bars(python),
            [("cpython-3.13.15-macos-aarch64-none".to_owned(), 512)]
        );
        assert!(bars("Resolved 30 packages in 12ms").is_empty());
    }
}
