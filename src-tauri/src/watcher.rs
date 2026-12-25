//! Recursive project watcher. Changes are batched (debounced) and emitted to
//! the frontend as `fs-changed` events so the explorer, editor and notebook
//! views pick up edits made by Claude Code, the terminal or other tools.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::time::{Duration, Instant};

use notify::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use tauri::{AppHandle, Emitter};

/// Path components whose changes are pure noise for the UI.
const NOISY: &[&str] = &[
    ".git",
    "node_modules",
    "__pycache__",
    ".mypy_cache",
    ".ruff_cache",
    ".pytest_cache",
    ".venv",
    "__marimo__",
    ".DS_Store",
];

const DEBOUNCE: Duration = Duration::from_millis(120);
const MAX_LATENCY: Duration = Duration::from_millis(600);

pub struct ProjectWatcher {
    // Dropping the watcher closes the channel, which ends the batching thread.
    _watcher: RecommendedWatcher,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct FsChangeBatch {
    root: String,
    paths: Vec<String>,
}

/// Changes *inside* noisy directories are dropped; the directories themselves
/// (e.g. a newly created `.venv`) are still reported.
fn is_noisy(root: &Path, path: &Path) -> bool {
    let rel = path.strip_prefix(root).unwrap_or(path);
    if rel.file_name().is_some_and(|n| n == ".DS_Store") {
        return true;
    }
    rel.parent().is_some_and(|parent| {
        parent
            .components()
            .any(|c| NOISY.contains(&c.as_os_str().to_string_lossy().as_ref()))
    })
}

pub fn start(app: AppHandle, root: PathBuf) -> Result<ProjectWatcher, String> {
    let (tx, rx) = mpsc::channel::<notify::Result<notify::Event>>();
    let mut watcher =
        notify::recommended_watcher(tx).map_err(|e| format!("Cannot watch project: {e}"))?;
    watcher
        .watch(&root, RecursiveMode::Recursive)
        .map_err(|e| format!("Cannot watch project: {e}"))?;

    std::thread::Builder::new()
        .name("fs-watcher".into())
        .spawn(move || {
            let root_str = root.to_string_lossy().into_owned();
            let mut pending: BTreeSet<PathBuf> = BTreeSet::new();
            let mut batch_started = Instant::now();
            loop {
                // Block for the first event of a batch, then drain until quiet
                // (or until MAX_LATENCY so a constant stream still flushes).
                let first = if pending.is_empty() {
                    match rx.recv() {
                        Ok(ev) => {
                            batch_started = Instant::now();
                            Some(ev)
                        }
                        Err(_) => return,
                    }
                } else {
                    let remaining = MAX_LATENCY.saturating_sub(batch_started.elapsed());
                    match rx.recv_timeout(DEBOUNCE.min(remaining)) {
                        Ok(ev) => Some(ev),
                        Err(RecvTimeoutError::Timeout) => None,
                        Err(RecvTimeoutError::Disconnected) => return,
                    }
                };
                match first {
                    Some(Ok(event)) => {
                        if matches!(event.kind, EventKind::Access(_)) {
                            continue;
                        }
                        for p in event.paths {
                            if !is_noisy(&root, &p) {
                                pending.insert(p);
                            }
                        }
                    }
                    Some(Err(_)) => {}
                    None => {
                        let paths: Vec<String> = std::mem::take(&mut pending)
                            .into_iter()
                            .map(|p| p.to_string_lossy().into_owned())
                            .collect();
                        let _ = app.emit(
                            "fs-changed",
                            FsChangeBatch {
                                root: root_str.clone(),
                                paths,
                            },
                        );
                    }
                }
            }
        })
        .map_err(|e| e.to_string())?;

    Ok(ProjectWatcher { _watcher: watcher })
}
