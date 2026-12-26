//! New projects from templates: an empty folder, a marimo or Jupyter notebook
//! or a Python project, each with its own virtual environment where it applies.
//! All of them come with instructions for Claude Code and other AI agents
//! (the texts are in `templates/`).
//!
//! Setup output (uv / venv / pip) is streamed to the UI line by line.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;

use crate::setup::{SetupEvent, run_step};
use crate::{env, python, sidecar};

/// marimo version written into new notebooks (marimo updates it on save).
const MARIMO_VERSION: &str = "0.26.1";

#[derive(Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "camelCase")]
pub enum Template {
    Empty,
    Notebook,
    Jupyter,
    Python,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Created {
    root: String,
    /// The folder exists but setting up its environment failed.
    setup_error: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TemplateTools {
    uv: Option<String>,
    python: Option<String>,
    /// The Python version that a new project gets unless another one is picked.
    python_version: String,
    default_parent: Option<String>,
}

/// Which tools a new project's environment will be built with.
#[tauri::command]
pub fn project_template_tools() -> TemplateTools {
    let home = env::home_dir();
    let default_parent = home.as_ref().map(|h| {
        let docs = h.join("Documents");
        if docs.is_dir() { docs } else { h.clone() }
    });
    TemplateTools {
        uv: env::which("uv").map(|p| p.to_string_lossy().into_owned()),
        python: python3().map(|p| p.to_string_lossy().into_owned()),
        python_version: python::default_version(),
        default_parent: default_parent.map(|p| p.to_string_lossy().into_owned()),
    }
}

/// What a new project will contain. Folders end with a slash.
#[tauri::command]
pub fn project_template_files(template: Template) -> Vec<&'static str> {
    let uv = env::which("uv").is_some();
    let mut files: Vec<_> = files_for(template, "", uv.then_some(sidecar::PYTHON))
        .into_iter()
        .chain(agent_files(template, "", uv))
        .map(|(file, _)| file)
        .collect();
    if template != Template::Empty {
        files.push(".venv/");
        if uv {
            files.push("uv.lock");
        }
    }
    files
}

/// `base`, or `base-2`, `base-3`… : the first name not taken in `parent`.
#[tauri::command]
pub fn suggest_project_name(parent: String, base: String) -> String {
    let parent = Path::new(&parent);
    let base = if base.trim().is_empty() {
        "untitled"
    } else {
        base.trim()
    };
    if !parent.join(base).exists() {
        return base.to_owned();
    }
    (2..1000)
        .map(|i| format!("{base}-{i}"))
        .find(|n| !parent.join(n).exists())
        .unwrap_or_else(|| format!("{base}-{}", uuid::Uuid::new_v4().simple()))
}

#[tauri::command]
pub async fn create_project(
    parent: String,
    name: String,
    template: Template,
    python: Option<String>,
    on_event: Channel<SetupEvent>,
) -> Result<Created, String> {
    if let Some(bad) = python.as_deref().filter(|v| !python::is_version(v)) {
        return Err(format!("Not a Python version: {bad}"));
    }
    tauri::async_runtime::spawn_blocking(move || {
        create(&parent, &name, template, python.as_deref(), &on_event)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn python3() -> Option<PathBuf> {
    env::which("python3").or_else(|| env::which("python"))
}

fn validate_name(name: &str) -> Result<&str, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("Enter a project name.".into());
    }
    if name == "." || name == ".." || name.contains(['/', '\\', '\0', ':']) {
        return Err("A project name can't contain / \\ or : characters.".into());
    }
    if name.chars().count() > 100 {
        return Err("The project name is too long.".into());
    }
    Ok(name)
}

/// A valid PEP 508 project name derived from the folder name.
fn package_name(name: &str) -> String {
    let mut out = String::new();
    for c in name.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_lowercase());
        } else if !out.ends_with('-') {
            out.push('-');
        }
    }
    let out = out.trim_matches('-').to_owned();
    if out.is_empty() {
        "project".into()
    } else {
        out
    }
}

/// `python`: the version that uv has to use, if uv sets up the environment.
fn files_for(template: Template, name: &str, python: Option<&str>) -> Vec<(&'static str, String)> {
    let pyproject = |deps: &str| {
        format!(
            "[project]\nname = \"{}\"\nversion = \"0.1.0\"\ndescription = \"\"\nrequires-python = \">={}\"\ndependencies = [{deps}]\n",
            package_name(name),
            python.unwrap_or("3.10")
        )
    };
    let mut files = match template {
        Template::Empty => return vec![],
        Template::Python => vec![
            (
                "main.py",
                format!(
                    "def main() -> None:\n    print(\"Hello from {}!\")\n\n\nif __name__ == \"__main__\":\n    main()\n",
                    name.replace('\\', "\\\\").replace('"', "\\\"")
                ),
            ),
            ("pyproject.toml", pyproject("")),
        ],
        Template::Jupyter => vec![
            ("notebook.ipynb", jupyter_notebook(name)),
            ("pyproject.toml", pyproject("\"ipykernel\"")),
        ],
        Template::Notebook => vec![
            (
                "notebook.py",
                format!(
                    r#"import marimo

__generated_with = "{MARIMO_VERSION}"
app = marimo.App(width="medium")


@app.cell
def _():
    import marimo as mo
    return (mo,)


@app.cell
def _(mo):
    mo.md(r"""
    # {title}

    Add cells here, or ask Claude Code to build the analysis with you.
    """)
    return


if __name__ == "__main__":
    app.run()
"#,
                    title = name.replace("\"\"\"", "")
                ),
            ),
            ("pyproject.toml", pyproject("\"marimo\"")),
        ],
    };
    if let Some(version) = python {
        files.push((".python-version", format!("{version}\n")));
    }
    files
}

/// What AI agents have to know about the project, and how Claude Code does
/// recurring work in it. `uv`: whether that is there to manage the packages.
fn agent_files(template: Template, name: &str, uv: bool) -> Vec<(&'static str, String)> {
    macro_rules! text {
        ($file:literal) => {
            include_str!(concat!("../templates/", $file))
        };
    }
    let mut files = vec![
        (".gitignore", text!("gitignore.txt")),
        ("CLAUDE.md", text!("for-claude.md")),
        (".claude/skills/commit/SKILL.md", text!("skill-commit.md")),
        (
            ".claude/agents/code-reviewer.md",
            text!("agent-code-reviewer.md"),
        ),
    ];
    files.extend(match template {
        Template::Empty => vec![("AGENTS.md", text!("agents-empty.md"))],
        Template::Python => vec![
            ("AGENTS.md", text!("agents-python.md")),
            (".claude/rules/tests.md", text!("rule-tests.md")),
            (
                ".claude/skills/write-tests/SKILL.md",
                text!("skill-write-tests.md"),
            ),
        ],
        Template::Notebook => vec![
            ("AGENTS.md", text!("agents-marimo.md")),
            (".claude/rules/marimo.md", text!("rule-marimo.md")),
            (
                ".claude/skills/share-notebook/SKILL.md",
                text!("skill-share-marimo.md"),
            ),
        ],
        Template::Jupyter => vec![
            ("AGENTS.md", text!("agents-jupyter.md")),
            (".claude/rules/jupyter.md", text!("rule-jupyter.md")),
            (
                ".claude/skills/share-notebook/SKILL.md",
                text!("skill-share-jupyter.md"),
            ),
        ],
    });
    if matches!(template, Template::Notebook | Template::Jupyter) {
        files.extend([
            (
                ".claude/skills/analyze-data/SKILL.md",
                text!("skill-analyze-data.md"),
            ),
            (
                ".claude/skills/make-chart/SKILL.md",
                text!("skill-make-chart.md"),
            ),
        ]);
    }
    files
        .into_iter()
        .map(|(file, text)| (file, with_commands(text, uv).replace("{name}", name)))
        .collect()
}

/// `text` with the commands that work in the new project.
fn with_commands(text: &str, uv: bool) -> String {
    let commands = if uv {
        [
            ("{python}", "uv run python"),
            ("{tool}", "uv run "),
            ("{ruff}", "uvx ruff"),
            ("{add}", "uv add"),
            ("{add-dev}", "uv add --dev"),
            (
                "{jupyter-execute}",
                "uv run --with nbclient jupyter execute",
            ),
            (
                "{jupyter-nbconvert}",
                "uv run --with nbconvert jupyter nbconvert",
            ),
            (
                "{marimo-ipynb}",
                "uv run --with nbformat marimo export ipynb",
            ),
            (
                "{packages}",
                "`pyproject.toml` lists the packages and `uv.lock` their exact versions. Change them with `uv add` and `uv remove`, not by hand.",
            ),
            (
                "{new-environment}",
                "start one with `uv init --bare`, and add packages with `uv add <package>`.",
            ),
        ]
    } else {
        [
            ("{python}", ".venv/bin/python"),
            ("{tool}", ".venv/bin/"),
            ("{ruff}", ".venv/bin/ruff"),
            ("{add}", ".venv/bin/python -m pip install"),
            ("{add-dev}", ".venv/bin/python -m pip install"),
            ("{jupyter-execute}", ".venv/bin/jupyter execute"),
            ("{jupyter-nbconvert}", ".venv/bin/jupyter nbconvert"),
            ("{marimo-ipynb}", ".venv/bin/marimo export ipynb"),
            (
                "{packages}",
                "Add every package you install to `dependencies` in `pyproject.toml`. If a command is missing in `.venv/bin`, install its package first (`pytest`, `ruff`, `nbclient`, `nbconvert`, `nbformat`).",
            ),
            (
                "{new-environment}",
                "start one with `python3 -m venv .venv`, and add packages with `.venv/bin/python -m pip install <package>`.",
            ),
        ]
    };
    commands.iter().fold(text.to_owned(), |text, (key, value)| {
        text.replace(key, value)
    })
}

/// An nbformat 4.5 notebook with a title cell and an empty code cell.
fn jupyter_notebook(name: &str) -> String {
    let id = || uuid::Uuid::new_v4().simple().to_string()[..8].to_owned();
    let nb = serde_json::json!({
        "cells": [
            {
                "cell_type": "markdown",
                "id": id(),
                "metadata": {},
                "source": [format!("# {name}\n"), "\n", "Run cells with Shift+Enter, or ask Claude Code to build the analysis with you."]
            },
            {
                "cell_type": "code",
                "execution_count": null,
                "id": id(),
                "metadata": {},
                "outputs": [],
                "source": []
            }
        ],
        "metadata": {
            "kernelspec": { "display_name": "Python 3 (ipykernel)", "language": "python", "name": "python3" },
            "language_info": { "name": "python" }
        },
        "nbformat": 4,
        "nbformat_minor": 5
    });
    let mut text = serde_json::to_string_pretty(&nb).unwrap_or_default();
    text.push('\n');
    text
}

fn create(
    parent: &str,
    name: &str,
    template: Template,
    python: Option<&str>,
    events: &Channel<SetupEvent>,
) -> Result<Created, String> {
    let name = validate_name(name)?;
    let parent = Path::new(parent);
    if !parent.is_absolute() || !parent.is_dir() {
        return Err(format!("{} is not a folder.", parent.display()));
    }
    let root = parent.join(name);
    if root.exists() {
        return Err(format!(
            "A file or folder named “{name}” already exists in {}.",
            parent.display()
        ));
    }

    let send = |e: SetupEvent| {
        let _ = events.send(e);
    };
    send(SetupEvent::Step {
        id: "files".into(),
        label: "Create project folder".into(),
    });
    std::fs::create_dir(&root).map_err(|e| format!("Cannot create {}: {e}", root.display()))?;
    let mut files = files_for(template, name, python);
    files.extend(agent_files(template, name, env::which("uv").is_some()));
    for (file, content) in files {
        let path = root.join(file);
        path.parent()
            .map_or(Ok(()), std::fs::create_dir_all)
            .and_then(|()| std::fs::write(&path, content))
            .map_err(|e| format!("Cannot write {file}: {e}"))?;
        send(SetupEvent::Log {
            line: format!("created {file}"),
        });
    }
    send(SetupEvent::StepDone { id: "files".into() });

    let root = root.canonicalize().unwrap_or(root);
    let setup_error = match template {
        Template::Empty => None,
        _ => setup_env(&root, template, &send).err(),
    };
    Ok(Created {
        root: root.to_string_lossy().into_owned(),
        setup_error,
    })
}

/// Build `.venv` (and install marimo for notebooks): `uv sync` when uv is
/// available, otherwise `python3 -m venv` and pip.
fn setup_env(root: &Path, template: Template, send: &dyn Fn(SetupEvent)) -> Result<(), String> {
    let step = |id: &str, label: &str, program: &Path, args: &[&str]| {
        run_step(root, send, id, label, program, args)
    };
    if let Some(uv) = env::which("uv") {
        let label = match template {
            Template::Notebook => "Create .venv and install marimo (uv)",
            Template::Jupyter => "Create .venv and install ipykernel (uv)",
            _ => "Create .venv (uv)",
        };
        return step("env", label, &uv, &["sync"]);
    }
    let python = python3().ok_or("Python 3 was not found. Install Python 3.10+ or uv, then create the environment from the terminal.")?;
    step(
        "venv",
        "Create .venv (python -m venv)",
        &python,
        &["-m", "venv", ".venv"],
    )?;
    let package = match template {
        Template::Notebook => Some("marimo"),
        Template::Jupyter => Some("ipykernel"),
        _ => None,
    };
    if let Some(package) = package {
        let venv_python = root.join(".venv/bin/python");
        let label = format!("Install {package} (pip)");
        step(
            "install",
            &label,
            &venv_python,
            &[
                "-m",
                "pip",
                "install",
                "--disable-pip-version-check",
                package,
            ],
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn package_names_are_valid() {
        assert_eq!(package_name("My Project"), "my-project");
        assert_eq!(package_name("BTC/USDT analysis!"), "btc-usdt-analysis");
        assert_eq!(package_name("…"), "project");
    }

    #[test]
    fn agent_files_have_no_gaps() {
        for template in [
            Template::Empty,
            Template::Notebook,
            Template::Jupyter,
            Template::Python,
        ] {
            for uv in [true, false] {
                for (file, text) in agent_files(template, "demo", uv) {
                    for part in text.split('{').skip(1) {
                        let word = part.split('}').next().unwrap_or_default();
                        assert!(
                            word.contains(|c: char| c != '-' && !c.is_ascii_lowercase()),
                            "{{{word}}} is left in {file}"
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn names_are_validated() {
        assert!(validate_name("  ").is_err());
        assert!(validate_name("a/b").is_err());
        assert!(validate_name("..").is_err());
        assert_eq!(validate_name(" demo ").unwrap(), "demo");
    }
}
