//! The menus at the top of the screen.

/// macOS menu: standard Edit items (needed for clipboard shortcuts in the
/// webview) but no Cmd+W "Close Window", so Cmd+W can close editor tabs.
/// Quit is routed through the frontend to confirm unsaved changes.
#[cfg(target_os = "macos")]
pub fn install(app: &tauri::App) -> tauri::Result<()> {
    use crate::setup_window;
    use tauri::menu::{AboutMetadata, MenuBuilder, MenuItemBuilder, SubmenuBuilder};
    use tauri::{Emitter, Manager};
    let setup = MenuItemBuilder::with_id("setup", "Setup…").build(app)?;
    let quit = MenuItemBuilder::with_id("quit", "Quit wolab")
        .accelerator("CmdOrCtrl+Q")
        .build(app)?;
    // The rest is in the bundle: icon, version, copyright and Credits.rtf. This only leaves
    // out the number that macOS adds in brackets, which is the version again.
    let about = AboutMetadata {
        short_version: Some(String::new()),
        ..Default::default()
    };
    let app_menu = SubmenuBuilder::new(app, "wolab")
        .about(Some(about))
        .separator()
        .item(&setup)
        .separator()
        .services()
        .separator()
        .hide()
        .hide_others()
        .show_all()
        .separator()
        .item(&quit)
        .build()?;
    let edit_menu = SubmenuBuilder::new(app, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;
    let window_menu = SubmenuBuilder::new(app, "Window")
        .minimize()
        .maximize()
        .separator()
        .fullscreen()
        .build()?;
    let menu = MenuBuilder::new(app)
        .items(&[&app_menu, &edit_menu, &window_menu])
        .build()?;
    app.set_menu(menu)?;
    app.on_menu_event(|app, event| match event.id().as_ref() {
        "setup" => setup_window::open(app, "setup"),
        // Only wolab's own window has unsaved changes to ask about.
        "quit" if app.get_webview_window("main").is_some() => {
            let _ = app.emit("quit-requested", ());
        }
        "quit" => app.exit(0),
        _ => {}
    });
    Ok(())
}
