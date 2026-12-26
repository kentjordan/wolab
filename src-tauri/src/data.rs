//! Data service sidecar (`resources/data_service.py`): previews and profiles
//! datasets (CSV/TSV, Parquet, Feather/Arrow, JSONL, Excel, SQLite, DuckDB)
//! with DuckDB in Python, so the UI only ever receives one page of rows or a
//! summary. Started on first use with `uv run --script` and kept alive; requests
//! are JSON-RPC lines.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::time::Duration;

use serde_json::{Value, json};
use tauri::{AppHandle, State};

use crate::sidecar::{self, Sidecar, sidecar};
use crate::{AppState, fs_ops};

pub const SERVICE: Sidecar = sidecar!("data_service.py");
const TIMEOUT: Duration = Duration::from_secs(180);

type Pending = Arc<Mutex<HashMap<u64, mpsc::Sender<Value>>>>;

struct Service {
    child: Child,
    stdin: ChildStdin,
    pending: Pending,
}

#[derive(Default)]
pub struct DataManager {
    service: Mutex<Option<Service>>,
    next_id: AtomicU64,
}

impl DataManager {
    pub fn take_child(&self) -> Option<Child> {
        self.service.lock().unwrap().take().map(|s| s.child)
    }
}

fn spawn(app: &AppHandle) -> Result<Service, String> {
    let uv = sidecar::uv().ok_or(
        "The data viewer needs uv (https://docs.astral.sh/uv/) to run its DuckDB service.",
    )?;
    let mut cmd = SERVICE.command(app, &uv)?;
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Cannot start the data service: {e}"))?;
    let stdin = child.stdin.take().ok_or("data service stdin unavailable")?;
    let stdout = child
        .stdout
        .take()
        .ok_or("data service stdout unavailable")?;
    let pending: Pending = Arc::default();
    let reader_pending = pending.clone();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines() {
            let Ok(line) = line else { break };
            let Ok(msg) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            let Some(id) = msg.get("id").and_then(Value::as_u64) else {
                continue; // the {"ready": true} banner
            };
            if let Some(tx) = reader_pending.lock().unwrap().remove(&id) {
                let _ = tx.send(msg);
            }
        }
        // The service exited: fail everything still waiting.
        for (_, tx) in reader_pending.lock().unwrap().drain() {
            let _ = tx.send(json!({ "error": "The data service stopped" }));
        }
    });
    Ok(Service {
        child,
        stdin,
        pending,
    })
}

/// Validate every path the request refers to (top-level `path` or `source.path`).
fn validate_paths(state: &AppState, params: &mut Value) -> Result<(), String> {
    for ptr in ["/path", "/source/path"] {
        if let Some(Value::String(p)) = params.pointer_mut(ptr) {
            *p = fs_ops::resolve_in_project(state, p)?
                .to_string_lossy()
                .into_owned();
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn data_request(
    app: AppHandle,
    state: State<'_, AppState>,
    method: String,
    mut params: Value,
) -> Result<Value, String> {
    validate_paths(&state, &mut params)?;
    let id = state.data.next_id.fetch_add(1, Ordering::SeqCst) + 1;
    let (tx, rx) = mpsc::channel();
    {
        let mut guard = state.data.service.lock().unwrap();
        let alive = guard
            .as_mut()
            .is_some_and(|s| matches!(s.child.try_wait(), Ok(None)));
        if !alive {
            *guard = Some(spawn(&app)?);
        }
        let svc = guard.as_mut().unwrap();
        svc.pending.lock().unwrap().insert(id, tx);
        let line = json!({ "id": id, "method": method, "params": params }).to_string() + "\n";
        if let Err(e) = svc
            .stdin
            .write_all(line.as_bytes())
            .and_then(|_| svc.stdin.flush())
        {
            svc.pending.lock().unwrap().remove(&id);
            *guard = None;
            return Err(format!("The data service is not available: {e}"));
        }
    }
    let reply = tauri::async_runtime::spawn_blocking(move || rx.recv_timeout(TIMEOUT))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|_| "The data service did not answer in time".to_string())?;
    if let Some(err) = reply.get("error").and_then(Value::as_str) {
        return Err(err.to_owned());
    }
    Ok(reply.get("result").cloned().unwrap_or(Value::Null))
}
