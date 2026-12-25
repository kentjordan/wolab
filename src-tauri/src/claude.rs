//! Claude Code agent sessions via the Claude Code Python SDK.
//!
//! Each session is a Python sidecar (`resources/claude_bridge.py`) that owns a
//! `ClaudeSDKClient` from `claude-agent-sdk`, running in the project directory
//! so Claude operates on the real project files. The sidecar speaks JSON lines
//! on stdin/stdout; this module only manages the process and forwards lines.
//! Permission prompts are answered by the user in the sidebar through the
//! SDK's `can_use_tool` callback.
//!
//! Signing in and out runs through the same sidecar (`claude_auth`).
//!
//! The sidecar is started with `uv run --script` (the SDK is installed into
//! uv's cache on first use) or, without uv, with a Python interpreter that
//! already has `claude_agent_sdk` installed.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State};

use crate::sidecar::{self, Sidecar, sidecar};
use crate::{AppState, env, process, python};

const BRIDGE: Sidecar = sidecar!("claude_bridge.py");

#[derive(Deserialize, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeStartOptions {
    /// The conversation's project. Refused when another project has been opened
    /// meanwhile, so Claude never starts in the wrong folder.
    root: Option<String>,
    model: Option<String>,
    permission_mode: Option<String>,
    resume: Option<String>,
    append_system_prompt: Option<String>,
    effort: Option<String>,
    use_user_mcp: Option<bool>,
}

#[derive(Serialize, Clone)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ClaudeEvent {
    Stdout { line: String },
    Stderr { line: String },
    Exit { code: Option<i32> },
}

struct AgentProcess {
    child: Child,
    /// Locked on its own: several conversations run at once, and one that
    /// doesn't read its input must not hold up the others.
    stdin: Arc<Mutex<ChildStdin>>,
}

#[derive(Default)]
pub struct ClaudeManager {
    sessions: Mutex<HashMap<String, AgentProcess>>,
}

impl ClaudeManager {
    pub fn take_all(&self) -> Vec<Child> {
        self.sessions
            .lock()
            .unwrap()
            .drain()
            .map(|(_, p)| p.child)
            .collect()
    }
}

/// How the SDK sidecar will be launched.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeInfo {
    /// "uv" (installs claude-agent-sdk on demand), "python" (SDK already
    /// installed) or null when neither is available.
    runtime: Option<String>,
    runtime_path: Option<String>,
    /// The `claude` CLI on PATH, used for "open in terminal".
    cli_path: Option<String>,
}

const PERMISSION_MODES: &[&str] = &[
    "default",
    "acceptEdits",
    "plan",
    "bypassPermissions",
    "auto",
    "dontAsk",
];

fn python_with_sdk() -> Option<PathBuf> {
    ["python3", "python"]
        .iter()
        .filter_map(|n| env::which(n))
        .find(|py| {
            python::run_capture(
                &py.to_string_lossy(),
                &["-c".into(), "import claude_agent_sdk".into()],
                None,
                None,
                Duration::from_secs(15),
            )
            .map(|(ok, _, _)| ok)
            .unwrap_or(false)
        })
}

/// Pick the runtime: uv (preferred, manages the SDK) or a Python that has the SDK.
fn resolve_runtime() -> Option<(String, PathBuf)> {
    if let Some(uv) = env::which("uv") {
        return Some(("uv".into(), uv));
    }
    python_with_sdk().map(|py| ("python".into(), py))
}

#[tauri::command]
pub async fn claude_info() -> Result<ClaudeInfo, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let runtime = resolve_runtime();
        ClaudeInfo {
            runtime: runtime.as_ref().map(|(k, _)| k.clone()),
            runtime_path: runtime.map(|(_, p)| p.to_string_lossy().into_owned()),
            cli_path: env::which("claude").map(|p| p.to_string_lossy().into_owned()),
        }
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn claude_start(
    app: AppHandle,
    state: State<'_, AppState>,
    options: ClaudeStartOptions,
    on_event: Channel<ClaudeEvent>,
) -> Result<String, String> {
    let root = state.project_root().ok_or("No project is open")?;
    if options
        .root
        .as_deref()
        .is_some_and(|r| Path::new(r) != root)
    {
        return Err("Another project was opened before Claude Code could start.".into());
    }
    if let Some(mode) = options.permission_mode.as_deref()
        && !PERMISSION_MODES.contains(&mode)
    {
        return Err(format!("Unknown permission mode: {mode}"));
    }
    let bridge_options = serde_json::json!({
        "cwd": root,
        "model": options.model,
        "permission_mode": options.permission_mode,
        "resume": options.resume,
        "append_system_prompt": options.append_system_prompt,
        "effort": options.effort,
        "use_user_mcp": options.use_user_mcp.unwrap_or(false),
    });
    launch(app, root, &[], Some(bridge_options), on_event).await
}

/// Run one of Claude Code's own `claude auth` commands: "status",
/// "login-claudeai", "login-console" or "logout". Like a session it reports in
/// JSON lines, takes input through `claude_send` (the code shown by the sign-in
/// page) and is cancelled with `claude_stop`.
#[tauri::command]
pub async fn claude_auth(
    app: AppHandle,
    state: State<'_, AppState>,
    action: String,
    on_event: Channel<ClaudeEvent>,
) -> Result<String, String> {
    let args: &[&str] = match action.as_str() {
        "status" => &["auth", "status"],
        "login-claudeai" => &["auth", "login", "claudeai"],
        "login-console" => &["auth", "login", "console"],
        "logout" => &["auth", "logout"],
        _ => return Err(format!("Unknown sign-in command: {action}")),
    };
    // A project's own settings can say how Claude Code signs in there.
    let cwd = state
        .project_root()
        .or_else(env::home_dir)
        .ok_or("No home folder")?;
    launch(app, cwd, args, None, on_event).await
}

/// Start the bridge and pass its output lines on. Returns the id for
/// `claude_send` and `claude_stop`.
async fn launch(
    app: AppHandle,
    cwd: PathBuf,
    args: &[&str],
    options: Option<serde_json::Value>,
    on_event: Channel<ClaudeEvent>,
) -> Result<String, String> {
    let script = BRIDGE.install(&app)?;
    let (kind, runtime) = tauri::async_runtime::spawn_blocking(resolve_runtime)
        .await
        .map_err(|e| e.to_string())?
        .ok_or(
            "The Claude Code Python SDK is not available. Install uv (https://docs.astral.sh/uv/) so the IDE can \
             install `claude-agent-sdk` automatically, or run `pip install claude-agent-sdk`.",
        )?;

    let mut cmd = if kind == "uv" {
        sidecar::uv_run(&runtime, &script)
    } else {
        let mut python = process::command(&runtime);
        python.arg(&script);
        python
    };
    if let Some(options) = options {
        cmd.env("AN_BRIDGE_OPTIONS", options.to_string());
    }
    cmd.args(args)
        .current_dir(&cwd)
        .env("PYTHONUNBUFFERED", "1")
        // Run the agent in the project's environment, not the IDE's.
        .env_remove("VIRTUAL_ENV")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Cannot start the Claude Code SDK bridge: {e}"))?;
    let stdin = child.stdin.take().ok_or("Bridge stdin unavailable")?;
    let stdout = child.stdout.take().ok_or("Bridge stdout unavailable")?;
    let stderr = child.stderr.take().ok_or("Bridge stderr unavailable")?;

    let id = uuid::Uuid::new_v4().to_string();
    app.state::<AppState>()
        .claude
        .sessions
        .lock()
        .unwrap()
        .insert(
            id.clone(),
            AgentProcess {
                child,
                stdin: Arc::new(Mutex::new(stdin)),
            },
        );

    let err_channel = on_event.clone();
    std::thread::spawn(move || {
        for line in BufReader::new(stderr).lines() {
            let Ok(line) = line else { break };
            let _ = err_channel.send(ClaudeEvent::Stderr { line });
        }
    });

    let session_id = id.clone();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines() {
            let Ok(line) = line else { break };
            if line.trim().is_empty() {
                continue;
            }
            if on_event.send(ClaudeEvent::Stdout { line }).is_err() {
                break;
            }
        }
        let state = app.state::<AppState>();
        let proc = state.claude.sessions.lock().unwrap().remove(&session_id);
        // Close stdin first: if the UI went away (e.g. a reload), this asks the
        // bridge to exit instead of both sides waiting on each other.
        let code = proc.and_then(|p| {
            let AgentProcess { mut child, stdin } = p;
            drop(stdin);
            process::terminate_after(&mut child, Duration::from_secs(3));
            child.wait().ok()
        });
        let code = code.and_then(|s| s.code());
        let _ = on_event.send(ClaudeEvent::Exit { code });
    });

    Ok(id)
}

/// Write one JSON command line to the bridge.
#[tauri::command]
pub async fn claude_send(
    state: State<'_, AppState>,
    id: String,
    message: String,
) -> Result<(), String> {
    let stdin = state
        .claude
        .sessions
        .lock()
        .unwrap()
        .get(&id)
        .map(|p| p.stdin.clone())
        .ok_or("The Claude session has ended")?;
    // JSON.stringify never emits raw newlines; keep one command per line regardless.
    let mut line = message.replace('\n', " ");
    line.push('\n');
    tauri::async_runtime::spawn_blocking(move || {
        let mut stdin = stdin.lock().unwrap();
        stdin
            .write_all(line.as_bytes())
            .and_then(|_| stdin.flush())
            .map_err(|e| format!("Cannot write to Claude: {e}"))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn claude_stop(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let proc = state.claude.sessions.lock().unwrap().remove(&id);
    if let Some(p) = proc {
        let AgentProcess { mut child, stdin } = p;
        // Closing stdin asks the bridge to disconnect the SDK client cleanly.
        drop(stdin);
        std::thread::spawn(move || process::terminate_after(&mut child, Duration::from_secs(3)));
    }
    Ok(())
}
