//! Which AI agent changed a file, when it wasn't Claude in this window.
//!
//! Claude Code keeps a record of each session, wherever it runs: in a terminal,
//! an editor or another app. A tool call in there that changes the file, and
//! that isn't over yet or only since a moment ago, tells where a change is from.

use std::fs::{self, File};
use std::io::{self, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::Value;

use crate::env;

/// A session that wrote nothing for this long isn't at work: no command of Claude's takes longer.
const AT_WORK: Duration = Duration::from_secs(10 * 60);
/// How much of a record is read, from its end. A single edit can put a whole notebook in it.
const TAIL: u64 = 8 << 20;

/// The agent that changed the file at `path` at the time `since` or later. The
/// time is written as in the records: "2026-01-31T12:00:00.000Z".
#[tauri::command]
pub async fn agent_that_changed(path: PathBuf, since: String) -> Option<&'static str> {
    let folder = std::env::var_os("CLAUDE_CONFIG_DIR")
        .map(PathBuf::from)
        .or_else(|| Some(env::home_dir()?.join(".claude")))?;
    let mut records = Vec::new();
    find_records(&folder.join("projects"), 3, &mut records);
    records
        .iter()
        .filter_map(|record| tail(record).ok())
        .any(|record| changes(&record, &path, &since))
        .then_some("Claude Code")
}

/// Records of sessions at work: `<project>/<session>.jsonl`, and those of their
/// subagents in `<project>/<session>/subagents`.
fn find_records(dir: &Path, depth: u8, found: &mut Vec<PathBuf>) {
    for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
        let (path, Ok(meta)) = (entry.path(), entry.metadata()) else {
            continue;
        };
        if meta.is_dir() {
            if depth > 0 {
                find_records(&path, depth - 1, found);
            }
        } else if path.extension().is_some_and(|e| e == "jsonl")
            && meta
                .modified()
                .is_ok_and(|t| t.elapsed().is_ok_and(|age| age < AT_WORK))
        {
            found.push(path);
        }
    }
}

fn tail(record: &Path) -> io::Result<String> {
    let mut file = File::open(record)?;
    let start = file.metadata()?.len().saturating_sub(TAIL);
    file.seek(SeekFrom::Start(start))?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

/// Whether a tool call in the record changes the file and wasn't over before `since`.
fn changes(record: &str, path: &Path, since: &str) -> bool {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    let mut calls: Vec<String> = Vec::new();
    for line in record.lines() {
        // Few lines have to be read in full.
        let relevant = (line.contains(name) && line.contains("\"tool_use\""))
            || calls.iter().any(|id| line.contains(id));
        let Some(entry) = relevant
            .then(|| serde_json::from_str::<Value>(line).ok())
            .flatten()
        else {
            continue;
        };
        // Entries of other types repeat calls that are long over.
        let is_call = entry["type"] == "assistant";
        let content = entry["message"]["content"].as_array();
        for block in content.into_iter().flatten() {
            if is_call && block["type"] == "tool_use" && can_change(block, path, name) {
                calls.extend(block["id"].as_str().map(str::to_owned));
            } else if block["type"] == "tool_result"
                && entry["timestamp"].as_str().is_none_or(|t| t < since)
            {
                calls.retain(|id| block["tool_use_id"] != id.as_str());
            }
        }
    }
    !calls.is_empty()
}

fn can_change(call: &Value, path: &Path, name: &str) -> bool {
    let input = &call["input"];
    match call["name"].as_str() {
        Some("Edit" | "MultiEdit" | "Write" | "NotebookEdit") => {
            let file = input["file_path"]
                .as_str()
                .or_else(|| input["notebook_path"].as_str());
            file.is_some_and(|file| same_file(Path::new(file), path))
        }
        Some("Bash") => input["command"].as_str().is_some_and(|c| c.contains(name)),
        _ => false,
    }
}

fn same_file(a: &Path, b: &Path) -> bool {
    a == b || fs::canonicalize(a).is_ok_and(|a| fs::canonicalize(b).is_ok_and(|b| a == b))
}

#[cfg(test)]
mod tests {
    use super::*;

    const CALL: &str = r#"{"type":"assistant","timestamp":"2026-01-31T12:00:00.000Z","message":{"content":[{"type":"tool_use","id":"t1","name":"Edit","input":{"file_path":"/p/main.py"}}]}}"#;
    const RESULT: &str = r#"{"type":"user","timestamp":"2026-01-31T12:00:05.000Z","message":{"content":[{"type":"tool_result","tool_use_id":"t1"}]}}"#;
    const REPEATED: &str = r#"{"type":"api-request-blob","message":{"content":[{"type":"tool_use","id":"t1","name":"Edit","input":{"file_path":"/p/main.py"}}]}}"#;

    fn changed(record: &[&str], file: &str, since: &str) -> bool {
        let since = format!("2026-01-31T12:00:{since}.000Z");
        changes(&record.join("\n"), Path::new(file), &since)
    }

    #[test]
    fn a_call_counts_until_it_is_over() {
        assert!(changed(&[CALL], "/p/main.py", "59"));
        assert!(changed(&[CALL, RESULT], "/p/main.py", "04"));
        assert!(!changed(&[CALL, RESULT], "/p/main.py", "06"));
        assert!(!changed(&[CALL, RESULT, REPEATED], "/p/main.py", "06"));
        assert!(!changed(&[CALL], "/p/other/main.py", "00"));
    }
}
