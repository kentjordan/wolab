//! Files dropped from other apps on a message for Claude.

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
