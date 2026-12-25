//! Child process helpers: consistent environment and process-group lifecycle.

use std::ffi::OsStr;
use std::process::{Child, Command};
use std::time::{Duration, Instant};

use crate::env;

/// Build a command that uses the login-shell PATH, runs in its own process
/// group (so the whole tree can be stopped), and does not inherit variables
/// from a parent Claude Code session.
pub fn command(program: impl AsRef<OsStr>) -> Command {
    let mut cmd = Command::new(program);
    cmd.env("PATH", env::search_path());
    for var in env::SCRUBBED_VARS {
        cmd.env_remove(var);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    cmd
}

/// Ask a process group to stop (SIGTERM), wait up to `grace`, then SIGKILL
/// anything left in the group and reap the leader.
pub fn terminate(child: &mut Child, grace: Duration) {
    let pid = child.id();
    signal_group(pid, Signal::Term);
    let deadline = Instant::now() + grace;
    while Instant::now() < deadline {
        if matches!(child.try_wait(), Ok(Some(_))) {
            break;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    // Kill stragglers (e.g. kernels or tool subprocesses) that ignored SIGTERM.
    signal_group(pid, Signal::Kill);
    let _ = child.kill();
    let _ = child.wait();
}

/// Give a process `grace` to exit on its own (e.g. after its stdin was closed),
/// then stop whatever is left of its process group.
pub fn terminate_after(child: &mut Child, grace: Duration) {
    let deadline = Instant::now() + grace;
    while Instant::now() < deadline {
        if matches!(child.try_wait(), Ok(Some(_))) {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    terminate(child, Duration::from_secs(1));
}

/// Send SIGTERM to several process groups at once, then wait for all of them.
pub fn terminate_all(children: Vec<&mut Child>, grace: Duration) {
    for child in &children {
        signal_group(child.id(), Signal::Term);
    }
    let deadline = Instant::now() + grace;
    let mut children = children;
    while Instant::now() < deadline && !children.is_empty() {
        children.retain_mut(|c| !matches!(c.try_wait(), Ok(Some(_))));
        if !children.is_empty() {
            std::thread::sleep(Duration::from_millis(25));
        }
    }
    for child in children {
        signal_group(child.id(), Signal::Kill);
        let _ = child.kill();
        let _ = child.wait();
    }
}

/// Whether a process with this pid exists.
pub fn is_alive(pid: u32) -> bool {
    #[cfg(unix)]
    {
        // SAFETY: signal 0 only checks for existence/permission.
        let r = unsafe { libc::kill(pid as libc::pid_t, 0) };
        r == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
        false
    }
}

/// Full command line of a process (used to confirm identity before signalling).
pub fn command_line(pid: u32) -> Option<String> {
    let out = Command::new("ps")
        .args(["-p", &pid.to_string(), "-o", "command="])
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&out.stdout).trim().to_owned();
    (!text.is_empty()).then_some(text)
}

/// Stop a process group we no longer hold a `Child` handle for.
pub fn terminate_pid(pid: u32, grace: Duration) {
    signal_group(pid, Signal::Term);
    let deadline = Instant::now() + grace;
    while Instant::now() < deadline && is_alive(pid) {
        std::thread::sleep(Duration::from_millis(50));
    }
    signal_group(pid, Signal::Kill);
}

enum Signal {
    Term,
    Kill,
}

#[cfg(unix)]
fn signal_group(pid: u32, signal: Signal) {
    let sig = match signal {
        Signal::Term => libc::SIGTERM,
        Signal::Kill => libc::SIGKILL,
    };
    // SAFETY: killpg only sends a signal; the group id is the pid of a child we
    // spawned with process_group(0), so it is the leader of its own group.
    unsafe {
        libc::killpg(pid as libc::pid_t, sig);
    }
}

#[cfg(not(unix))]
fn signal_group(_pid: u32, _signal: Signal) {}
