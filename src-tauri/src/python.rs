//! Python environment discovery for the open project: virtualenv, interpreter,
//! marimo launcher and formatter.

use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::State;

use crate::{AppState, env, fs_ops, process, sidecar};

/// How to launch a tool: `program args... <tool args>`.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Launcher {
    pub program: String,
    pub args: Vec<String>,
    /// "venv", "path" or "uvx".
    pub source: String,
}

impl Launcher {
    pub fn display(&self) -> String {
        std::iter::once(self.program.as_str())
            .chain(self.args.iter().map(String::as_str))
            .collect::<Vec<_>>()
            .join(" ")
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PythonEnvInfo {
    venv: Option<String>,
    python: Option<String>,
    python_version: Option<String>,
    marimo: Option<Launcher>,
    marimo_version: Option<String>,
    /// Version of ipykernel in the project's Python (needed for Jupyter notebooks).
    ipykernel_version: Option<String>,
    uv: Option<String>,
}

fn bin_dir(venv: &Path) -> PathBuf {
    if cfg!(windows) {
        venv.join("Scripts")
    } else {
        venv.join("bin")
    }
}

fn exe(name: &str) -> String {
    if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.to_owned()
    }
}

pub fn find_venv(root: &Path) -> Option<PathBuf> {
    [".venv", "venv", "env"]
        .iter()
        .map(|n| root.join(n))
        .find(|dir| bin_dir(dir).join(exe("python")).exists())
}

pub fn python_path(root: &Path) -> Option<PathBuf> {
    find_venv(root)
        .map(|v| bin_dir(&v).join(exe("python")))
        .or_else(|| env::which("python3"))
        .or_else(|| env::which("python"))
        .or_else(uv_python)
}

/// The Python that the setup window installed, for a Mac that has no other.
fn uv_python() -> Option<PathBuf> {
    let uv = env::which("uv")?;
    let version = default_version();
    let args = [
        "python",
        "find",
        "--managed-python",
        "--no-project",
        &version,
    ]
    .map(String::from);
    let (ok, out, _) = run_capture(
        &uv.to_string_lossy(),
        &args,
        None,
        None,
        Duration::from_secs(10),
    )
    .ok()?;
    first_line(&out).filter(|_| ok).map(PathBuf::from)
}

/// The file with the Python version that was picked in the setup window.
static PICKED: OnceLock<PathBuf> = OnceLock::new();

pub fn init(app_data: &Path) {
    let _ = PICKED.set(app_data.join("python-version"));
}

/// The Python version for new projects, e.g. "3.13".
pub fn default_version() -> String {
    PICKED
        .get()
        .and_then(|file| std::fs::read_to_string(file).ok())
        .filter(|version| is_version(version))
        .unwrap_or_else(|| sidecar::PYTHON.to_owned())
}

pub fn set_default_version(version: &str) -> Result<(), String> {
    let file = PICKED.get().ok_or("No folder for the settings")?;
    std::fs::write(file, version).map_err(|e| format!("Cannot write {}: {e}", file.display()))
}

/// "3.13", never an option or a path.
pub fn is_version(text: &str) -> bool {
    text.strip_prefix("3.")
        .is_some_and(|minor| !minor.is_empty() && minor.bytes().all(|b| b.is_ascii_digit()))
}

/// Whether uv has installed this version.
pub fn is_installed(uv: &Path, version: &str) -> bool {
    let args = [
        "python",
        "find",
        "--managed-python",
        "--no-project",
        version,
    ];
    sidecar::offline(uv, args)
}

/// Prefer the project's own marimo (so notebooks import project packages),
/// then a marimo on PATH, then an ephemeral `uvx marimo`.
pub fn marimo_launcher(root: &Path) -> Option<Launcher> {
    if let Some(venv) = find_venv(root) {
        let m = bin_dir(&venv).join(exe("marimo"));
        if env::is_executable(&m) {
            // The script names the Python it was installed for, which is the
            // wrong one after the project folder was moved or copied.
            let m = m.to_string_lossy().into_owned();
            let python = bin_dir(&venv).join(exe("python"));
            let (program, args) = if cfg!(windows) {
                (m, vec![])
            } else {
                (python.to_string_lossy().into_owned(), vec![m])
            };
            return Some(Launcher {
                program,
                args,
                source: "venv".into(),
            });
        }
    }
    if let Some(m) = env::which("marimo") {
        return Some(Launcher {
            program: m.to_string_lossy().into_owned(),
            args: vec![],
            source: "path".into(),
        });
    }
    env::which("uvx").map(|uvx| Launcher {
        program: uvx.to_string_lossy().into_owned(),
        // Python comes from the setup window, not in secret from here.
        args: vec!["--no-python-downloads".into(), "marimo".into()],
        source: "uvx".into(),
    })
}

/// Run a command with optional stdin, capturing output, with a timeout.
pub fn run_capture(
    program: &str,
    args: &[String],
    cwd: Option<&Path>,
    input: Option<&str>,
    timeout: Duration,
) -> Result<(bool, String, String), String> {
    let mut cmd = process::command(program);
    cmd.args(args)
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(cwd) = cwd {
        cmd.current_dir(cwd);
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Cannot run {program}: {e}"))?;
    if let (Some(text), Some(mut stdin)) = (input, child.stdin.take()) {
        let text = text.to_owned();
        std::thread::spawn(move || {
            let _ = stdin.write_all(text.as_bytes());
        });
    }
    let mut stdout = child.stdout.take().unwrap();
    let mut stderr = child.stderr.take().unwrap();
    let out_t = std::thread::spawn(move || {
        let mut s = String::new();
        let _ = stdout.read_to_string(&mut s);
        s
    });
    let err_t = std::thread::spawn(move || {
        let mut s = String::new();
        let _ = stderr.read_to_string(&mut s);
        s
    });
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(15)),
            Ok(None) => {
                process::terminate(&mut child, Duration::from_millis(200));
                return Err(format!("{program} timed out"));
            }
            Err(e) => return Err(e.to_string()),
        }
    };
    let out = out_t.join().unwrap_or_default();
    let err = err_t.join().unwrap_or_default();
    Ok((status.success(), out, err))
}

fn first_line(s: &str) -> Option<String> {
    s.lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .map(str::to_owned)
}

/// The project's interpreter, without starting it.
#[tauri::command]
pub fn project_python(state: State<'_, AppState>) -> Option<String> {
    python_path(&state.project_root()?).map(|p| p.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn python_env_info(state: State<'_, AppState>) -> Result<PythonEnvInfo, String> {
    let root = state.project_root().ok_or("No project is open")?;
    tauri::async_runtime::spawn_blocking(move || {
        let venv = find_venv(&root);
        let python = python_path(&root);
        let python_version = python.as_ref().and_then(|p| {
            run_capture(
                &p.to_string_lossy(),
                &["--version".into()],
                Some(&root),
                None,
                Duration::from_secs(10),
            )
            .ok()
            .and_then(|(_, out, err)| first_line(&out).or_else(|| first_line(&err)))
        });
        let marimo = marimo_launcher(&root);
        // Don't trigger a download just to show a version string.
        let marimo_version = marimo.as_ref().filter(|m| m.source != "uvx").and_then(|m| {
            let mut args = m.args.clone();
            args.push("--version".into());
            run_capture(
                &m.program,
                &args,
                Some(&root),
                None,
                Duration::from_secs(20),
            )
            .ok()
            .and_then(|(ok, out, _)| if ok { first_line(&out) } else { None })
        });
        let ipykernel_version = python.as_ref().and_then(|p| {
            let code = "from importlib.metadata import version; print(version('ipykernel'))";
            run_capture(
                &p.to_string_lossy(),
                &["-c".into(), code.into()],
                Some(&root),
                None,
                Duration::from_secs(10),
            )
            .ok()
            .and_then(|(ok, out, _)| if ok { first_line(&out) } else { None })
        });
        PythonEnvInfo {
            venv: venv.map(|v| v.to_string_lossy().into_owned()),
            python: python.map(|p| p.to_string_lossy().into_owned()),
            python_version,
            marimo,
            marimo_version,
            ipykernel_version,
            uv: env::which("uv").map(|p| p.to_string_lossy().into_owned()),
        }
    })
    .await
    .map_err(|e| e.to_string())
}

/// Format Python source with ruff (project venv, PATH, or uvx), falling back to black.
#[tauri::command]
pub async fn format_python(
    state: State<'_, AppState>,
    path: String,
    content: String,
) -> Result<String, String> {
    let file = fs_ops::resolve_in_project(&state, &path)?;
    let root = state.project_root().ok_or("No project is open")?;
    tauri::async_runtime::spawn_blocking(move || {
        let venv_bin = find_venv(&root).map(|v| bin_dir(&v));
        let local = |name: &str| -> Option<String> {
            venv_bin
                .as_ref()
                .map(|b| b.join(exe(name)))
                .filter(|p| env::is_executable(p))
                .or_else(|| env::which(name))
                .map(|p| p.to_string_lossy().into_owned())
        };
        let filename = file.to_string_lossy().into_owned();
        let ruff_args = vec![
            "format".to_string(),
            "--stdin-filename".into(),
            filename.clone(),
            "-".into(),
        ];
        let mut candidates: Vec<(String, Vec<String>)> = Vec::new();
        if let Some(ruff) = local("ruff") {
            candidates.push((ruff, ruff_args.clone()));
        }
        if let Some(black) = local("black") {
            candidates.push((
                black,
                vec![
                    "-q".into(),
                    "--stdin-filename".into(),
                    filename.clone(),
                    "-".into(),
                ],
            ));
        }
        if let Some(uvx) = env::which("uvx") {
            let mut args = vec!["--no-python-downloads".to_string(), "ruff".into()];
            args.extend(ruff_args);
            candidates.push((uvx.to_string_lossy().into_owned(), args));
        }
        if candidates.is_empty() {
            return Err(
                "No Python formatter found. Install ruff (`uv tool install ruff`) or black.".into(),
            );
        }
        let mut last_err = String::new();
        for (program, args) in candidates {
            match run_capture(
                &program,
                &args,
                Some(&root),
                Some(&content),
                Duration::from_secs(60),
            ) {
                Ok((true, out, _)) => return Ok(out),
                // The formatter ran but rejected the code (e.g. a syntax error): report it.
                Ok((false, _, err)) => {
                    return Err(err.trim().lines().take(6).collect::<Vec<_>>().join("\n"));
                }
                // Could not run this formatter: try the next one.
                Err(e) => last_err = e,
            }
        }
        Err(last_err)
    })
    .await
    .map_err(|e| e.to_string())?
}
