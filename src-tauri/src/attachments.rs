//! What the user adds to a message for Claude: pictures (pasted, dropped or
//! picked) and files dropped from other apps.

use std::fs;
use std::path::Path;
use std::time::Duration;

use tauri::Manager;
use tauri::ipc::{InvokeBody, Request, Response};

const PICTURES: [&str; 11] = [
    "png", "jpg", "jpeg", "gif", "webp", "heic", "heif", "tif", "tiff", "bmp", "avif",
];

/// Keep a picture as a file for Claude and for the chat, which shows it (it is
/// served like the previews). Returns its path.
#[tauri::command]
pub async fn save_picture(app: tauri::AppHandle, request: Request<'_>) -> Result<String, String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("There is no picture.".into());
    };
    let extension = request
        .headers()
        .get("extension")
        .and_then(|v| v.to_str().ok())
        .filter(|v| PICTURES.contains(v))
        .unwrap_or("png");
    let cache = app.path().app_cache_dir().map_err(|e| e.to_string())?;
    let dir = cache.join("previews").join("pasted");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    // As long as Claude Code keeps its own records.
    let month = Duration::from_secs(30 * 24 * 60 * 60);
    for entry in fs::read_dir(&dir).into_iter().flatten().flatten() {
        let modified = entry.metadata().and_then(|m| m.modified());
        if modified.is_ok_and(|t| t.elapsed().is_ok_and(|age| age > month)) {
            let _ = fs::remove_file(entry.path());
        }
    }
    let file = dir.join(format!("{}.{extension}", uuid::Uuid::new_v4()));
    fs::write(&file, bytes).map_err(|e| e.to_string())?;
    Ok(file.to_string_lossy().into_owned())
}

/// The bytes of a picture the user added, which may be anywhere on the disk.
#[tauri::command]
pub async fn read_picture(path: String) -> Result<Response, String> {
    let extension = Path::new(&path)
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    if !PICTURES.contains(&extension.as_str()) {
        return Err(format!("{path} is not a picture."));
    }
    let bytes = fs::read(&path).map_err(|e| format!("Cannot read {path}: {e}"))?;
    Ok(Response::new(bytes))
}

/// The files being dropped from another app. A web page doesn't get to know
/// where they are, but macOS still has them on its drag pasteboard.
#[tauri::command]
pub fn dropped_paths() -> Vec<String> {
    #[cfg(target_os = "macos")]
    {
        use objc2_app_kit::{NSPasteboard, NSPasteboardNameDrag, NSPasteboardTypeFileURL};
        use objc2_foundation::NSURL;
        // SAFETY: both are constants of AppKit.
        let (drag, file_url) = unsafe { (NSPasteboardNameDrag, NSPasteboardTypeFileURL) };
        let items = NSPasteboard::pasteboardWithName(drag).pasteboardItems();
        items
            .iter()
            .flat_map(|items| items.iter())
            .filter_map(|item| item.stringForType(file_url))
            .filter_map(|url| NSURL::URLWithString(&url)?.filePathURL()?.path())
            .map(|path| path.to_string())
            .collect()
    }
    #[cfg(not(target_os = "macos"))]
    Vec::new()
}
