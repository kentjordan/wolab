//! Saving what a chart makes when its own save button is clicked, a picture for example.

use std::fs;

use tauri::ipc::{InvokeBody, Request};
use tauri_plugin_dialog::DialogExt;

/// Ask where to save a file, and save it there. The page can only suggest a name and
/// a folder: where the file goes is up to the user. Returns its path.
#[tauri::command]
pub async fn save_as(
    window: tauri::WebviewWindow,
    request: Request<'_>,
) -> Result<Option<String>, String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("There is nothing to save.".into());
    };
    let suggested = request.headers().get("suggested");
    let suggested = suggested
        .and_then(|url| url.to_str().ok()?.parse::<tauri::Url>().ok())
        .and_then(|url| url.to_file_path().ok())
        .ok_or("The file has no name.")?;
    let mut dialog = window.dialog().file().set_parent(&window);
    if let (Some(folder), Some(name)) = (suggested.parent(), suggested.file_name()) {
        dialog = dialog
            .set_directory(folder)
            .set_file_name(name.to_string_lossy());
    }
    // Keeps the ending when the user types another name.
    if let Some(ending) = suggested.extension().and_then(|e| e.to_str()) {
        dialog = dialog.add_filter(ending.to_uppercase(), &[ending]);
    }
    let chosen = tauri::async_runtime::spawn_blocking(move || dialog.blocking_save_file())
        .await
        .map_err(|e| e.to_string())?;
    let Some(path) = chosen.and_then(|path| path.into_path().ok()) else {
        return Ok(None);
    };
    fs::write(&path, bytes).map_err(|e| format!("Cannot write {}: {e}", path.display()))?;
    Ok(Some(path.to_string_lossy().into_owned()))
}
