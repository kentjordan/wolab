//! Python helper processes ("sidecars"): scripts embedded in the app, written
//! to the app data folder and run with `uv run --script`.
//!
//! Every script comes with a lock file holding the exact versions of its
//! dependencies (`npm run lock:sidecars` updates them). A start therefore never
//! waits for a new release to download, and works offline after the first use.

use std::path::{Path, PathBuf};
use std::process::Command;

use tauri::{AppHandle, Manager};

use crate::{env, process};

/// The Python of all sidecars, whichever one the user picks for their projects.
pub const PYTHON: &str = "3.13";

pub struct Sidecar {
    pub file: &'static str,
    pub source: &'static str,
    pub lock: &'static str,
}

/// A script in `resources/` together with its lock file.
macro_rules! sidecar {
    ($file:literal) => {
        $crate::sidecar::Sidecar {
            file: $file,
            source: include_str!(concat!("../resources/", $file)),
            lock: include_str!(concat!("../resources/", $file, ".lock")),
        }
    };
}
pub(crate) use sidecar;

impl Sidecar {
    /// Write the script and its lock file to the app data folder, if they
    /// changed since the last version of the app.
    pub fn install(&self, app: &AppHandle) -> Result<PathBuf, String> {
        let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let script = dir.join(self.file);
        write_if_changed(&dir.join(format!("{}.lock", self.file)), self.lock)?;
        write_if_changed(&script, self.source)?;
        Ok(script)
    }
}

fn write_if_changed(path: &Path, content: &str) -> Result<(), String> {
    if std::fs::read_to_string(path).ok().as_deref() == Some(content) {
        return Ok(());
    }
    // Replace the file in one step: another window may be starting it right now.
    let tmp = path.with_extension(format!("tmp-{}", std::process::id()));
    std::fs::write(&tmp, content)
        .and_then(|_| std::fs::rename(&tmp, path))
        .map_err(|e| format!("Cannot write {}: {e}", path.display()))
}

/// The uv that comes with the app, or the one on PATH in a development build.
pub fn uv() -> Option<PathBuf> {
    env::bundled_tools()
        .map(|dir| dir.join("uv"))
        .or_else(|| env::which("uv"))
}

/// How uv runs a script: with its locked dependencies, and with a Python
/// of uv's own, so that it doesn't matter what is installed.
const SCRIPT: [&str; 5] = [
    "--managed-python",
    "--python",
    PYTHON,
    "--frozen",
    "--script",
];

/// `uv run` for an installed sidecar script, with its locked dependencies.
pub fn uv_run(uv: &Path, script: &Path) -> Command {
    let mut cmd = process::command(uv);
    cmd.args(["run", "--no-project"])
        .args(SCRIPT)
        .arg(script)
        .env("PYTHONUNBUFFERED", "1")
        // The sidecar has its own environment, not the project's or the app's.
        .env_remove("VIRTUAL_ENV");
    cmd
}
