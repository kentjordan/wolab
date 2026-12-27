//! The menus at the top of the screen. wolab's page keeps the Project menu up to date
//! (`project_menu`) and does what is chosen in it (the event `project-menu`).

use std::path::Path;

use serde::Serialize;
use tauri::menu::{MenuItem, MenuItemBuilder, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Manager, Wry};

/// The templates for a new project, named as on the start screen.
const TEMPLATES: [(&str, &str); 4] = [
    ("empty", "Empty project…"),
    ("notebook", "marimo notebook…"),
    ("jupyter", "Jupyter notebook…"),
    ("python", "Empty Python…"),
];
const NEW: &str = "project-new:";
const RECENT: &str = "project-recent:";

/// What was chosen in the Project menu.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(tag = "action", rename_all = "camelCase")]
enum ProjectAction {
    New { template: &'static str },
    Open,
    OpenRecent { path: String },
    ClearRecent,
    Reveal,
    Close,
}

/// What changes in the Project menu. Nothing in it can be chosen until wolab's own window
/// is there: the setup window may come first.
struct ProjectMenu {
    new: Submenu<Wry>,
    open: MenuItem<Wry>,
    recent: Submenu<Wry>,
    reveal: MenuItem<Wry>,
    close: MenuItem<Wry>,
}

/// macOS menu: the Project menu, standard Edit items (needed for clipboard shortcuts
/// in the webview) but no Cmd+W "Close Window", so Cmd+W can close editor tabs.
/// Quit is routed through the frontend to confirm unsaved changes.
#[cfg(target_os = "macos")]
pub fn install(app: &tauri::App) -> tauri::Result<()> {
    use crate::setup_window;
    use tauri::Emitter;
    use tauri::menu::{AboutMetadata, MenuBuilder, SubmenuBuilder};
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
    let templates = TEMPLATES
        .iter()
        .map(|(id, title)| MenuItemBuilder::with_id(format!("{NEW}{id}"), title).build(app))
        .collect::<tauri::Result<Vec<_>>>()?;
    let new = templates
        .iter()
        .fold(SubmenuBuilder::new(app, "New Project"), |menu, item| {
            menu.item(item)
        })
        .enabled(false)
        .build()?;
    let project = ProjectMenu {
        new,
        // The page has the same shortcut. It gets the keys first, so this is only a reminder.
        open: MenuItemBuilder::with_id("project-open", "Open Folder…")
            .accelerator("CmdOrCtrl+O")
            .enabled(false)
            .build(app)?,
        recent: SubmenuBuilder::new(app, "Open Recent")
            .enabled(false)
            .build()?,
        reveal: MenuItemBuilder::with_id("project-reveal", "Reveal in Finder")
            .enabled(false)
            .build(app)?,
        close: MenuItemBuilder::with_id("project-close", "Close Project")
            .enabled(false)
            .build(app)?,
    };
    fill_recent(app.handle(), &project.recent, &[])?;
    let project_menu = SubmenuBuilder::new(app, "Project")
        .item(&project.new)
        .item(&project.open)
        .item(&project.recent)
        .separator()
        .item(&project.reveal)
        .separator()
        .item(&project.close)
        .build()?;
    app.manage(project);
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
        .items(&[&app_menu, &project_menu, &edit_menu, &window_menu])
        .build()?;
    app.set_menu(menu)?;
    app.on_menu_event(|app, event| match event.id().as_ref() {
        "setup" => setup_window::open(app, "setup"),
        // Only wolab's own window has unsaved changes to ask about.
        "quit" if app.get_webview_window("main").is_some() => {
            let _ = app.emit("quit-requested", ());
        }
        "quit" => app.exit(0),
        id => {
            if let Some(action) = project_action(id) {
                let _ = app.emit_to("main", "project-menu", action);
            }
        }
    });
    Ok(())
}

fn project_action(id: &str) -> Option<ProjectAction> {
    if let Some(template) = id.strip_prefix(NEW) {
        let (template, _) = TEMPLATES.iter().find(|(t, _)| *t == template)?;
        return Some(ProjectAction::New { template });
    }
    if let Some(path) = id.strip_prefix(RECENT) {
        return Some(ProjectAction::OpenRecent {
            path: path.to_owned(),
        });
    }
    Some(match id {
        "project-open" => ProjectAction::Open,
        "project-clear-recent" => ProjectAction::ClearRecent,
        "project-reveal" => ProjectAction::Reveal,
        "project-close" => ProjectAction::Close,
        _ => return None,
    })
}

/// Bring the Project menu up to date: the projects that were open lately, and whether
/// one is open now.
#[tauri::command]
pub fn project_menu(app: AppHandle, recent: Vec<String>, open: bool) -> Result<(), String> {
    let Some(menu) = app.try_state::<ProjectMenu>() else {
        return Ok(());
    };
    let update = || -> tauri::Result<()> {
        menu.new.set_enabled(true)?;
        menu.open.set_enabled(true)?;
        menu.recent.set_enabled(true)?;
        menu.reveal.set_enabled(open)?;
        menu.close.set_enabled(open)?;
        while menu.recent.remove_at(0)?.is_some() {}
        fill_recent(&app, &menu.recent, &recent)
    };
    update().map_err(|e| e.to_string())
}

fn fill_recent(app: &AppHandle, menu: &Submenu<Wry>, paths: &[String]) -> tauri::Result<()> {
    let home = app.path().home_dir().ok();
    for (path, label) in paths.iter().zip(labels(paths, home.as_deref())) {
        // A single & would be taken for the mark of a keyboard shortcut and left out.
        let label = label.replace('&', "&&");
        menu.append(&MenuItemBuilder::with_id(format!("{RECENT}{path}"), label).build(app)?)?;
    }
    if !paths.is_empty() {
        menu.append(&PredefinedMenuItem::separator(app)?)?;
    }
    let clear = MenuItemBuilder::with_id("project-clear-recent", "Clear Menu")
        .enabled(!paths.is_empty())
        .build(app)?;
    menu.append(&clear)
}

/// What Open Recent calls the projects: the names of their folders, and where they are
/// when two have the same name.
fn labels(paths: &[String], home: Option<&Path>) -> Vec<String> {
    let name = |path: &str| {
        Path::new(path)
            .file_name()
            .map_or_else(|| path.to_owned(), |n| n.to_string_lossy().into_owned())
    };
    paths
        .iter()
        .map(|path| {
            let own = name(path);
            if paths.iter().filter(|p| name(p) == own).count() < 2 {
                return own;
            }
            let parent = Path::new(path).parent().unwrap_or(Path::new("/"));
            let place = match home.and_then(|home| parent.strip_prefix(home).ok()) {
                Some(rest) if rest.as_os_str().is_empty() => "~".to_owned(),
                Some(rest) => format!("~/{}", rest.display()),
                None => parent.display().to_string(),
            };
            format!("{own} — {place}")
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn projects_with_the_same_name_say_where_they_are() {
        let paths = [
            "/Users/kent/Documents/sales",
            "/Users/kent/sales",
            "/Volumes/Work/sales",
            "/Users/kent/Documents/air",
        ]
        .map(String::from);
        assert_eq!(
            labels(&paths, Some(Path::new("/Users/kent"))),
            [
                "sales — ~/Documents",
                "sales — ~",
                "sales — /Volumes/Work",
                "air"
            ]
        );
        // Another user's folder that only starts the same way.
        let paths = ["/Users/kentjordan/a/x", "/Users/kent/b/x"].map(String::from);
        assert_eq!(
            labels(&paths, Some(Path::new("/Users/kent"))),
            ["x — /Users/kentjordan/a", "x — ~/b"]
        );
    }

    #[test]
    fn menu_items_tell_the_page_what_to_do() {
        assert_eq!(
            project_action("project-new:jupyter"),
            Some(ProjectAction::New {
                template: "jupyter"
            })
        );
        assert_eq!(project_action("project-new:other"), None);
        assert_eq!(
            project_action("project-recent:/Users/kent/a:b"),
            Some(ProjectAction::OpenRecent {
                path: "/Users/kent/a:b".into()
            })
        );
        assert_eq!(project_action("project-close"), Some(ProjectAction::Close));
        assert_eq!(project_action("setup"), None);
        let json = serde_json::to_string(&ProjectAction::OpenRecent { path: "/a".into() });
        assert_eq!(json.unwrap(), r#"{"action":"openRecent","path":"/a"}"#);
    }
}
