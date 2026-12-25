//! PTY-backed interactive shell sessions for the integrated terminal.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Mutex, mpsc};
use std::time::{Duration, Instant};

use portable_pty::{Child, CommandBuilder, MasterPty, PtySize, native_pty_system};
use serde::Serialize;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State};

use crate::{AppState, env, fs_ops};

#[derive(Serialize, Clone)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum PtyEvent {
    Data { data: String },
    Exit { code: Option<u32> },
}

struct PtySession {
    writer: Box<dyn Write + Send>,
    master: Box<dyn MasterPty + Send>,
    child: Box<dyn Child + Send + Sync>,
}

#[derive(Default)]
pub struct PtyManager {
    sessions: Mutex<HashMap<u32, PtySession>>,
    next_id: AtomicU32,
}

impl PtyManager {
    fn write(&self, id: u32, data: &str) -> Result<(), String> {
        let mut sessions = self.sessions.lock().unwrap();
        let session = sessions.get_mut(&id).ok_or("Terminal session has ended")?;
        session
            .writer
            .write_all(data.as_bytes())
            .and_then(|_| session.writer.flush())
            .map_err(|e| e.to_string())
    }

    pub fn kill_all(&self) {
        let mut sessions = self.sessions.lock().unwrap();
        for (_, mut s) in sessions.drain() {
            let _ = s.child.kill();
            let _ = s.child.wait();
        }
    }
}

/// Decode as much valid UTF-8 as possible, keeping an incomplete trailing
/// sequence in `carry` for the next read.
fn decode_utf8(carry: &mut Vec<u8>, chunk: &[u8]) -> String {
    carry.extend_from_slice(chunk);
    let mut out = String::new();
    loop {
        match std::str::from_utf8(carry) {
            Ok(s) => {
                out.push_str(s);
                carry.clear();
                break;
            }
            Err(e) => {
                let valid = e.valid_up_to();
                out.push_str(std::str::from_utf8(&carry[..valid]).unwrap_or_default());
                match e.error_len() {
                    // Incomplete sequence at the end: keep it for later.
                    None => {
                        carry.drain(..valid);
                        break;
                    }
                    // Invalid bytes: replace and continue.
                    Some(len) => {
                        out.push('\u{FFFD}');
                        carry.drain(..valid + len);
                    }
                }
            }
        }
    }
    out
}

fn shell_quote(s: &str) -> String {
    if s.chars()
        .all(|c| c.is_ascii_alphanumeric() || "/._-+".contains(c))
    {
        s.to_owned()
    } else {
        format!("'{}'", s.replace('\'', "'\\''"))
    }
}

/// Type `lines` into a new shell, each one once the shell waits for input: what
/// is typed earlier shows up twice. `output` gets a message whenever the shell
/// prints something.
fn type_lines(app: AppHandle, id: u32, lines: Vec<String>, output: mpsc::Receiver<()>) {
    const LIMIT: Duration = Duration::from_secs(5);
    std::thread::spawn(move || {
        for line in lines {
            // The prompt appears, then it is quiet.
            let start = Instant::now();
            let mut wait = LIMIT;
            while output.recv_timeout(wait).is_ok() {
                wait = Duration::from_millis(if start.elapsed() < LIMIT { 150 } else { 0 });
            }
            let state = app.state::<AppState>();
            if state.ptys.write(id, &format!("{line}\r")).is_err() {
                return;
            }
        }
    });
}

#[tauri::command]
pub async fn pty_spawn(
    app: AppHandle,
    state: State<'_, AppState>,
    cwd: Option<String>,
    cols: u16,
    rows: u16,
    command: Option<String>,
    on_event: Channel<PtyEvent>,
) -> Result<u32, String> {
    let cwd: PathBuf = match cwd {
        Some(c) => fs_ops::resolve_in_project(&state, &c)?,
        None => state
            .project_root()
            .or_else(env::home_dir)
            .ok_or("No working directory available")?,
    };

    let pty = native_pty_system();
    let pair = pty
        .openpty(PtySize {
            rows: rows.max(2),
            cols: cols.max(10),
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| format!("Cannot open PTY: {e}"))?;

    let shell = env::user_shell();
    let mut cmd = CommandBuilder::new(&shell);
    if !cfg!(windows) {
        cmd.arg("-l");
    }
    cmd.cwd(&cwd);
    cmd.env("PATH", env::search_path());
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("TERM_PROGRAM", "wolab");
    if std::env::var_os("LANG").is_none() {
        cmd.env("LANG", "en_US.UTF-8");
    }
    for var in env::SCRUBBED_VARS {
        cmd.env_remove(var);
    }

    let child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| format!("Cannot start shell: {e}"))?;
    drop(pair.slave);

    let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
    let writer = pair.master.take_writer().map_err(|e| e.to_string())?;

    // Activate the project's virtualenv, then run an optional initial command.
    let mut lines = Vec::new();
    if let Some(venv) = state
        .project_root()
        .and_then(|r| crate::python::find_venv(&r))
    {
        let script = if shell.ends_with("fish") {
            "activate.fish"
        } else {
            "activate"
        };
        let activate = venv.join("bin").join(script);
        if activate.exists() && !cfg!(windows) {
            let path = activate.strip_prefix(&cwd).unwrap_or(&activate);
            lines.push(format!("source {}", shell_quote(&path.to_string_lossy())));
        }
    }
    lines.extend(command.filter(|c| !c.trim().is_empty()));

    let id = state.ptys.next_id.fetch_add(1, Ordering::SeqCst) + 1;
    state.ptys.sessions.lock().unwrap().insert(
        id,
        PtySession {
            writer,
            master: pair.master,
            child,
        },
    );

    let (printed, output) = mpsc::channel();
    if !lines.is_empty() {
        type_lines(app.clone(), id, lines, output);
    }

    std::thread::Builder::new()
        .name(format!("pty-{id}"))
        .spawn(move || {
            let mut buf = [0u8; 16 * 1024];
            let mut carry = Vec::new();
            loop {
                match reader.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let _ = printed.send(());
                        let data = decode_utf8(&mut carry, &buf[..n]);
                        if !data.is_empty() && on_event.send(PtyEvent::Data { data }).is_err() {
                            break;
                        }
                    }
                }
            }
            let state = app.state::<AppState>();
            let session = state.ptys.sessions.lock().unwrap().remove(&id);
            let code = session
                .and_then(|mut s| s.child.wait().ok())
                .map(|status| status.exit_code());
            let _ = on_event.send(PtyEvent::Exit { code });
        })
        .map_err(|e| e.to_string())?;

    Ok(id)
}

#[tauri::command]
pub async fn pty_write(state: State<'_, AppState>, id: u32, data: String) -> Result<(), String> {
    state.ptys.write(id, &data)
}

#[tauri::command]
pub async fn pty_resize(
    state: State<'_, AppState>,
    id: u32,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    let sessions = state.ptys.sessions.lock().unwrap();
    if let Some(session) = sessions.get(&id) {
        session
            .master
            .resize(PtySize {
                rows: rows.max(2),
                cols: cols.max(10),
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub async fn pty_kill(state: State<'_, AppState>, id: u32) -> Result<(), String> {
    let session = state.ptys.sessions.lock().unwrap().remove(&id);
    if let Some(mut s) = session {
        // Reap in the background so a slow-exiting shell never blocks the UI.
        std::thread::spawn(move || {
            let _ = s.child.kill();
            let _ = s.child.wait();
        });
    }
    Ok(())
}
