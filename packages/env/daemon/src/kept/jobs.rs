//! Daemon side of detached jobs. A caller's (scope, id) always reaches the same holder, including across daemons.

use super::{
    CLOSE_LIMIT, INFO_LIMIT, PROTOCOL, Stream, check_address, connect, is_gone, place, start_holder,
};
use crate::errors::Failure;
use crate::exec::{self, Control, ExecRequest};
use crate::frame::{self, ERROR, EVENT, Frame, REQUEST, RESULT};
use crate::output::{Gate, Output};
use crate::{field, sys};
use serde_json::{Value, json};
use std::fs::{self, File, OpenOptions, TryLockError};
use std::io::{self, BufReader};
use std::ops::{Deref, DerefMut};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, mpsc};
use std::thread;
use std::time::{Duration, Instant};

pub(super) fn unknown() -> Failure {
    Failure::new("ENOENT", "no kept job with this id")
}

pub(super) fn key(json: &Value) -> Result<(&str, &str), Failure> {
    let id = field(json, "id")?;
    if !place::valid_job_id(id) {
        return Err(Failure::new("EINVAL", "invalid kept job id"));
    }
    Ok((field(json, "scope")?, id))
}

pub(super) fn validate(json: &Value) -> Result<ExecRequest, Failure> {
    let request = ExecRequest::from_json(json, Vec::new())?;
    let argv = exec::argv(json)?;
    if request.command.is_some() == argv.is_some()
        || (!json["command"].is_null() && request.command.is_none())
    {
        return Err(Failure::new(
            "EINVAL",
            "jobStart needs exactly one of command or argv",
        ));
    }
    if !Path::new(field(json, "logPath")?).is_absolute() || !Path::new(&request.cwd).is_absolute() {
        return Err(Failure::new(
            "EINVAL",
            "jobStart needs absolute cwd and logPath",
        ));
    }
    if json.get("env").is_some_and(|env| !env.is_object())
        || request.env.values().any(|v| !v.is_string())
        || json.get("inheritEnv").is_some_and(|v| !v.is_boolean())
        || json.get("shellPath").is_some_and(|v| !v.is_string())
        || json.get("timeoutMs").is_some_and(|v| !v.is_u64())
    {
        return Err(Failure::new(
            "EINVAL",
            "invalid job environment, shell or timeout",
        ));
    }
    Ok(request)
}

pub(super) fn metadata(folder: &Path, file: &str) -> Result<Option<Value>, Failure> {
    let path = place::metadata(folder, file);
    match fs::read(&path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|e| Failure::new("EIO", e.to_string())),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(Failure::io(&e, "read", &path.to_string_lossy())),
    }
}

pub(super) struct ClaimHandle(File);

impl Deref for ClaimHandle {
    type Target = File;

    fn deref(&self) -> &File {
        &self.0
    }
}

impl DerefMut for ClaimHandle {
    fn deref_mut(&mut self) -> &mut File {
        &mut self.0
    }
}

impl Drop for ClaimHandle {
    fn drop(&mut self) {
        // A child between fork and exec shares the open file description. Closing our
        // descriptor alone would leave the claim locked until the child closes its copy.
        let _ = self.0.unlock();
    }
}

pub(super) enum Claim {
    Acquired(ClaimHandle),
    /// Another holder owns the claim path or left a record naming another process.
    Foreign,
    /// A concurrent removal or replacement raced this attempt; nothing proves ownership changed.
    Retry,
}

/// The OS releases the exclusive lock even on SIGKILL. Serializing stale-file cleanup on the same lock as start
/// prevents two daemons that found a dead holder from replacing each other's new one.
pub(super) fn claim(folder: &Path, file: &str) -> Result<Option<ClaimHandle>, Failure> {
    Ok(match claim_with(folder, file, false)? {
        Claim::Acquired(file) => Some(file),
        Claim::Foreign | Claim::Retry => None,
    })
}

/// Reclaim a removed claim file for the holder that still owns the job. Only a record naming this process is its own;
/// a foreign record stays for normal recovery, even while its holder is dead.
pub(super) fn reclaim(folder: &Path, file: &str) -> Result<Claim, Failure> {
    claim_with(folder, file, true)
}

fn claim_with(folder: &Path, file: &str, reclaiming: bool) -> Result<Claim, Failure> {
    let path = place::claim(folder, file);
    let failed = |e: io::Error| Failure::io(&e, "open", &path.to_string_lossy());
    let mut options = OpenOptions::new();
    options.read(true).write(true);
    let handle = match options.create_new(true).open(&path) {
        Ok(handle) => handle,
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
            match options.create_new(false).open(&path) {
                Ok(handle) => handle,
                Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Claim::Retry),
                Err(e) => return Err(failed(e)),
            }
        }
        Err(e) => return Err(failed(e)),
    };
    let handle = match handle.try_lock() {
        Ok(()) => ClaimHandle(handle),
        Err(TryLockError::WouldBlock) if reclaiming => {
            let foreign = metadata(folder, file)?
                .and_then(|old| old["holder"].as_u64().and_then(|n| u32::try_from(n).ok()))
                .is_some_and(|holder| holder != std::process::id());
            return Ok(if foreign {
                Claim::Foreign
            } else {
                Claim::Retry
            });
        }
        Err(TryLockError::WouldBlock) => return Ok(Claim::Foreign),
        Err(TryLockError::Error(e)) => return Err(failed(e)),
    };
    // A concurrent remove may have unlinked our handle before the lock was acquired.
    if !fs::metadata(&path).is_ok_and(|named| {
        handle
            .metadata()
            .is_ok_and(|held| sys::identity(&named) == sys::identity(&held))
    }) {
        return Ok(Claim::Retry);
    }
    if let Some(old) = metadata(folder, file)? {
        let holder = old["holder"].as_u64().and_then(|n| u32::try_from(n).ok());
        if reclaiming {
            // A dead replacement's record is still recoverable by a fresh holder, not this previous owner.
            return Ok(if holder == Some(std::process::id()) {
                Claim::Acquired(handle)
            } else {
                Claim::Foreign
            });
        }
        // A cleaner can unlink both the claim and the socket while the holder still owns the job.
        // A matching birth stamp still identifies the holder during socket repair.
        if let Some(pid) = holder
            && sys::process_alive(pid)
        {
            #[cfg(unix)]
            if let Some(same) = old["holderStamp"]
                .as_u64()
                .and_then(|stamp| sys::same_running_process(pid, stamp))
            {
                return Ok(if same {
                    Claim::Foreign
                } else {
                    Claim::Acquired(handle)
                });
            }
            // Without a readable identity, a live PID alone could belong to an unrelated process.
            if connect(folder, file).is_ok() {
                return Ok(Claim::Foreign);
            }
        }
    }
    Ok(Claim::Acquired(handle))
}

fn broken(error: io::Error) -> Failure {
    Failure::new("ECONNRESET", error.to_string())
}

/// A holder can die between connect and the reply. Recover the record under its claim and retry the
/// exchange, but never replay an established attachment or a failure returned by a live holder.
fn reach<T>(
    scope: &str,
    id: &str,
    mut exchange: impl FnMut(Stream) -> io::Result<T>,
) -> Result<T, Failure> {
    let folder = place::scope_folder(scope, false)?.ok_or_else(unknown)?;
    let file = place::job_file_id(scope, id);
    let mut recovering = false;
    let until = Instant::now() + Duration::from_secs(10);
    loop {
        match connect(&folder, &file).and_then(&mut exchange) {
            Ok(reply) => return Ok(reply),
            Err(e)
                if !is_gone(&e)
                    && !matches!(
                        e.kind(),
                        io::ErrorKind::ConnectionReset
                            | io::ErrorKind::BrokenPipe
                            | io::ErrorKind::UnexpectedEof
                    ) =>
            {
                return Err(broken(e));
            }
            Err(_) if !recovering => {
                if !place::metadata(&folder, &file)
                    .try_exists()
                    .map_err(broken)?
                {
                    return Err(unknown());
                }
                start_holder(
                    "hold-job",
                    &folder,
                    &file,
                    &json!({"op":"recover","scope":scope,"id":id}),
                )?;
                recovering = true;
            }
            Err(_) if Instant::now() >= until => {
                return Err(Failure::new("ETIMEDOUT", "the job holder did not recover"));
            }
            Err(_) => thread::sleep(Duration::from_millis(10)),
        }
    }
}

fn read(reader: &mut BufReader<Stream>) -> io::Result<Frame> {
    frame::read_frame(reader)?.ok_or_else(|| io::Error::from(io::ErrorKind::UnexpectedEof))
}

fn checked(frame: Frame) -> Result<Frame, Failure> {
    match frame.kind {
        ERROR => Err(Failure::new(
            frame.json["code"].as_str().unwrap_or("unknown"),
            frame.json["message"].as_str().unwrap_or(""),
        )),
        _ => Ok(frame),
    }
}

fn ask(scope: &str, id: &str, op: &str, mut args: Value) -> Result<Frame, Failure> {
    args["protocol"] = json!(PROTOCOL);
    args["scope"] = json!(scope);
    args["id"] = json!(id);
    args["op"] = json!(op);
    let request = Frame::new(REQUEST, 1, args);
    let reply = reach(scope, id, |mut stream| {
        stream.set_read_timeout(Some(if op == "cancel" || op == "remove" {
            CLOSE_LIMIT
        } else {
            INFO_LIMIT
        }))?;
        frame::write_frame(&mut stream, &request)?;
        read(&mut BufReader::new(stream))
    })?;
    checked(reply)
}

pub fn start(json: &Value) -> Result<Value, Failure> {
    let (scope, id) = key(json)?;
    validate(json)?;
    let folder = place::scope_path(scope);
    let file = place::job_file_id(scope, id);
    check_address(&folder, &file)?;
    let until = Instant::now() + Duration::from_secs(10);
    let mut launched = false;
    loop {
        match ask(scope, id, "info", json!({})) {
            Ok(reply) => {
                if reply.json["job"]["state"] != "starting" {
                    return Ok(reply.json);
                }
            }
            Err(error) if error.code != "ENOENT" => return Err(error),
            Err(_)
                if !launched || !place::claim(&folder, &file).try_exists().map_err(broken)? =>
            {
                start_holder("hold-job", &folder, &file, json)?;
                launched = true;
                if Instant::now() < until {
                    continue;
                }
            }
            Err(_) => (),
        }
        if Instant::now() >= until {
            return Err(Failure::new("spawn_error", "the job holder did not start"));
        }
        thread::sleep(Duration::from_millis(10));
    }
}

fn command(json: &Value, op: &str, args: Value) -> Result<Frame, Failure> {
    let (scope, id) = key(json)?;
    ask(scope, id, op, args)
}

pub fn info(json: &Value) -> Result<Value, Failure> {
    Ok(command(json, "info", json!({}))?.json)
}

pub fn cancel(json: &Value) -> Result<Value, Failure> {
    Ok(command(json, "cancel", json!({}))?.json)
}

pub fn remove(json: &Value) -> Result<Value, Failure> {
    Ok(command(json, "remove", json!({}))?.json)
}

pub fn log(json: &Value) -> Result<(Value, Vec<u8>), Failure> {
    let reply = command(
        json,
        "log",
        json!({"offset": json["offset"], "length": json["length"]}),
    )?;
    Ok((reply.json, reply.payload))
}

pub fn list(json: &Value) -> Result<Value, Failure> {
    let scope = field(json, "scope")?;
    let mut jobs = Vec::new();
    if let Some(folder) = place::scope_folder(scope, false)? {
        for file in place::job_ids(&folder)? {
            if let Some(meta) = metadata(&folder, &file)? {
                if meta["scope"] == scope
                    && let Some(id) = meta["id"].as_str()
                    && place::job_file_id(scope, id) == file
                {
                    match ask(scope, id, "info", json!({})) {
                        Ok(reply) => jobs.push(reply.json["job"].clone()),
                        Err(error) if error.code == "ENOENT" => continue,
                        Err(error) => return Err(error),
                    }
                }
            } else if let Some(_claim) = claim(&folder, &file)?
                && metadata(&folder, &file)?.is_none()
            {
                place::remove(&folder, &file);
            }
        }
    }
    jobs.sort_by_key(|job| job["startedAt"].as_u64());
    Ok(json!({"jobs":jobs}))
}

/// Stream without buffering in the daemon when the client falls behind. Cancellation only closes this stream.
pub fn attach(
    request_id: u32,
    json: &Value,
    output: &Arc<Output>,
    control: &Control,
) -> Result<Value, Failure> {
    let (scope, id) = key(json)?;
    let mut stream = reach(scope, id, Ok)?;
    let (sender, receiver) = mpsc::channel();
    control.attach(sender);
    if control.aborted.load(Ordering::SeqCst) || control.killed.load(Ordering::SeqCst) {
        return Err(Failure::new("aborted", "aborted"));
    }
    let request = json!({"protocol":PROTOCOL, "scope":scope, "id":id, "op":"attach", "from":json["from"], "output":json["output"]});
    frame::write_frame(&mut stream, &Frame::new(REQUEST, 1, request)).map_err(broken)?;
    let stop = Arc::new(AtomicBool::new(false));
    let shutdown = stream.try_clone().map_err(broken)?;
    let cancelled = stop.clone();
    thread::Builder::new()
        .spawn(move || {
            if receiver.recv().is_ok() {
                cancelled.store(true, Ordering::SeqCst);
                shutdown.shutdown();
            }
        })
        .map_err(broken)?;
    let mut reader = BufReader::new(stream);
    let gate = Gate::new(output);
    loop {
        let next = read(&mut reader);
        if stop.load(Ordering::SeqCst) {
            return Err(Failure::new("aborted", "aborted"));
        }
        let mut frame = checked(next.map_err(broken)?)?;
        frame.id = request_id;
        match frame.kind {
            RESULT => return Ok(frame.json),
            EVENT => {
                gate.pass(&stop, || {
                    output.bulk(frame, None);
                    true
                });
            }
            _ => return Err(Failure::new("EPROTO", "unexpected job holder frame")),
        }
    }
}
