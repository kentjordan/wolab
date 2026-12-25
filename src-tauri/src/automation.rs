//! Debug-only automation bridge used for end-to-end verification.
//!
//! Only active in debug builds when `AN_AUTOMATION_PORT` is set. It accepts an
//! HTTP POST whose body is the body of an async JS function, evaluates it in
//! the main webview, and responds with `{"ok": bool, "value"|"error": ...}`.
//! Release builds never start the listener.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use tauri::{AppHandle, Manager};

static PENDING: LazyLock<Mutex<HashMap<u64, mpsc::Sender<String>>>> =
    LazyLock::new(Default::default);
static NEXT: AtomicU64 = AtomicU64::new(1);

pub fn start(app: &AppHandle) {
    if !cfg!(debug_assertions) {
        return;
    }
    let Some(port) = std::env::var("AN_AUTOMATION_PORT")
        .ok()
        .and_then(|p| p.parse::<u16>().ok())
    else {
        return;
    };
    let Ok(listener) = TcpListener::bind(("127.0.0.1", port)) else {
        eprintln!("automation: cannot bind 127.0.0.1:{port}");
        return;
    };
    eprintln!("automation: listening on 127.0.0.1:{port}");
    let app = app.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let app = app.clone();
            std::thread::spawn(move || {
                let _ = handle(&app, stream);
            });
        }
    });
}

fn handle(app: &AppHandle, mut stream: TcpStream) -> std::io::Result<()> {
    let mut reader = BufReader::new(stream.try_clone()?);
    let mut content_length = 0usize;
    let mut line = String::new();
    reader.read_line(&mut line)?; // request line
    loop {
        line.clear();
        reader.read_line(&mut line)?;
        let trimmed = line.trim();
        if trimmed.is_empty() {
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':')
            && k.eq_ignore_ascii_case("content-length")
        {
            content_length = v.trim().parse().unwrap_or(0);
        }
    }
    let mut body = vec![0u8; content_length];
    reader.read_exact(&mut body)?;
    let code = String::from_utf8_lossy(&body).into_owned();

    let id = NEXT.fetch_add(1, Ordering::SeqCst);
    let (tx, rx) = mpsc::channel();
    PENDING.lock().unwrap().insert(id, tx);
    let script = format!(
        "(async () => {{ let __r; try {{ __r = {{ ok: true, value: await (async () => {{ {code}\n }})() }}; }} \
         catch (e) {{ __r = {{ ok: false, error: String((e && e.stack) || e) }}; }} \
         let __s; try {{ __s = JSON.stringify(__r); }} catch (e) {{ __s = JSON.stringify({{ ok: false, error: 'unserializable result' }}); }} \
         window.__TAURI_INTERNALS__.invoke('dev_automation_result', {{ id: {id}, result: __s }}); }})();"
    );
    let result = match app.get_webview_window("main") {
        Some(win) => match win.eval(&script) {
            Ok(()) => rx
                .recv_timeout(Duration::from_secs(300))
                .unwrap_or_else(|_| r#"{"ok":false,"error":"timeout"}"#.to_owned()),
            Err(e) => format!(r#"{{"ok":false,"error":{:?}}}"#, e.to_string()),
        },
        None => r#"{"ok":false,"error":"no main window"}"#.to_owned(),
    };
    PENDING.lock().unwrap().remove(&id);
    let response = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        result.len(),
        result
    );
    stream.write_all(response.as_bytes())
}

#[tauri::command]
pub fn dev_automation_result(id: u64, result: String) {
    if let Some(tx) = PENDING.lock().unwrap().remove(&id) {
        let _ = tx.send(result);
    }
}
