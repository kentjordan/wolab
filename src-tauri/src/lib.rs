mod agents;
mod attachments;
mod automation;
mod claude;
mod data;
mod env;
mod fs_ops;
mod http;
mod jupyter;
mod marimo;
mod process;
mod pty;
mod python;
mod recent;
mod save_as;
mod setup;
mod setup_window;
mod sidecar;
mod templates;
mod watcher;
mod window;

use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, WindowEvent};

/// Shared backend state: the open project and every long-lived child process.
#[derive(Default)]
pub struct AppState {
    project: Mutex<Option<PathBuf>>,
    watcher: Mutex<Option<watcher::ProjectWatcher>>,
    pub ptys: pty::PtyManager,
    pub claude: claude::ClaudeManager,
    pub marimo: marimo::MarimoManager,
    pub data: data::DataManager,
    pub jupyter: jupyter::JupyterManager,
    /// The uv that the setup window is running.
    pub setup: Mutex<Option<u32>>,
}

impl AppState {
    pub fn project_root(&self) -> Option<PathBuf> {
        self.project.lock().unwrap().clone()
    }

    /// Stop every child process (terminals, Claude sessions, notebook servers).
    fn shutdown(&self) {
        self.ptys.kill_all();
        let mut children = self.claude.take_all();
        if let Some(m) = self.marimo.take_child() {
            children.push(m);
        }
        if let Some(d) = self.data.take_child() {
            children.push(d);
        }
        if let Some(j) = self.jupyter.take_child() {
            children.push(j);
        }
        process::terminate_all(children.iter_mut().collect(), Duration::from_secs(3));
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ProjectInfo {
    root: String,
    name: String,
}

/// Open a project folder: validates it, makes it the sandbox for all file
/// commands and starts the filesystem watcher.
#[tauri::command]
async fn open_project(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
) -> Result<ProjectInfo, String> {
    // Canonicalise so paths match what the OS watcher reports (e.g. /tmp -> /private/tmp).
    let root = std::fs::canonicalize(&path).map_err(|e| format!("Cannot open {path}: {e}"))?;
    if !root.is_dir() {
        return Err(format!("{path} is not a folder"));
    }
    let previous = state.project_root();
    // File previews load project files through the asset protocol; only the
    // open project is reachable that way.
    let assets = app.asset_protocol_scope();
    if let Some(prev) = previous.as_ref().filter(|p| *p != &root) {
        let _ = assets.forbid_directory(prev, true);
    }
    let _ = assets.allow_directory(&root, true);
    if previous.as_ref() != Some(&root) {
        // A different project: its marimo server belongs to the old root.
        if let Some(mut child) = state.marimo.take_child() {
            std::thread::spawn(move || process::terminate(&mut child, Duration::from_secs(3)));
        }
    }
    let watcher = watcher::start(app, root.clone())?;
    *state.watcher.lock().unwrap() = Some(watcher);
    *state.project.lock().unwrap() = Some(root.clone());
    Ok(ProjectInfo {
        name: root
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| root.to_string_lossy().into_owned()),
        root: root.to_string_lossy().into_owned(),
    })
}

#[tauri::command]
async fn close_project(state: State<'_, AppState>) -> Result<(), String> {
    *state.watcher.lock().unwrap() = None;
    *state.project.lock().unwrap() = None;
    if let Some(mut child) = state.marimo.take_child() {
        std::thread::spawn(move || process::terminate(&mut child, Duration::from_secs(3)));
    }
    Ok(())
}

/// Turn SIGTERM/SIGINT/SIGHUP into a normal app exit so child processes
/// (marimo, Claude bridge, shells) are shut down instead of orphaned.
#[cfg(unix)]
mod signals {
    use std::sync::atomic::{AtomicI32, Ordering};
    use tauri::AppHandle;

    static WRITE_FD: AtomicI32 = AtomicI32::new(-1);

    extern "C" fn on_signal(_: libc::c_int) {
        let fd = WRITE_FD.load(Ordering::Relaxed);
        if fd >= 0 {
            // SAFETY: write(2) is async-signal-safe; the buffer is static.
            unsafe {
                libc::write(fd, b"x".as_ptr().cast(), 1);
            }
        }
    }

    pub fn install(app: AppHandle) {
        let mut fds = [0 as libc::c_int; 2];
        // SAFETY: plain pipe creation; fds is a valid two-element buffer.
        if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
            return;
        }
        WRITE_FD.store(fds[1], Ordering::Relaxed);
        for sig in [libc::SIGTERM, libc::SIGINT, libc::SIGHUP] {
            // SAFETY: installs a handler that only performs an async-signal-safe write.
            unsafe {
                libc::signal(sig, on_signal as *const () as libc::sighandler_t);
            }
        }
        let read_fd = fds[0];
        std::thread::spawn(move || {
            let mut buf = [0u8; 1];
            // SAFETY: blocking read of one byte from our own pipe.
            let n = unsafe { libc::read(read_fd, buf.as_mut_ptr().cast(), 1) };
            if n > 0 {
                app.exit(0);
            }
        });
    }
}

/// Called when the UI (re)loads: anything a previous page load started and can
/// no longer control (agent sessions, terminals, notebook event streams) is
/// stopped. The marimo server itself is kept; it is reused by the new page. The
/// Jupyter server ends with its host, which only talks to the page that started it.
#[tauri::command]
fn frontend_reset(state: State<'_, AppState>) {
    state.ptys.kill_all();
    let mut children = state.claude.take_all();
    if let Some(j) = state.jupyter.take_child() {
        children.push(j);
    }
    state.marimo.close_subscriptions();
    std::thread::spawn(move || {
        process::terminate_all(children.iter_mut().collect(), Duration::from_secs(4))
    });
}

/// Quit after the frontend has dealt with unsaved changes.
#[tauri::command]
fn quit_app(app: AppHandle) {
    app.exit(0);
}

/// macOS menu: standard Edit items (needed for clipboard shortcuts in the
/// webview) but no Cmd+W "Close Window", so Cmd+W can close editor tabs.
/// Quit is routed through the frontend to confirm unsaved changes.
#[cfg(target_os = "macos")]
fn install_menu(app: &tauri::App) -> tauri::Result<()> {
    use tauri::menu::{AboutMetadata, MenuBuilder, MenuItemBuilder, SubmenuBuilder};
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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    env::warm_up();

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(AppState::default())
        .setup(|app| {
            #[cfg(target_os = "macos")]
            install_menu(app)?;
            app.state::<AppState>().marimo.init(app.handle());
            // Converted document previews (convert_document) are served from here.
            if let Ok(cache) = app.path().app_cache_dir() {
                let previews = cache.join("previews");
                let _ = std::fs::create_dir_all(&previews);
                let _ = app.asset_protocol_scope().allow_directory(&previews, true);
            }
            if let Ok(data) = app.path().app_data_dir() {
                python::init(&data);
            }
            #[cfg(unix)]
            signals::install(app.handle().clone());
            automation::start(app.handle());
            setup_window::start(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            open_project,
            close_project,
            quit_app,
            frontend_reset,
            fs_ops::list_dir,
            fs_ops::read_text_file,
            fs_ops::write_text_file,
            fs_ops::stat,
            fs_ops::create_file,
            fs_ops::create_dir,
            fs_ops::rename_path,
            fs_ops::delete_path,
            fs_ops::list_project_files,
            fs_ops::read_file_range,
            fs_ops::convert_document,
            agents::agent_that_changed,
            attachments::save_picture,
            attachments::read_picture,
            attachments::dropped_paths,
            save_as::save_as,
            recent::project_summary,
            window::fit_window,
            pty::pty_spawn,
            pty::pty_write,
            pty::pty_resize,
            pty::pty_kill,
            python::python_env_info,
            python::project_python,
            python::format_python,
            setup::python_setup,
            setup_window::setup_status,
            setup_window::setup_install,
            setup_window::setup_open,
            setup_window::setup_close,
            marimo::marimo_start,
            marimo::marimo_stop,
            marimo::marimo_status,
            marimo::marimo_log,
            marimo::marimo_catalog,
            marimo::marimo_api,
            marimo::marimo_events_open,
            marimo::marimo_events_close,
            claude::claude_info,
            claude::claude_start,
            claude::claude_auth,
            claude::claude_send,
            claude::claude_stop,
            automation::dev_automation_result,
            data::data_request,
            templates::project_template_tools,
            templates::project_template_files,
            templates::suggest_project_name,
            templates::create_project,
            jupyter::jupyter_start,
            jupyter::jupyter_send,
            jupyter::jupyter_stop,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|app, event| match event {
        RunEvent::Exit => {
            setup_window::cancel(app);
            app.state::<AppState>().shutdown();
        }
        RunEvent::WindowEvent {
            label,
            event: WindowEvent::Destroyed,
            ..
        } if label == "setup" => setup_window::cancel(app),
        _ => {}
    });
}
