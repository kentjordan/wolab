//! The size of wolab's window: small while no project is open, like the start window of
//! other Mac apps. The setup window has the same size, so one takes the place of the other.

use std::sync::Mutex;

use tauri::{LogicalSize, PhysicalPosition, PhysicalSize, WebviewWindow};

const START: LogicalSize<f64> = LogicalSize::new(830.0, 486.0);
const PROJECT: LogicalSize<f64> = LogicalSize::new(1440.0, 900.0);
const PROJECT_MIN: LogicalSize<f64> = LogicalSize::new(900.0, 560.0);

/// Where the window was with the last project, and how large.
static BEFORE: Mutex<Option<(PhysicalPosition<i32>, PhysicalSize<u32>)>> = Mutex::new(None);

/// Make the window as large as a project needs it, or as small as the start screen is.
/// Windows are created hidden: this also shows them, as soon as their page is there.
#[tauri::command]
pub fn fit_window(window: WebviewWindow, project: bool) -> Result<(), String> {
    fit(&window, project).map_err(|e| e.to_string())
}

fn fit(window: &WebviewWindow, project: bool) -> tauri::Result<()> {
    let visible = window.is_visible()?;
    // Only the small one has a fixed size.
    let is_small = !window.is_resizable()?;
    if project && is_small {
        window.set_resizable(true)?;
        window.set_min_size(Some(PROJECT_MIN))?;
        if let Some((place, size)) = *BEFORE.lock().unwrap() {
            window.set_size(size)?;
            window.set_position(place)?;
        } else {
            let screen = window.current_monitor()?.map(|m| {
                let area = m.work_area().size.to_logical::<f64>(m.scale_factor());
                LogicalSize::new(PROJECT.width.min(area.width), PROJECT.height.min(area.height))
            });
            window.set_size(screen.unwrap_or(PROJECT))?;
            window.center()?;
        }
    } else if !project && !(is_small && visible) && !window.is_fullscreen()? {
        if visible {
            *BEFORE.lock().unwrap() = Some((window.outer_position()?, window.inner_size()?));
        }
        window.set_min_size(None::<LogicalSize<f64>>)?;
        window.set_resizable(false)?;
        window.set_size(START)?;
        window.center()?;
    }
    if !visible {
        window.show()?;
        window.set_focus()?;
    }
    Ok(())
}
