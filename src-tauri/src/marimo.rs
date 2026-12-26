//! marimo notebook server lifecycle.
//!
//! One `marimo edit <project>` server runs per open project. It serves every
//! notebook in the project; the frontend embeds `/?file=<path>` per notebook.
//! The server is started with `--watch` and `runtime.watcher_on_save=autorun`
//! so edits made on disk (by Claude Code, the code editor, git, ...) are
//! reloaded into the live session and the affected cells re-run by marimo.
//! `runtime.auto_reload=autorun` does the same for the modules they import.

use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Stdio};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::ipc::Channel;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::{AppState, http, process, python};

const STARTUP_TIMEOUT: Duration = Duration::from_secs(150);
const LOG_LINES: usize = 400;

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct MarimoInfo {
    /// Base URL, e.g. `http://localhost:41234`.
    url: String,
    port: u16,
    token: String,
    token_file: String,
    root: String,
    launcher: String,
    source: String,
    pid: u32,
    generation: u64,
}

struct MarimoServer {
    child: Child,
    info: MarimoInfo,
    /// Per-server state dir where marimo writes its host record (API token).
    state_dir: PathBuf,
    /// Token from the host record, for the `/api/marimo/v1` host API.
    host_token: Option<String>,
}

#[derive(Default)]
pub struct MarimoManager {
    server: Mutex<Option<MarimoServer>>,
    start_lock: Mutex<()>,
    log: Mutex<VecDeque<String>>,
    generation: AtomicU64,
    /// File recording the servers this app started (see `reap_orphans`).
    registry: Mutex<Option<PathBuf>>,
    /// Open host-API event streams (closed by shutting the socket down).
    subs: Mutex<HashMap<u64, TcpStream>>,
    next_sub: AtomicU64,
}

/// A marimo server started by some instance of this app.
#[derive(Serialize, Deserialize, Clone)]
struct ServerRecord {
    pid: u32,
    owner: u32,
    port: u16,
    token_file: String,
}

impl MarimoManager {
    /// Set up the server registry and stop servers left behind by app
    /// instances that died without shutting down (e.g. killed by `tauri dev`).
    pub fn init(&self, app: &AppHandle) {
        let Ok(dir) = app.path().app_cache_dir() else {
            return;
        };
        let dir = dir.join("marimo");
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("servers.json");
        *self.registry.lock().unwrap() = Some(path.clone());
        std::thread::spawn(move || reap_orphans(&path));
    }

    pub fn stop(&self) {
        if let Some(mut child) = self.take_child() {
            process::terminate(&mut child, Duration::from_secs(3));
        }
    }

    pub fn close_subscriptions(&self) {
        for (_, sub) in self.subs.lock().unwrap().drain() {
            let _ = sub.shutdown(std::net::Shutdown::Both);
        }
    }

    pub fn take_child(&self) -> Option<Child> {
        self.close_subscriptions();
        let server = self.server.lock().unwrap().take()?;
        let _ = std::fs::remove_dir_all(&server.state_dir);
        let child = server.child;
        self.update_registry(|records| records.retain(|r| r.pid != child.id()));
        Some(child)
    }

    fn update_registry(&self, f: impl FnOnce(&mut Vec<ServerRecord>)) {
        let Some(path) = self.registry.lock().unwrap().clone() else {
            return;
        };
        let mut records = read_registry(&path);
        f(&mut records);
        write_registry(&path, &records);
    }

    fn push_log(&self, line: String) {
        let mut log = self.log.lock().unwrap();
        if log.len() >= LOG_LINES {
            log.pop_front();
        }
        log.push_back(line);
    }

    fn log_tail(&self, n: usize) -> String {
        let log = self.log.lock().unwrap();
        let skip = log.len().saturating_sub(n);
        log.iter()
            .skip(skip)
            .cloned()
            .collect::<Vec<_>>()
            .join("\n")
    }
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct MarimoLogEvent {
    generation: u64,
    line: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct MarimoExitEvent {
    generation: u64,
}

fn read_registry(path: &Path) -> Vec<ServerRecord> {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn write_registry(path: &Path, records: &[ServerRecord]) {
    if let Ok(json) = serde_json::to_string_pretty(records) {
        let _ = std::fs::write(path, json);
    }
}

/// Stop servers whose owning app instance is gone, and forget dead entries.
/// Servers owned by another live instance are left alone.
fn reap_orphans(registry: &Path) {
    let mut keep = Vec::new();
    for rec in read_registry(registry) {
        let server_alive = process::is_alive(rec.pid);
        if process::is_alive(rec.owner) && rec.owner != std::process::id() && server_alive {
            keep.push(rec);
            continue;
        }
        if server_alive
            && process::command_line(rec.pid)
                .is_some_and(|c| c.contains("marimo") && c.contains(&rec.token_file))
        {
            process::terminate_pid(rec.pid, Duration::from_secs(3));
        }
        let _ = std::fs::remove_file(&rec.token_file);
    }
    // Token files are only needed while their server runs.
    if let Some(dir) = registry.parent()
        && let Ok(entries) = std::fs::read_dir(dir)
    {
        for entry in entries.flatten() {
            let path = entry.path();
            let is_token = entry.file_name().to_string_lossy().starts_with("token-");
            if is_token && !keep.iter().any(|r| Path::new(&r.token_file) == path) {
                let _ = std::fs::remove_file(&path);
            }
        }
    }
    write_registry(registry, &keep);
}

fn free_port() -> Result<u16, String> {
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
    Ok(listener.local_addr().map_err(|e| e.to_string())?.port())
}

fn health_ok(port: u16) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(400)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    if write!(
        stream,
        "GET /health HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\n\r\n"
    )
    .is_err()
    {
        return false;
    }
    let mut buf = [0u8; 16];
    let mut read = 0;
    while read < buf.len() {
        match stream.read(&mut buf[read..]) {
            Ok(0) | Err(_) => break,
            Ok(n) => read += n,
        }
    }
    let head = String::from_utf8_lossy(&buf[..read]);
    head.starts_with("HTTP/1.1 200") || head.starts_with("HTTP/1.0 200")
}

fn write_token_file(app: &AppHandle, port: u16, token: &str) -> Result<std::path::PathBuf, String> {
    // The cache dir has no spaces on macOS (unlike "Application Support"), which
    // keeps the path easy to pass to `marimo pair --token-file` in shell commands.
    let dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| e.to_string())?
        .join("marimo");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join(format!("token-{port}"));
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut f = opts.open(&path).map_err(|e| e.to_string())?;
    f.write_all(token.as_bytes()).map_err(|e| e.to_string())?;
    Ok(path)
}

fn spawn_log_reader(
    app: AppHandle,
    generation: u64,
    stream: impl Read + Send + 'static,
    signal_exit: bool,
) {
    std::thread::spawn(move || {
        let reader = BufReader::new(stream);
        for line in reader.lines() {
            let Ok(line) = line else { break };
            let state = app.state::<AppState>();
            state.marimo.push_log(line.clone());
            let _ = app.emit("marimo-log", MarimoLogEvent { generation, line });
        }
        if signal_exit {
            let _ = app.emit("marimo-exit", MarimoExitEvent { generation });
        }
    });
}

fn start_blocking(
    app: &AppHandle,
    root: &Path,
    restart: bool,
    theme: &str,
) -> Result<MarimoInfo, String> {
    let state = app.state::<AppState>();
    let mgr = &state.marimo;
    let _guard = mgr.start_lock.lock().unwrap();
    let root_str = root.to_string_lossy().into_owned();

    {
        let mut server = mgr.server.lock().unwrap();
        if let Some(s) = server.as_mut() {
            let alive = matches!(s.child.try_wait(), Ok(None));
            if alive && !restart && s.info.root == root_str {
                return Ok(s.info.clone());
            }
        }
        if let Some(mut s) = server.take() {
            process::terminate(&mut s.child, Duration::from_secs(3));
        }
    }

    let launcher = python::marimo_launcher(root).ok_or(
        "marimo was not found. Install it in the project (`uv add marimo` or `pip install marimo`) \
         or globally (`uv tool install marimo`).",
    )?;
    let port = free_port()?;
    let token = uuid::Uuid::new_v4().simple().to_string();
    let token_file = write_token_file(app, port, &token)?;

    let mut cmd = process::command(&launcher.program);
    cmd.args(&launcher.args)
        .args(["-y", "edit"])
        .arg(root)
        .args(["--headless", "--watch", "--host", "127.0.0.1", "--port"])
        .arg(port.to_string())
        .arg("--token-password-file")
        .arg(&token_file)
        .args([
            "--skip-update-check",
            "--no-sandbox",
            "--session-ttl",
            "120",
        ])
        // Re-run cells changed on disk (by Claude Code, the editor, git...).
        .args(["--config", "runtime.watcher_on_save=autorun"])
        .args(["--config", "runtime.auto_reload=autorun"])
        // Run notebooks when they open so outputs are live (marimo >= 0.26 defaults to false).
        .args(["--config", "runtime.auto_instantiate=true"])
        .arg("--config")
        .arg(format!("display.theme={theme}"))
        .current_dir(root)
        .env("PYTHONUNBUFFERED", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(venv) = python::find_venv(root) {
        cmd.env("VIRTUAL_ENV", venv);
    }
    // A private state dir so we can find this server's host record (API token).
    let state_dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| e.to_string())?
        .join("marimo")
        .join(format!("state-{port}"));
    let _ = std::fs::remove_dir_all(&state_dir);
    std::fs::create_dir_all(&state_dir).map_err(|e| e.to_string())?;
    cmd.env("XDG_STATE_HOME", &state_dir);

    mgr.log.lock().unwrap().clear();
    let generation = mgr.generation.fetch_add(1, Ordering::SeqCst) + 1;
    mgr.push_log(format!(
        "$ {} -y edit {} --watch --port {port} …",
        launcher.display(),
        root.display()
    ));
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Cannot start marimo ({}): {e}", launcher.display()))?;
    spawn_log_reader(app.clone(), generation, child.stdout.take().unwrap(), true);
    spawn_log_reader(app.clone(), generation, child.stderr.take().unwrap(), false);

    let info = MarimoInfo {
        url: format!("http://localhost:{port}"),
        port,
        token,
        token_file: token_file.to_string_lossy().into_owned(),
        root: root_str,
        launcher: launcher.display(),
        source: launcher.source.clone(),
        pid: child.id(),
        generation,
    };
    mgr.update_registry(|records| {
        records.retain(|r| process::is_alive(r.pid));
        records.push(ServerRecord {
            pid: info.pid,
            owner: std::process::id(),
            port,
            token_file: info.token_file.clone(),
        });
    });
    // Register immediately so the process is cleaned up even if the app quits mid-startup.
    *mgr.server.lock().unwrap() = Some(MarimoServer {
        child,
        info: info.clone(),
        state_dir: state_dir.clone(),
        host_token: None,
    });

    let started = Instant::now();
    loop {
        {
            let mut server = mgr.server.lock().unwrap();
            let Some(s) = server.as_mut().filter(|s| s.info.generation == generation) else {
                return Err("marimo startup was cancelled".into());
            };
            if let Ok(Some(status)) = s.child.try_wait() {
                server.take();
                drop(server);
                std::thread::sleep(Duration::from_millis(150)); // let log readers drain
                return Err(format!(
                    "marimo exited during startup ({status}).\n{}",
                    mgr.log_tail(25)
                ));
            }
        }
        if health_ok(port) {
            // The host record appears right after startup; it carries the API token.
            let token = wait_for_host_token(&state_dir, port, Duration::from_secs(10));
            if let Some(s) = mgr.server.lock().unwrap().as_mut() {
                s.host_token = token;
            }
            return Ok(info);
        }
        if started.elapsed() > STARTUP_TIMEOUT {
            mgr.stop();
            return Err(format!(
                "marimo did not start within {}s.\n{}",
                STARTUP_TIMEOUT.as_secs(),
                mgr.log_tail(25)
            ));
        }
        std::thread::sleep(Duration::from_millis(200));
    }
}

#[tauri::command]
pub async fn marimo_start(
    app: AppHandle,
    state: State<'_, AppState>,
    restart: Option<bool>,
    theme: Option<String>,
) -> Result<MarimoInfo, String> {
    let root = state.project_root().ok_or("No project is open")?;
    let theme = match theme.as_deref() {
        Some(t @ ("light" | "dark" | "system")) => t.to_owned(),
        _ => "dark".to_owned(),
    };
    tauri::async_runtime::spawn_blocking(move || {
        start_blocking(&app, &root, restart.unwrap_or(false), &theme)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn marimo_stop(state: State<'_, AppState>) -> Result<(), String> {
    let child = state.marimo.take_child();
    if let Some(mut child) = child {
        tauri::async_runtime::spawn_blocking(move || {
            process::terminate(&mut child, Duration::from_secs(3))
        })
        .await
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub async fn marimo_status(state: State<'_, AppState>) -> Result<Option<MarimoInfo>, String> {
    let mut server = state.marimo.server.lock().unwrap();
    Ok(server
        .as_mut()
        .and_then(|s| matches!(s.child.try_wait(), Ok(None)).then(|| s.info.clone())))
}

#[tauri::command]
pub async fn marimo_log(state: State<'_, AppState>) -> Result<Vec<String>, String> {
    Ok(state.marimo.log.lock().unwrap().iter().cloned().collect())
}

// ---------------------------------------------------------------------------
// Host API (`/api/marimo/v1`): the native notebook UI drives marimo's kernel
// through these commands. Rust owns the connection (host-record token), which
// avoids browser CORS/origin restrictions entirely.
// ---------------------------------------------------------------------------

const API: &str = "/api/marimo/v1";

fn wait_for_host_token(state_dir: &Path, port: u16, timeout: Duration) -> Option<String> {
    let dir = state_dir.join("marimo").join("hosts-v1");
    let needle = format!(":{port}/");
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if let Ok(entries) = std::fs::read_dir(&dir) {
            for entry in entries.flatten() {
                let Ok(text) = std::fs::read_to_string(entry.path()) else {
                    continue;
                };
                let Ok(record) = serde_json::from_str::<Value>(&text) else {
                    continue;
                };
                let same_server = record
                    .get("url")
                    .and_then(Value::as_str)
                    .is_some_and(|u| u.contains(&needle));
                if let (true, Some(token)) =
                    (same_server, record.get("token").and_then(Value::as_str))
                {
                    return Some(token.to_owned());
                }
            }
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    None
}

fn api_target(state: &AppState) -> Result<(u16, String), String> {
    let server = state.marimo.server.lock().unwrap();
    let s = server.as_ref().ok_or("The marimo server is not running")?;
    let token = s
        .host_token
        .clone()
        .ok_or("The marimo host API is not available for this server")?;
    Ok((s.info.port, token))
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

#[derive(Serialize)]
pub struct CatalogEntry {
    id: String,
    path: String,
    /// What its kernel is doing: "starting", "ready", "stopping" or "ended".
    runtime: Option<String>,
}

/// The notebooks the server knows (their ids change on every server start).
#[tauri::command]
pub async fn marimo_catalog(state: State<'_, AppState>) -> Result<Vec<CatalogEntry>, String> {
    let (port, token) = api_target(&state)?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut sse = http::open_sse(
            port,
            &format!("{API}/events"),
            &[("Authorization", format!("Bearer {token}"))],
        )?;
        let mut out: Vec<CatalogEntry> = Vec::new();
        let started = Instant::now();
        while let Some(ev) = sse.next_event() {
            let data: Value = serde_json::from_str(&ev.data).unwrap_or_default();
            let v = data.get(&ev.event).unwrap_or(&data);
            let text = |at| v.pointer(at).and_then(Value::as_str).map(str::to_owned);
            match ev.event.as_str() {
                "notebook" => {
                    if let (Some(id), Some(path)) = (text("/id"), text("/path")) {
                        out.push(CatalogEntry {
                            id,
                            path,
                            runtime: None,
                        });
                    }
                }
                // Comes after its notebook.
                "runtime" => {
                    let id = text("/notebook_id");
                    if let Some(notebook) = out.iter_mut().find(|n| Some(&n.id) == id.as_ref()) {
                        notebook.runtime = text("/state/status");
                    }
                }
                _ => {}
            }
            if ev.event == "ready" || started.elapsed() > Duration::from_secs(20) {
                break;
            }
        }
        sse.close();
        Ok(out)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Serialize)]
pub struct ApiResponse {
    status: u16,
    body: Value,
}

/// Call a notebook operation, e.g. `PUT /notebooks/{id}/runtime`.
#[tauri::command]
pub async fn marimo_api(
    state: State<'_, AppState>,
    method: String,
    path: String,
    body: Option<Value>,
    idempotency_key: Option<String>,
) -> Result<ApiResponse, String> {
    let (port, token) = api_target(&state)?;
    let method = method.to_ascii_uppercase();
    if !["GET", "POST", "PUT", "PATCH", "DELETE"].contains(&method.as_str()) {
        return Err(format!("Unsupported method {method}"));
    }
    if !path.starts_with("/notebooks/") || path.contains("..") || path.contains('?') {
        return Err(format!("Not a notebook operation: {path}"));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let mut headers = vec![
            ("Authorization", format!("Bearer {token}")),
            (
                "Idempotency-Key",
                idempotency_key.unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
            ),
        ];
        // marimo refuses a body, even an empty one, for operations that take none.
        let payload = body
            .map(|b| serde_json::to_vec(&b))
            .transpose()
            .map_err(|e| e.to_string())?;
        if payload.is_some() {
            headers.push(("Content-Type", "application/json".into()));
        }
        let resp = http::request(
            port,
            &method,
            &format!("{API}{path}"),
            &headers,
            payload.as_deref(),
            Duration::from_secs(60),
        )?;
        let body = if resp.body.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&resp.body)
                .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&resp.body).into_owned()))
        };
        Ok(ApiResponse {
            status: resp.status,
            body,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Serialize, Clone)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum StreamEvent {
    Event {
        event: String,
        id: Option<String>,
        data: Value,
    },
    Closed {
        error: Option<String>,
    },
}

/// Subscribe to a notebook's event stream (snapshot, then live changes).
/// Pass the last seen `cursor` to resume after a reconnect.
#[tauri::command]
pub async fn marimo_events_open(
    app: AppHandle,
    state: State<'_, AppState>,
    notebook_id: String,
    cursor: Option<String>,
    on_event: Channel<StreamEvent>,
) -> Result<u64, String> {
    if !valid_id(&notebook_id) {
        return Err("Invalid notebook id".into());
    }
    let (port, token) = api_target(&state)?;
    let mut headers = vec![("Authorization", format!("Bearer {token}"))];
    if let Some(c) = cursor.filter(|c| !c.is_empty() && c.len() < 200) {
        headers.push(("Last-Event-ID", c));
    }
    let path = format!("{API}/notebooks/{notebook_id}/events");
    let mut sse =
        tauri::async_runtime::spawn_blocking(move || http::open_sse(port, &path, &headers))
            .await
            .map_err(|e| e.to_string())??;
    let sub_id = state.marimo.next_sub.fetch_add(1, Ordering::SeqCst) + 1;
    let handle = sse.handle.try_clone().map_err(|e| e.to_string())?;
    state.marimo.subs.lock().unwrap().insert(sub_id, handle);
    std::thread::spawn(move || {
        while let Some(ev) = sse.next_event() {
            let data = serde_json::from_str(&ev.data).unwrap_or(Value::String(ev.data));
            if on_event
                .send(StreamEvent::Event {
                    event: ev.event,
                    id: ev.id,
                    data,
                })
                .is_err()
            {
                break;
            }
        }
        app.state::<AppState>()
            .marimo
            .subs
            .lock()
            .unwrap()
            .remove(&sub_id);
        let _ = on_event.send(StreamEvent::Closed { error: None });
    });
    Ok(sub_id)
}

#[tauri::command]
pub async fn marimo_events_close(state: State<'_, AppState>, id: u64) -> Result<(), String> {
    if let Some(sub) = state.marimo.subs.lock().unwrap().remove(&id) {
        let _ = sub.shutdown(std::net::Shutdown::Both);
    }
    Ok(())
}
