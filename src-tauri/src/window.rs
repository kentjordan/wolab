//! The size of wolab's window: small while no project is open, like the start window of
//! other Mac apps, and large with a project. The user can change both, and the page keeps
//! them. The setup window is as small as the start screen, which takes its place.

use std::sync::Mutex;

use tauri::{LogicalSize, Manager, PhysicalPosition, WebviewWindow};

/// The usual size and the smallest.
const START: [LogicalSize<f64>; 2] =
    [LogicalSize::new(830.0, 486.0), LogicalSize::new(740.0, 420.0)];
const PROJECT: [LogicalSize<f64>; 2] =
    [LogicalSize::new(1440.0, 900.0), LogicalSize::new(900.0, 560.0)];

/// What wolab's window is for right now, and where it was with the start screen and with
/// a project since wolab was started.
static MAIN: Mutex<Main> = Mutex::new(Main {
    project: None,
    places: [None; 2],
});

struct Main {
    project: Option<bool>,
    places: [Option<PhysicalPosition<i32>>; 2],
}

/// Make the window as large as it was with a project, or as small as with the start screen.
/// Windows are created hidden: this also shows them, as soon as their page is there.
#[tauri::command]
pub fn fit_window(
    window: WebviewWindow,
    project: bool,
    size: Option<(f64, f64)>,
) -> Result<(), String> {
    fit(&window, project, size).map_err(|e| e.to_string())
}

fn fit(window: &WebviewWindow, project: bool, size: Option<(f64, f64)>) -> tauri::Result<()> {
    let visible = window.is_visible()?;
    let mut place = None;
    if window.label() == "main" {
        let mut main = MAIN.lock().unwrap();
        // The page was only loaded again.
        if visible && main.project == Some(project) {
            return Ok(());
        }
        if visible && let Some(before) = main.project {
            main.places[usize::from(before)] = Some(window.outer_position()?);
        }
        main.project = Some(project);
        place = main.places[usize::from(project)];
        // The start screen takes the place of the setup.
        if !visible && !project && let Some(setup) = window.get_webview_window("setup") {
            place = Some(setup.outer_position()?);
        }
    }
    let [usual, least] = if project { PROJECT } else { START };
    window.set_min_size(Some(least))?;
    // The full screen stays as it is.
    if !window.is_fullscreen()? {
        let (mut width, mut height) = size.unwrap_or((usual.width, usual.height));
        if let Some(screen) = window.current_monitor()? {
            let area = screen.work_area().size.to_logical::<f64>(screen.scale_factor());
            (width, height) = (width.min(area.width), height.min(area.height));
        }
        let size = LogicalSize::new(width.max(least.width), height.max(least.height));
        window.set_size(size)?;
        match place {
            Some(place) if is_on_screen(window, place)? => window.set_position(place)?,
            _ => window.center()?,
        }
    }
    if !visible {
        window.show()?;
        window.set_focus()?;
    }
    Ok(())
}

/// Whether the window can be reached there: the screen may have been unplugged since.
fn is_on_screen(window: &WebviewWindow, place: PhysicalPosition<i32>) -> tauri::Result<bool> {
    let size = window.outer_size()?;
    Ok(window.available_monitors()?.iter().any(|screen| {
        let area = screen.work_area();
        let right = area.position.x + area.size.width as i32;
        let bottom = area.position.y + area.size.height as i32;
        place.x + size.width as i32 > area.position.x + 100
            && place.x < right - 100
            && place.y >= area.position.y
            && place.y < bottom - 50
    }))
}
