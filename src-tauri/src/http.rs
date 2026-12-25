//! Minimal HTTP/1.1 client for the local marimo server (loopback only):
//! plain requests plus a Server-Sent Events reader. Avoids a full HTTP stack
//! for a handful of JSON calls and one event stream.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Shutdown, SocketAddr, TcpStream};
use std::time::Duration;

pub struct Response {
    pub status: u16,
    pub body: Vec<u8>,
}

fn connect(port: u16, timeout: Duration) -> Result<TcpStream, String> {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let stream = TcpStream::connect_timeout(&addr, Duration::from_secs(3))
        .map_err(|e| format!("Cannot reach marimo: {e}"))?;
    stream.set_read_timeout(Some(timeout)).ok();
    stream.set_write_timeout(Some(Duration::from_secs(10))).ok();
    Ok(stream)
}

fn write_request(
    stream: &mut TcpStream,
    port: u16,
    method: &str,
    path: &str,
    headers: &[(&str, String)],
    body: Option<&[u8]>,
    keep_alive: bool,
) -> Result<(), String> {
    let mut head = format!("{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n");
    head.push_str(if keep_alive {
        "Connection: keep-alive\r\n"
    } else {
        "Connection: close\r\n"
    });
    for (k, v) in headers {
        head.push_str(&format!("{k}: {v}\r\n"));
    }
    if body.is_some() || method != "GET" {
        let len = body.map_or(0, <[u8]>::len);
        head.push_str(&format!("Content-Length: {len}\r\n"));
    }
    head.push_str("\r\n");
    stream
        .write_all(head.as_bytes())
        .and_then(|_| body.map_or(Ok(()), |b| stream.write_all(b)))
        .map_err(|e| format!("marimo request failed: {e}"))
}

/// Status line and headers; leaves the reader positioned at the body.
fn read_head(reader: &mut impl BufRead) -> Result<(u16, Vec<(String, String)>), String> {
    let mut line = String::new();
    reader.read_line(&mut line).map_err(|e| e.to_string())?;
    let status = line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| format!("Bad HTTP response: {line:?}"))?;
    let mut headers = Vec::new();
    loop {
        line.clear();
        reader.read_line(&mut line).map_err(|e| e.to_string())?;
        let t = line.trim_end();
        if t.is_empty() {
            break;
        }
        if let Some((k, v)) = t.split_once(':') {
            headers.push((k.trim().to_ascii_lowercase(), v.trim().to_owned()));
        }
    }
    Ok((status, headers))
}

fn header<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(k, _)| k == name)
        .map(|(_, v)| v.as_str())
}

/// Decodes a `Transfer-Encoding: chunked` body incrementally.
pub struct Chunked<R: BufRead> {
    inner: R,
    remaining: usize,
    done: bool,
}

impl<R: BufRead> Chunked<R> {
    fn new(inner: R) -> Self {
        Self {
            inner,
            remaining: 0,
            done: false,
        }
    }
}

impl<R: BufRead> Read for Chunked<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if self.done {
            return Ok(0);
        }
        if self.remaining == 0 {
            let mut line = String::new();
            // A chunk boundary may be preceded by the CRLF ending the last chunk.
            while line.trim().is_empty() {
                line.clear();
                if self.inner.read_line(&mut line)? == 0 {
                    self.done = true;
                    return Ok(0);
                }
            }
            let size = usize::from_str_radix(line.trim().split(';').next().unwrap_or("0"), 16)
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
            if size == 0 {
                self.done = true;
                return Ok(0);
            }
            self.remaining = size;
        }
        let want = buf.len().min(self.remaining);
        let n = self.inner.read(&mut buf[..want])?;
        if n == 0 {
            self.done = true;
        }
        self.remaining -= n;
        Ok(n)
    }
}

pub fn request(
    port: u16,
    method: &str,
    path: &str,
    headers: &[(&str, String)],
    body: Option<&[u8]>,
    timeout: Duration,
) -> Result<Response, String> {
    let mut stream = connect(port, timeout)?;
    write_request(&mut stream, port, method, path, headers, body, false)?;
    let mut reader = BufReader::new(stream);
    let (status, resp_headers) = read_head(&mut reader)?;
    let mut body = Vec::new();
    if header(&resp_headers, "transfer-encoding").is_some_and(|v| v.contains("chunked")) {
        Chunked::new(reader)
            .read_to_end(&mut body)
            .map_err(|e| e.to_string())?;
    } else if let Some(len) =
        header(&resp_headers, "content-length").and_then(|v| v.parse::<usize>().ok())
    {
        body.resize(len, 0);
        reader.read_exact(&mut body).map_err(|e| e.to_string())?;
    } else {
        reader.read_to_end(&mut body).map_err(|e| e.to_string())?;
    }
    Ok(Response { status, body })
}

/// One Server-Sent Event.
pub struct SseEvent {
    pub id: Option<String>,
    pub event: String,
    pub data: String,
}

/// An open SSE stream. `handle` can be shut down from another thread to stop reading.
pub struct SseStream {
    pub handle: TcpStream,
    lines: Box<dyn BufRead + Send>,
}

pub fn open_sse(port: u16, path: &str, headers: &[(&str, String)]) -> Result<SseStream, String> {
    // Idle streams send a ping comment every 15 s; allow a generous read timeout.
    let mut stream = connect(port, Duration::from_secs(90))?;
    let handle = stream.try_clone().map_err(|e| e.to_string())?;
    let mut all = headers.to_vec();
    all.push(("Accept", "text/event-stream".into()));
    write_request(&mut stream, port, "GET", path, &all, None, true)?;
    let mut reader = BufReader::new(stream);
    let (status, resp_headers) = read_head(&mut reader)?;
    if status != 200 {
        let mut body = String::new();
        let _ = reader.take(4096).read_to_string(&mut body);
        return Err(format!("marimo event stream refused ({status}): {body}"));
    }
    let lines: Box<dyn BufRead + Send> =
        if header(&resp_headers, "transfer-encoding").is_some_and(|v| v.contains("chunked")) {
            Box::new(BufReader::new(Chunked::new(reader)))
        } else {
            Box::new(reader)
        };
    Ok(SseStream { handle, lines })
}

impl SseStream {
    /// Next event, or None when the stream ends.
    pub fn next_event(&mut self) -> Option<SseEvent> {
        let mut id = None;
        let mut event = String::from("message");
        let mut data = String::new();
        let mut has_data = false;
        let mut line = String::new();
        loop {
            line.clear();
            match self.lines.read_line(&mut line) {
                Ok(0) | Err(_) => return None,
                Ok(_) => {}
            }
            let l = line.trim_end_matches(['\r', '\n']);
            if l.is_empty() {
                if has_data {
                    return Some(SseEvent { id, event, data });
                }
                continue;
            }
            if l.starts_with(':') {
                continue; // comment / keep-alive ping
            }
            let (field, value) = l.split_once(':').unwrap_or((l, ""));
            let value = value.strip_prefix(' ').unwrap_or(value);
            match field {
                "id" => id = Some(value.to_owned()),
                "event" => event = value.to_owned(),
                "data" => {
                    if has_data {
                        data.push('\n');
                    }
                    data.push_str(value);
                    has_data = true;
                }
                _ => {}
            }
        }
    }

    pub fn close(&self) {
        let _ = self.handle.shutdown(Shutdown::Both);
    }
}
