//! What the start screen says about a project that was open before. This only looks
//! at its files, nothing runs.

use std::fs::{self, File};
use std::io::Read;
use std::path::Path;
use std::time::SystemTime;

use serde::Serialize;

use crate::{fs_ops, python};

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSummary {
    /// "marimo", "jupyter", "python" or "folder". None when the folder isn't there.
    kind: Option<&'static str>,
    /// "3.12"
    python: Option<String>,
    /// The folder of its environment, and how many packages are in it.
    venv: Option<String>,
    packages: usize,
    /// The last change in its folder.
    changed_ms: Option<f64>,
}

#[tauri::command]
pub async fn project_summary(path: String) -> Result<ProjectSummary, String> {
    tauri::async_runtime::spawn_blocking(move || summary(Path::new(&path)))
        .await
        .map_err(|e| e.to_string())
}

fn summary(root: &Path) -> ProjectSummary {
    let Ok(meta) = fs::metadata(root) else {
        return ProjectSummary::default();
    };
    let venv = python::find_venv(root);
    let kind = kind(root).unwrap_or(if venv.is_some() { "python" } else { "folder" });
    ProjectSummary {
        kind: Some(kind),
        python: match &venv {
            Some(venv) => fs::read_to_string(venv.join("pyvenv.cfg")).ok(),
            None => fs::read_to_string(root.join(".python-version")).ok(),
        }
        .and_then(|text| version(&text)),
        packages: venv.as_deref().map(packages).unwrap_or_default(),
        venv: venv.and_then(|v| Some(v.file_name()?.to_string_lossy().into_owned())),
        changed_ms: Some(fs_ops::mtime_ms(&meta)),
    }
}

/// The notebook that was changed last decides, then any Python file.
fn kind(root: &Path) -> Option<&'static str> {
    let mut notebook: Option<(SystemTime, &'static str)> = None;
    let mut python = None;
    for dir in [root.to_path_buf(), root.join("notebooks")] {
        for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
            let path = entry.path();
            let kind = match path.extension().and_then(|e| e.to_str()) {
                Some("ipynb") => "jupyter",
                Some("py") if is_marimo(&path) => "marimo",
                Some("py") => {
                    python = Some("python");
                    continue;
                }
                _ => continue,
            };
            let changed = entry.metadata().and_then(|m| m.modified());
            let changed = changed.unwrap_or(SystemTime::UNIX_EPOCH);
            if notebook.is_none_or(|(at, _)| changed > at) {
                notebook = Some((changed, kind));
            }
        }
    }
    notebook.map(|(_, kind)| kind).or(python)
}

/// A marimo notebook is a Python file that creates a marimo app at its beginning.
fn is_marimo(path: &Path) -> bool {
    let mut start = Vec::new();
    let read = File::open(path).and_then(|f| f.take(16 * 1024).read_to_end(&mut start));
    let start = String::from_utf8_lossy(&start);
    read.is_ok() && start.contains("import marimo") && start.contains("marimo.App(")
}

/// The first version in a text: "3.12" for "version_info = 3.12.14" or "cpython-3.12.4".
fn version(text: &str) -> Option<String> {
    let from = text.find("3.")?;
    let minor: String = text[from + 2..]
        .chars()
        .take_while(char::is_ascii_digit)
        .collect();
    let version = format!("3.{minor}");
    python::is_version(&version).then_some(version)
}

fn packages(venv: &Path) -> usize {
    let pythons = fs::read_dir(venv.join("lib")).into_iter().flatten();
    pythons
        .flatten()
        .filter_map(|python| fs::read_dir(python.path().join("site-packages")).ok())
        .flat_map(|entries| entries.flatten())
        .filter(|e| e.path().extension().is_some_and(|x| x == "dist-info"))
        .count()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_version_is_found_in_both_files() {
        let uv = "home = /opt/python/bin\nimplementation = CPython\nuv = 0.12.16\nversion_info = 3.13.15\n";
        assert_eq!(version(uv).as_deref(), Some("3.13"));
        assert_eq!(version("version = 3.9.6\n").as_deref(), Some("3.9"));
        assert_eq!(version("cpython-3.12.4\n").as_deref(), Some("3.12"));
        assert_eq!(version("pypy\n"), None);
    }
}
