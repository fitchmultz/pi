//! Kept terminals: `pty` with `keep`, `ptyAttach`, `ptyList` and `ptyClose`. The program runs under a holder
//! (`pi-env hold`, holder.rs), a process of its own that outlives the daemon's connection, keeps the end of the output
//! and serves attachments, listed in the user's runtime folder (place.rs). The daemon's requests are attachments to it
//! (attachment.rs); cancelling one, or losing the connection, only detaches (docs/protocol.md).
//!
//! How daemon and holder reach each other differs per system (`unix.rs`: a Unix socket; `windows.rs`: a named pipe);
//! both offer the same names: `Stream`, `Listener`, `connect` and the holder's process setup.

mod attachment;
mod holder;
mod job_holder;
mod job_record;
pub mod jobs;
mod place;

#[cfg(unix)]
mod unix;
#[cfg(unix)]
use unix::*;

#[cfg(windows)]
mod windows;
#[cfg(windows)]
use windows::*;

pub use attachment::Attachment;
pub use holder::main as hold;
pub use job_holder::main as hold_job;

use crate::errors::Failure;
use crate::exec::Control;
use crate::frame::{self, ERROR, Frame, REQUEST};
use crate::output::Output;
use crate::pty::{PtyRequest, Terminals};
use serde_json::{Value, json};
use std::io::{self, BufReader};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::Duration;

/// Kept programs remain reachable for one day after exit.
const ENDED_LIFETIME: Duration = Duration::from_secs(24 * 60 * 60);

/// The version of the daemon's protocol with its holders, which may be of another release.
const PROTOCOL: u64 = 1;
/// How long `ptyList` waits for a holder's answer.
const INFO_LIMIT: Duration = Duration::from_secs(5);
/// How long `ptyClose` waits for a holder's answer; it waits up to 15 seconds for the program and attachments.
const CLOSE_LIMIT: Duration = Duration::from_secs(30);
/// How long `start_holder` waits for stdin delivery and the holder's startup reply line.
const STARTUP_LIMIT: Duration = Duration::from_secs(30);
/// Largest startup reply line accepted from a holder process.
const MAX_STARTUP_LINE: usize = 64 * 1024;

fn scope(json: &Value) -> Result<&str, Failure> {
    json.as_str()
        .ok_or_else(|| Failure::new("EINVAL", "missing field scope"))
}

fn unknown() -> Failure {
    Failure::new("ENOENT", "no kept terminal with this id")
}

/// `pty` with `keep`: start a holder with the program, then attach from offset 0.
pub fn start(
    id: u32,
    json: &Value,
    output: &Arc<Output>,
    control: &Control,
    terminals: &Terminals,
) -> Result<Value, Failure> {
    // Checked here too, so a bad request fails before a holder starts.
    PtyRequest::from_json(json)?;
    let scope = scope(&json["keep"]["scope"])?;
    let folder = place::scope_path(scope);
    let terminal = place::new_id();
    check_address(&folder, &terminal)?;
    start_holder("hold", &folder, &terminal, json)?;
    let stream = connect(&folder, &terminal).map_err(|error| {
        Failure::new(
            "spawn_error",
            format!("the kept terminal's holder does not answer: {error}"),
        )
    })?;
    attachment::follow(
        id,
        stream,
        json!({ "protocol": PROTOCOL, "scope": scope, "op": "attach", "from": 0, "inputAck": json["inputAck"] == true }),
        Some(terminal),
        output,
        control,
        terminals,
    )
}

struct StartupTimer {
    done: Arc<(Mutex<bool>, Condvar)>,
    handle: Option<thread::JoinHandle<()>>,
}

impl Drop for StartupTimer {
    fn drop(&mut self) {
        {
            let mut done = self.done.0.lock().unwrap();
            *done = true;
            self.done.1.notify_all();
        }
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

fn kill_and_reap(child: &mut crate::sys::Child) {
    #[cfg(unix)]
    crate::sys::kill_tree(child.id());
    #[cfg(windows)]
    let _ = child.kill();
    let _ = child.wait();
}

/// Start `pi-env hold` outside the daemon's groups (`sys::spawn_detached`), so neither the daemon's exit nor its
/// killing of what it started reaches it; it reads the request on stdin and answers one line once the program runs.
fn start_holder(mode: &str, folder: &Path, terminal: &str, json: &Value) -> Result<(), Failure> {
    let failed = |error: io::Error| Failure::new("spawn_error", error.to_string());
    let executable = std::env::current_exe().map_err(failed)?;
    let args = [
        mode.to_string(),
        folder.to_string_lossy().into_owned(),
        terminal.to_string(),
    ];
    let child = crate::sys::spawn_detached(&executable.to_string_lossy(), &args).map_err(failed)?;
    let request = serde_json::to_vec(json).unwrap_or_default();
    exchange_startup(child, &request, STARTUP_LIMIT)
}

fn exchange_startup(
    mut child: crate::sys::Child,
    request: &[u8],
    limit: Duration,
) -> Result<(), Failure> {
    let stop = Arc::new(AtomicBool::new(false));
    let done = Arc::new((Mutex::new(false), Condvar::new()));
    let timer_handle = {
        let stop = stop.clone();
        let done = done.clone();
        match thread::Builder::new().spawn(move || {
            let guard = done.0.lock().unwrap();
            let (guard, _) = done
                .1
                .wait_timeout_while(guard, limit, |finished| !*finished)
                .unwrap();
            if !*guard {
                stop.store(true, Ordering::SeqCst);
            }
        }) {
            Ok(handle) => handle,
            Err(error) => {
                kill_and_reap(&mut child);
                return Err(Failure::new("spawn_error", error.to_string()));
            }
        }
    };
    let timer = StartupTimer {
        done,
        handle: Some(timer_handle),
    };
    // Dropping stdin after the request ends the holder's read of it.
    let written = child.stdin.take().map(|stdin| {
        crate::sys::PipeWriter::new(stdin).is_ok_and(|mut stdin| stdin.write_all(request, &stop))
    });
    let mut line = Vec::new();
    let mut got_newline = false;
    let mut too_large = false;
    if !stop.load(Ordering::SeqCst)
        && let Some(stdout) = child.stdout.take()
    {
        crate::sys::read_pipe(stdout, &stop, |bytes| {
            if let Some(newline) = bytes.iter().position(|&byte| byte == b'\n') {
                if line.len() + newline > MAX_STARTUP_LINE {
                    too_large = true;
                } else {
                    line.extend_from_slice(&bytes[..newline]);
                    got_newline = true;
                }
                return false;
            }
            if line.len() + bytes.len() > MAX_STARTUP_LINE {
                too_large = true;
                return false;
            }
            line.extend_from_slice(bytes);
            true
        });
    }
    drop(timer);
    if too_large {
        kill_and_reap(&mut child);
        return Err(Failure::new(
            "spawn_error",
            "the holder startup reply was too large",
        ));
    }
    if stop.load(Ordering::SeqCst) && !got_newline {
        kill_and_reap(&mut child);
        return Err(Failure::new(
            "spawn_error",
            "the holder did not start in time",
        ));
    }
    let report: Value = serde_json::from_slice(&line).unwrap_or(Value::Null);
    if report["pid"].is_u64() || report["existing"] == true {
        // The holder is this process's child until it exits: reaped by a thread of its own, it leaves no zombie.
        let _ = thread::Builder::new().spawn(move || child.wait());
        return Ok(());
    }
    if let Some(error) = report["error"].as_object() {
        let _ = thread::Builder::new().spawn(move || child.wait());
        return Err(Failure::new(
            error
                .get("code")
                .and_then(Value::as_str)
                .unwrap_or("spawn_error"),
            error.get("message").and_then(Value::as_str).unwrap_or(""),
        ));
    }
    kill_and_reap(&mut child);
    Err(match written {
        Some(false) => Failure::new("spawn_error", "the holder took no request"),
        _ => Failure::new("spawn_error", "the holder did not start"),
    })
}

/// A connection to the holder of `terminal`; `ENOENT` when it does not exist, removing the files of a holder that
/// is gone.
fn open(scope: &str, terminal: &str) -> Result<(PathBuf, Stream), Failure> {
    let folder = place::scope_folder(scope, false)?.ok_or_else(unknown)?;
    if !place::valid_id(terminal) {
        return Err(unknown());
    }
    match connect(&folder, terminal) {
        Ok(stream) => Ok((folder, stream)),
        Err(error) => {
            if is_gone(&error) {
                place::remove(&folder, terminal);
            }
            Err(unknown())
        }
    }
}

/// `ptyAttach`: attach to a kept terminal from an offset.
pub fn attach(
    id: u32,
    json: &Value,
    output: &Arc<Output>,
    control: &Control,
    terminals: &Terminals,
) -> Result<Value, Failure> {
    let scope = scope(&json["scope"])?;
    let terminal = json["id"]
        .as_str()
        .ok_or_else(|| Failure::new("EINVAL", "missing field id"))?;
    let from = json["from"].as_u64().unwrap_or(0);
    let (_, stream) = open(scope, terminal)?;
    attachment::follow(
        id,
        stream,
        json!({ "protocol": PROTOCOL, "scope": scope, "op": "attach", "from": from, "inputAck": json["inputAck"] == true }),
        None,
        output,
        control,
        terminals,
    )
}

/// Send one request to a holder and read its answer.
fn ask(mut stream: Stream, request: Value, limit: Duration) -> Result<Value, Failure> {
    let broken = |error: io::Error| Failure::new("ECONNRESET", error.to_string());
    stream.set_read_timeout(Some(limit)).map_err(broken)?;
    frame::write_frame(&mut stream, &Frame::new(REQUEST, 1, request)).map_err(broken)?;
    match frame::read_frame(&mut BufReader::new(stream)).map_err(broken)? {
        Some(reply) if reply.kind == ERROR => Err(Failure::new(
            reply.json["code"].as_str().unwrap_or("unknown"),
            reply.json["message"].as_str().unwrap_or(""),
        )),
        Some(reply) => Ok(reply.json),
        None => Err(Failure::new(
            "ECONNRESET",
            "the kept terminal's holder ended",
        )),
    }
}

/// `ptyList`: the kept terminals of a scope, oldest first; the files of holders that are gone are removed.
pub fn list(json: &Value) -> Result<Value, Failure> {
    let scope = scope(&json["scope"])?;
    let Some(folder) = place::scope_folder(scope, false)? else {
        return Ok(json!({ "terminals": [] }));
    };
    let mut terminals: Vec<Value> = place::ids(&folder)
        .into_iter()
        .filter_map(|terminal| match connect(&folder, &terminal) {
            Ok(stream) => {
                let request = json!({ "protocol": PROTOCOL, "scope": scope, "op": "info" });
                ask(stream, request, INFO_LIMIT).ok()
            }
            Err(error) => {
                if is_gone(&error) {
                    place::remove(&folder, &terminal);
                }
                None
            }
        })
        .collect();
    terminals.sort_by_key(|terminal| terminal["startedAt"].as_u64());
    Ok(json!({ "terminals": terminals }))
}

/// `ptyClose`: kill a kept terminal's program and everything in its group, and end its holder.
pub fn close(json: &Value) -> Result<Value, Failure> {
    let scope = scope(&json["scope"])?;
    let terminal = json["id"]
        .as_str()
        .ok_or_else(|| Failure::new("EINVAL", "missing field id"))?;
    let (_, stream) = open(scope, terminal)?;
    let request = json!({ "protocol": PROTOCOL, "scope": scope, "op": "close" });
    ask(stream, request, CLOSE_LIMIT)?;
    Ok(json!({}))
}

#[cfg(all(test, unix))]
pub(crate) fn test_bind_silent_holder() -> (String, PathBuf, Listener) {
    let scope = place::new_id();
    let folder = place::scope_folder(&scope, true).unwrap().unwrap();
    let id = place::new_id();
    let listener = Listener::bind(&folder, &id, &scope).unwrap();
    (scope, folder, listener)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::time::Instant;

    fn spawn_sh(script: &str) -> crate::sys::Child {
        crate::sys::spawn_detached("sh", &["-c".to_string(), script.to_string()]).unwrap()
    }

    fn assert_reaped(pid: u32) {
        let mut status = 0;
        // SAFETY: nonblocking waitpid on a child pid we spawned; -1 with ECHILD proves no zombie remains.
        let waited = unsafe { libc::waitpid(pid as libc::pid_t, &mut status, libc::WNOHANG) };
        assert_eq!(waited, -1, "child {pid} was left unreaped");
        assert_eq!(
            io::Error::last_os_error().raw_os_error(),
            Some(libc::ECHILD)
        );
    }

    #[test]
    fn exchange_startup_bounds_reply_enforces_deadline_and_reaps_child() {
        // 1. Oversized startup reply (> MAX_STARTUP_LINE) is rejected and the child is killed/reaped.
        let child = spawn_sh("head -c 131072 /dev/zero | tr '\\0' a; sleep 30");
        let pid = child.id();
        let err = exchange_startup(child, b"{}", Duration::from_secs(5)).unwrap_err();
        assert_eq!(err.code, "spawn_error");
        assert!(err.message.contains("too large"), "{}", err.message);
        assert_reaped(pid);

        // 2. Hanging reply read is bounded by startup deadline and kills/reaps the child.
        let child = spawn_sh("cat >/dev/null; sleep 30");
        let pid = child.id();
        let started = Instant::now();
        let err = exchange_startup(child, b"{}", Duration::from_millis(200)).unwrap_err();
        assert_eq!(err.code, "spawn_error");
        assert!(err.message.contains("in time"), "{}", err.message);
        assert!(started.elapsed() < Duration::from_secs(5));
        assert_reaped(pid);

        // 3. Hanging stdin write (> pipe buffer) is bounded by startup deadline and kills/reaps the child.
        let child = spawn_sh("sleep 30");
        let pid = child.id();
        let huge_request = vec![b'x'; 512 * 1024];
        let started = Instant::now();
        let err = exchange_startup(child, &huge_request, Duration::from_millis(200)).unwrap_err();
        assert_eq!(err.code, "spawn_error");
        assert!(started.elapsed() < Duration::from_secs(5));
        assert_reaped(pid);

        // 4. Valid startup reply succeeds promptly even when extra bytes follow the newline.
        let child = spawn_sh(r#"cat >/dev/null; printf '{"pid":42}\nignored'"#);
        let started = Instant::now();
        exchange_startup(child, b"{}", Duration::from_secs(5)).unwrap();
        assert!(started.elapsed() < Duration::from_secs(5));
    }
}
