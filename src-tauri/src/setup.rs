//! Setting up Python environments: runs `uv`, `venv` and `pip` and streams
//! their output to the UI line by line.

use std::io::{BufRead, BufReader, Read};
use std::path::Path;
use std::process::Stdio;
use std::sync::mpsc;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::State;
use tauri::ipc::Channel;

use crate::{AppState, env, process, python};

/// uv gives up on its own when a download stalls; a slow one may take this long.
const SETUP_TIMEOUT: Duration = Duration::from_secs(60 * 60);

#[derive(Serialize, Clone)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SetupEvent {
    Step { id: String, label: String },
    StepDone { id: String },
    Log { line: String },
}

/// Run one step of a setup, reporting its start, its output and its end.
pub fn run_step(
    cwd: &Path,
    send: &dyn Fn(SetupEvent),
    id: &str,
    label: &str,
    program: &Path,
    args: &[&str],
) -> Result<(), String> {
    send(SetupEvent::Step {
        id: id.into(),
        label: label.into(),
    });
    send(SetupEvent::Log {
        line: format!(
            "$ {} {}",
            program.file_name().unwrap_or_default().to_string_lossy(),
            args.join(" ")
        ),
    });
    run_streaming(program, args, cwd, send)?;
    send(SetupEvent::StepDone { id: id.into() });
    Ok(())
}

/// Install packages into the project's environment, creating its `.venv` first
/// when the project has none.
#[tauri::command]
pub async fn python_setup(
    state: State<'_, AppState>,
    packages: Vec<String>,
    on_event: Channel<SetupEvent>,
) -> Result<(), String> {
    let root = state.project_root().ok_or("No project is open")?;
    if let Some(bad) = packages.iter().find(|p| !valid_requirement(p)) {
        return Err(format!("Not a package name: {bad}"));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let send = |e: SetupEvent| {
            let _ = on_event.send(e);
        };
        let uv = env::which("uv");
        if python::find_venv(&root).is_none() {
            create_venv(&root, uv.as_deref(), &send)?;
        }
        if packages.is_empty() {
            return Ok(());
        }
        let venv_python = python::python_path(&root).ok_or("The new environment has no Python.")?;
        let venv_python = venv_python.to_string_lossy();
        let mut args: Vec<&str> = Vec::new();
        let program = match &uv {
            Some(uv) => {
                args.extend(["pip", "install", "--python", &venv_python]);
                uv.as_path()
            }
            None => {
                args.extend(["-m", "pip", "install", "--disable-pip-version-check"]);
                Path::new(venv_python.as_ref())
            }
        };
        args.extend(packages.iter().map(String::as_str));
        let label = format!("Install {}", packages.join(", "));
        run_step(&root, &send, "install", &label, program, &args)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn create_venv(root: &Path, uv: Option<&Path>, send: &dyn Fn(SetupEvent)) -> Result<(), String> {
    let step =
        |program: &Path, args: &[&str]| run_step(root, send, "venv", "Create .venv", program, args);
    match uv {
        // A project managed by uv: the environment its lock file describes.
        Some(uv) if root.join("uv.lock").exists() => step(uv, &["sync"]),
        Some(uv) => {
            // Also repairs a .venv whose Python was removed, without deleting anything in it.
            let mut args = vec!["venv", "--allow-existing", ".venv"];
            let version = python::default_version();
            // What the project itself says about its Python goes first.
            let says = |dir: &Path| {
                dir.join(".python-version").exists() || dir.join("pyproject.toml").exists()
            };
            if !root.ancestors().any(says) {
                args.extend(["--python", &version]);
            }
            step(uv, &args)
        }
        None => {
            let python = env::which("python3")
                .or_else(|| env::which("python"))
                .ok_or("Python 3 was not found. Install Python 3.10 or newer, or uv.")?;
            step(&python, &["-m", "venv", ".venv"])
        }
    }
}

/// A requirement such as `marimo` or `ipykernel>=6`, never an option.
fn valid_requirement(spec: &str) -> bool {
    spec.starts_with(|c: char| c.is_ascii_alphanumeric())
        && spec
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "-_.[],<>=!~*+".contains(c))
}

/// Run a setup command, forwarding its output lines; fail with the tail of
/// its output when it exits non-zero.
fn run_streaming(
    program: &Path,
    args: &[&str],
    cwd: &Path,
    send: &dyn Fn(SetupEvent),
) -> Result<(), String> {
    let mut cmd = process::command(program);
    cmd.args(args)
        .current_dir(cwd)
        .env("PATH", env::install_path())
        .env_remove("VIRTUAL_ENV")
        .env_remove("UV_PROJECT_ENVIRONMENT")
        .env_remove("PYTHONHOME")
        .env("NO_COLOR", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Cannot run {}: {e}", program.display()))?;

    let (tx, rx) = mpsc::channel::<String>();
    let pump = |stream: Box<dyn Read + Send>, tx: mpsc::Sender<String>| {
        std::thread::spawn(move || {
            for line in BufReader::new(stream).lines().map_while(Result::ok) {
                // uv redraws progress with carriage returns: keep the last frame.
                let line = line
                    .rsplit('\r')
                    .next()
                    .unwrap_or_default()
                    .trim_end()
                    .to_owned();
                if !line.is_empty() && tx.send(line).is_err() {
                    break;
                }
            }
        })
    };
    let t_out = pump(Box::new(child.stdout.take().unwrap()), tx.clone());
    let t_err = pump(Box::new(child.stderr.take().unwrap()), tx);

    let deadline = Instant::now() + SETUP_TIMEOUT;
    let mut tail: Vec<String> = Vec::new();
    let status = loop {
        while let Ok(line) = rx.try_recv() {
            tail.push(line.clone());
            if tail.len() > 12 {
                tail.remove(0);
            }
            send(SetupEvent::Log { line });
        }
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(30)),
            Ok(None) => {
                process::terminate(&mut child, Duration::from_millis(500));
                return Err("Setup timed out after an hour.".into());
            }
            Err(e) => return Err(e.to_string()),
        }
    };
    let _ = t_out.join();
    let _ = t_err.join();
    for line in rx.try_iter() {
        tail.push(line.clone());
        send(SetupEvent::Log { line });
    }
    if status.success() {
        Ok(())
    } else {
        let tail = tail
            .iter()
            .rev()
            .take(6)
            .rev()
            .cloned()
            .collect::<Vec<_>>()
            .join("\n");
        Err(format!(
            "{} exited with {status}.\n{tail}",
            program.file_name().unwrap_or_default().to_string_lossy()
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requirements_are_validated() {
        assert!(valid_requirement("ipykernel"));
        assert!(valid_requirement("marimo[recommended]>=0.26,<1"));
        assert!(!valid_requirement("--index-url=http://example.com"));
        assert!(!valid_requirement("a b"));
        assert!(!valid_requirement(""));
    }
}
