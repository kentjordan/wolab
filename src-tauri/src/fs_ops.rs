//! Project filesystem commands. Every path is validated to lie inside the
//! currently open project root.

use std::collections::HashSet;
use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde::Serialize;
use tauri::State;

use crate::AppState;

/// Entries that are never interesting in the explorer.
const ALWAYS_HIDDEN: &[&str] = &[
    ".git",
    ".DS_Store",
    ".Trashes",
    ".Spotlight-V100",
    ".fseventsd",
];

/// Directories treated as ignored even without a .gitignore.
const DEFAULT_IGNORED: &[&str] = &[
    "__pycache__",
    "node_modules",
    ".mypy_cache",
    ".ruff_cache",
    ".pytest_cache",
    ".ipynb_checkpoints",
    ".tox",
    ".nox",
    ".venv",
    "__marimo__",
];

/// Maximum size of a file opened in the editor.
const MAX_TEXT_FILE: u64 = 20 * 1024 * 1024;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirEntryInfo {
    name: String,
    path: String,
    is_dir: bool,
    is_symlink: bool,
    /// Dotfile.
    hidden: bool,
    /// Matched by .gitignore, a default ignore rule, or always-hidden.
    ignored: bool,
    size: u64,
    mtime_ms: f64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileContent {
    content: String,
    mtime_ms: f64,
    size: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileStat {
    exists: bool,
    is_dir: bool,
    mtime_ms: f64,
    size: u64,
}

/// Lexically normalise a path (resolve `.` and `..`) without touching the disk.
pub fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// Resolve a frontend-supplied path and ensure it is inside the open project.
pub fn resolve_in_project(state: &AppState, path: &str) -> Result<PathBuf, String> {
    let root = state.project_root().ok_or("No project is open")?;
    let p = Path::new(path);
    if !p.is_absolute() {
        return Err(format!("Expected an absolute path: {path}"));
    }
    let normalized = normalize(p);
    if normalized.starts_with(&root) {
        Ok(normalized)
    } else {
        Err(format!("Path is outside the project: {path}"))
    }
}

pub fn mtime_ms(meta: &fs::Metadata) -> f64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

fn to_string(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

/// Names in `dir` that git-style ignore rules exclude (respects parent .gitignore files).
fn ignored_names(dir: &Path) -> HashSet<std::ffi::OsString> {
    let mut all: HashSet<std::ffi::OsString> = match fs::read_dir(dir) {
        Ok(rd) => rd.filter_map(|e| e.ok()).map(|e| e.file_name()).collect(),
        Err(_) => return HashSet::new(),
    };
    let walker = ignore::WalkBuilder::new(dir)
        .max_depth(Some(1))
        .hidden(false)
        .parents(true)
        .ignore(true)
        .git_ignore(true)
        .git_exclude(true)
        .git_global(false)
        .require_git(false)
        .build();
    for entry in walker.flatten() {
        if entry.depth() == 1 {
            all.remove(entry.file_name());
        }
    }
    all
}

#[tauri::command]
pub async fn list_dir(
    state: State<'_, AppState>,
    path: String,
) -> Result<Vec<DirEntryInfo>, String> {
    let dir = resolve_in_project(&state, &path)?;
    let ignored = ignored_names(&dir);
    let mut entries = Vec::new();
    let rd = fs::read_dir(&dir).map_err(|e| format!("Cannot read {path}: {e}"))?;
    for entry in rd.flatten() {
        let name = entry.file_name();
        let name_str = name.to_string_lossy().into_owned();
        let entry_path = entry.path();
        let link_meta = entry.metadata().ok();
        let is_symlink = link_meta
            .as_ref()
            .is_some_and(|m| m.file_type().is_symlink());
        // Follow symlinks for type/size information.
        let meta = fs::metadata(&entry_path).ok().or(link_meta);
        let is_dir = meta.as_ref().is_some_and(|m| m.is_dir());
        let always_hidden = ALWAYS_HIDDEN.contains(&name_str.as_str());
        let default_ignored = is_dir && DEFAULT_IGNORED.contains(&name_str.as_str());
        entries.push(DirEntryInfo {
            hidden: name_str.starts_with('.'),
            ignored: always_hidden || default_ignored || ignored.contains(&name),
            name: name_str,
            path: to_string(&entry_path),
            is_dir,
            is_symlink,
            size: meta.as_ref().map(|m| m.len()).unwrap_or(0),
            mtime_ms: meta.as_ref().map(mtime_ms).unwrap_or(0.0),
        });
    }
    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(entries)
}

#[tauri::command]
pub async fn read_text_file(
    state: State<'_, AppState>,
    path: String,
) -> Result<FileContent, String> {
    let file = resolve_in_project(&state, &path)?;
    let meta = fs::metadata(&file).map_err(|e| format!("Cannot open {path}: {e}"))?;
    if meta.is_dir() {
        return Err(format!("{path} is a directory"));
    }
    if meta.len() > MAX_TEXT_FILE {
        return Err(format!(
            "File is too large to edit ({} MB)",
            meta.len() / (1024 * 1024)
        ));
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    fs::File::open(&file)
        .and_then(|mut f| f.read_to_end(&mut bytes))
        .map_err(|e| format!("Cannot read {path}: {e}"))?;
    if bytes.iter().take(8000).any(|b| *b == 0) {
        return Err("BINARY: This file appears to be binary".into());
    }
    let content = String::from_utf8(bytes)
        .map_err(|_| "BINARY: This file is not valid UTF-8 text".to_string())?;
    Ok(FileContent {
        content,
        mtime_ms: mtime_ms(&meta),
        size: meta.len(),
    })
}

/// Write a text file. When `expected_mtime_ms` is given and the file on disk has
/// changed since then, the write is refused with a `CONFLICT:` error unless `force`.
#[tauri::command]
pub async fn write_text_file(
    state: State<'_, AppState>,
    path: String,
    content: String,
    expected_mtime_ms: Option<f64>,
    force: Option<bool>,
) -> Result<FileStat, String> {
    let file = resolve_in_project(&state, &path)?;
    if !force.unwrap_or(false)
        && let (Some(expected), Ok(meta)) = (expected_mtime_ms, fs::metadata(&file))
        && (mtime_ms(&meta) - expected).abs() > 0.5
    {
        return Err("CONFLICT: The file was changed on disk after it was opened".into());
    }
    if let Some(parent) = file.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Cannot create folder: {e}"))?;
    }
    fs::write(&file, content.as_bytes()).map_err(|e| format!("Cannot write {path}: {e}"))?;
    stat_path(&file)
}

fn stat_path(path: &Path) -> Result<FileStat, String> {
    match fs::metadata(path) {
        Ok(meta) => Ok(FileStat {
            exists: true,
            is_dir: meta.is_dir(),
            mtime_ms: mtime_ms(&meta),
            size: meta.len(),
        }),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(FileStat {
            exists: false,
            is_dir: false,
            mtime_ms: 0.0,
            size: 0,
        }),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
pub async fn stat(state: State<'_, AppState>, path: String) -> Result<FileStat, String> {
    let p = resolve_in_project(&state, &path)?;
    stat_path(&p)
}

fn already_exists(path: &Path) -> String {
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    format!("There is already a file or folder named “{name}” here.")
}

#[tauri::command]
pub async fn create_file(
    state: State<'_, AppState>,
    path: String,
    content: Option<String>,
) -> Result<FileStat, String> {
    let file = resolve_in_project(&state, &path)?;
    if let Some(parent) = file.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Cannot create folder: {e}"))?;
    }
    use std::io::Write;
    let mut f = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&file)
        .map_err(|e| match e.kind() {
            std::io::ErrorKind::AlreadyExists => already_exists(&file),
            _ => format!("Cannot create {path}: {e}"),
        })?;
    if let Some(content) = content {
        f.write_all(content.as_bytes()).map_err(|e| e.to_string())?;
    }
    stat_path(&file)
}

#[tauri::command]
pub async fn create_dir(state: State<'_, AppState>, path: String) -> Result<(), String> {
    let dir = resolve_in_project(&state, &path)?;
    if dir.exists() {
        return Err(already_exists(&dir));
    }
    fs::create_dir_all(&dir).map_err(|e| format!("Cannot create {path}: {e}"))
}

/// Rename or move a file/folder. Refuses to overwrite an existing target.
#[tauri::command]
pub async fn rename_path(
    state: State<'_, AppState>,
    from: String,
    to: String,
) -> Result<(), String> {
    let src = resolve_in_project(&state, &from)?;
    let dst = resolve_in_project(&state, &to)?;
    if src == dst {
        return Ok(());
    }
    if dst.starts_with(&src) {
        return Err("Cannot move a folder into itself".into());
    }
    // Allow case-only renames on case-insensitive filesystems.
    let case_only = src.to_string_lossy().to_lowercase() == dst.to_string_lossy().to_lowercase();
    if dst.exists() && !case_only {
        return Err(already_exists(&dst));
    }
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    fs::rename(&src, &dst).map_err(|e| format!("Cannot rename: {e}"))
}

/// Delete a file or folder. Moves it to the system trash unless `permanent`.
#[tauri::command]
pub async fn delete_path(
    state: State<'_, AppState>,
    path: String,
    permanent: Option<bool>,
) -> Result<(), String> {
    let target = resolve_in_project(&state, &path)?;
    if Some(target.as_path()) == state.project_root().as_deref() {
        return Err("Refusing to delete the project root".into());
    }
    if !permanent.unwrap_or(false) && trash::delete(&target).is_ok() {
        return Ok(());
    }
    let meta = fs::symlink_metadata(&target).map_err(|e| e.to_string())?;
    if meta.is_dir() {
        fs::remove_dir_all(&target).map_err(|e| e.to_string())
    } else {
        fs::remove_file(&target).map_err(|e| e.to_string())
    }
}

/// Every file of the project that isn't ignored.
fn project_files(root: &Path) -> impl Iterator<Item = PathBuf> {
    ignore::WalkBuilder::new(root)
        .hidden(false)
        .git_ignore(true)
        .git_global(false)
        .require_git(false)
        .filter_entry(|e| {
            let name = e.file_name().to_string_lossy();
            !(ALWAYS_HIDDEN.contains(&name.as_ref()) || DEFAULT_IGNORED.contains(&name.as_ref()))
        })
        .build()
        .flatten()
        .filter(|e| e.file_type().is_some_and(|t| t.is_file()))
        .map(|e| e.into_path())
}

/// All non-ignored files in the project (relative paths), for quick-open.
#[tauri::command]
pub async fn list_project_files(state: State<'_, AppState>) -> Result<Vec<String>, String> {
    let root = state.project_root().ok_or("No project is open")?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut out: Vec<String> = project_files(&root)
            .filter_map(|p| Some(p.strip_prefix(&root).ok()?.to_string_lossy().into_owned()))
            .take(50_000)
            .collect();
        out.sort();
        out
    })
    .await
    .map_err(|e| e.to_string())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotebookFile {
    path: String,
    /// "jupyter" or "marimo".
    kind: &'static str,
}

/// The project's notebooks: `.ipynb` files, and Python files that build a
/// `marimo.App`.
#[tauri::command]
pub async fn list_notebooks(state: State<'_, AppState>) -> Result<Vec<NotebookFile>, String> {
    let root = state.project_root().ok_or("No project is open")?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut out: Vec<NotebookFile> = project_files(&root)
            .filter_map(|p| {
                let kind = match p.extension()?.to_str()? {
                    "ipynb" => "jupyter",
                    "py" if is_marimo_notebook(&p) => "marimo",
                    _ => return None,
                };
                Some(NotebookFile {
                    path: p.to_string_lossy().into_owned(),
                    kind,
                })
            })
            .take(2_000)
            .collect();
        out.sort_by_cached_key(|n| n.path.to_lowercase());
        out
    })
    .await
    .map_err(|e| e.to_string())
}

/// The app object is created at the top of a marimo notebook, so its head is
/// enough to tell (see also `isMarimoSource` in the UI).
fn is_marimo_notebook(path: &Path) -> bool {
    let mut head = Vec::with_capacity(64 * 1024);
    let read = fs::File::open(path).and_then(|f| f.take(64 * 1024).read_to_end(&mut head));
    if read.is_err() {
        return false;
    }
    let head = String::from_utf8_lossy(&head);
    head.contains("marimo.App(")
        && head
            .lines()
            .any(|l| l.trim_start().starts_with("import marimo"))
}

/// Raw bytes of a slice of a file (for large text/log previews).
/// Returned as an ArrayBuffer to the frontend; `length` is capped at 8 MB.
#[tauri::command]
pub async fn read_file_range(
    state: State<'_, AppState>,
    path: String,
    offset: u64,
    length: u64,
) -> Result<tauri::ipc::Response, String> {
    use std::io::{Seek, SeekFrom};
    let file = resolve_in_project(&state, &path)?;
    let mut f = fs::File::open(&file).map_err(|e| format!("Cannot open {path}: {e}"))?;
    let size = f.metadata().map_err(|e| e.to_string())?.len();
    let start = offset.min(size);
    let len = length.min(8 * 1024 * 1024).min(size - start);
    f.seek(SeekFrom::Start(start)).map_err(|e| e.to_string())?;
    let mut buf = vec![0u8; len as usize];
    f.read_exact(&mut buf).map_err(|e| e.to_string())?;
    Ok(tauri::ipc::Response::new(buf))
}

/// Convert a document for preview without touching the original: legacy Word
/// and RTF via macOS `textutil` (to HTML), anything else via LibreOffice (to
/// PDF) when it is installed. Returns the path of the converted copy, which
/// lives in the app cache directory.
#[tauri::command]
pub async fn convert_document(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    path: String,
    to: String,
) -> Result<String, String> {
    use tauri::Manager;
    let src = resolve_in_project(&state, &path)?;
    if to != "html" && to != "pdf" {
        return Err(format!("Unsupported conversion target: {to}"));
    }
    let meta = fs::metadata(&src).map_err(|e| e.to_string())?;
    let stamp = (mtime_ms(&meta) as u64) ^ meta.len();
    let stem = src
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    let dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| e.to_string())?
        .join("previews")
        .join(format!("{stamp:x}"));
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let out = dir.join(format!("{stem}.{to}"));
    if out.exists() {
        return Ok(to_string(&out));
    }
    let src_s = to_string(&src);
    let dir_s = to_string(&dir);
    let out_s = to_string(&out);
    tauri::async_runtime::spawn_blocking(move || {
        let timeout = std::time::Duration::from_secs(120);
        let ok = |r: Result<(bool, String, String), String>| matches!(r, Ok((true, _, _)));
        if to == "html" && cfg!(target_os = "macos") {
            let args = [
                "-convert",
                "html",
                "-output",
                out_s.as_str(),
                src_s.as_str(),
            ]
            .map(String::from);
            if ok(crate::python::run_capture(
                "/usr/bin/textutil",
                &args,
                None,
                None,
                timeout,
            )) {
                return Ok(out_s);
            }
        }
        let soffice = crate::env::which("soffice").or_else(|| {
            let mac =
                std::path::PathBuf::from("/Applications/LibreOffice.app/Contents/MacOS/soffice");
            mac.exists().then_some(mac)
        });
        let Some(soffice) = soffice else {
            return Err(
                "No converter available for this format. Install LibreOffice to preview it.".into(),
            );
        };
        let target = if to == "html" { "html" } else { "pdf" };
        let args = [
            "--headless",
            "--convert-to",
            target,
            "--outdir",
            dir_s.as_str(),
            src_s.as_str(),
        ]
        .map(String::from);
        if ok(crate::python::run_capture(
            &soffice.to_string_lossy(),
            &args,
            None,
            None,
            timeout,
        )) && std::path::Path::new(&out_s).exists()
        {
            Ok(out_s)
        } else {
            Err("Conversion failed".into())
        }
    })
    .await
    .map_err(|e| e.to_string())?
}
