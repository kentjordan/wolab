//! Jupyter for `.ipynb` notebooks.
//!
//! A Python sidecar (`resources/jupyter_host.py`) runs the project's Jupyter
//! server, or connects to another one, and drives the notebooks' kernels
//! through it. It speaks JSON lines; this module only manages the process and
//! forwards lines to the UI, which owns the notebook documents and routes
//! requests and events.

use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Stdio};
use std::sync::Mutex;
use std::time::Duration;

use serde::Serialize;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State};

use crate::sidecar::{self, Sidecar, sidecar};
use crate::{AppState, env, process};

const HOST: Sidecar = sidecar!("jupyter_host.py");
/// Time for the host to stop its Jupyter server and the kernels.
const STOP_GRACE: Duration = Duration::from_secs(9);

#[derive(Serialize, Clone)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum JupyterEvent {
    Line { line: String },
    Stderr { line: String },
    Exit { code: Option<i32> },
}

struct HostProcess {
    id: String,
    child: Child,
    stdin: ChildStdin,
}

#[derive(Default)]
pub struct JupyterManager {
    host: Mutex<Option<HostProcess>>,
}

impl JupyterManager {
    pub fn take_child(&self) -> Option<Child> {
        self.host.lock().unwrap().take().map(|h| {
            // Closing stdin asks the host to stop its server and kernels.
            drop(h.stdin);
            h.child
        })
    }
}

/// Start the Jupyter host (replacing a previous one); returns its id.
#[tauri::command]
pub async fn jupyter_start(
    app: AppHandle,
    state: State<'_, AppState>,
    on_event: Channel<JupyterEvent>,
) -> Result<String, String> {
    let script = HOST.install(&app)?;
    let uv = env::which("uv")
        .ok_or("Jupyter notebooks need uv to run the Jupyter server. Install it from https://docs.astral.sh/uv/ and try again.")?;
    if let Some(mut old) = state.jupyter.take_child() {
        std::thread::spawn(move || process::terminate_after(&mut old, STOP_GRACE));
    }

    let mut cmd = sidecar::uv_run(&uv, &script);
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Cannot start Jupyter: {e}"))?;
    let stdin = child.stdin.take().ok_or("Jupyter host stdin unavailable")?;
    let stdout = child
        .stdout
        .take()
        .ok_or("Jupyter host stdout unavailable")?;
    let stderr = child
        .stderr
        .take()
        .ok_or("Jupyter host stderr unavailable")?;
    let id = uuid::Uuid::new_v4().to_string();
    *state.jupyter.host.lock().unwrap() = Some(HostProcess {
        id: id.clone(),
        child,
        stdin,
    });

    let err_channel = on_event.clone();
    std::thread::spawn(move || {
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            let _ = err_channel.send(JupyterEvent::Stderr { line });
        }
    });

    let host_id = id.clone();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if line.trim().is_empty() {
                continue;
            }
            if on_event.send(JupyterEvent::Line { line }).is_err() {
                break;
            }
        }
        let state = app.state::<AppState>();
        let mut guard = state.jupyter.host.lock().unwrap();
        let ours = guard.as_ref().is_some_and(|h| h.id == host_id);
        let proc = if ours { guard.take() } else { None };
        drop(guard);
        let code = proc.and_then(|h| {
            let HostProcess {
                mut child, stdin, ..
            } = h;
            drop(stdin);
            process::terminate_after(&mut child, STOP_GRACE);
            child.wait().ok()
        });
        let _ = on_event.send(JupyterEvent::Exit {
            code: code.and_then(|s| s.code()),
        });
    });
    Ok(id)
}

/// Write one JSON request line to the Jupyter host.
#[tauri::command]
pub async fn jupyter_send(state: State<'_, AppState>, message: String) -> Result<(), String> {
    let mut guard = state.jupyter.host.lock().unwrap();
    let host = guard.as_mut().ok_or("Jupyter is not running")?;
    let mut line = message.replace('\n', " ");
    line.push('\n');
    host.stdin
        .write_all(line.as_bytes())
        .and_then(|_| host.stdin.flush())
        .map_err(|e| format!("Cannot reach the Jupyter host: {e}"))
}

#[tauri::command]
pub async fn jupyter_stop(state: State<'_, AppState>) -> Result<(), String> {
    if let Some(mut child) = state.jupyter.take_child() {
        tauri::async_runtime::spawn_blocking(move || {
            process::terminate_after(&mut child, STOP_GRACE);
        });
    }
    Ok(())
}
