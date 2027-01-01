//! Daemon side of detached jobs: live holder IPC and durable records under the same job claim.

use super::{
    CLOSE_LIMIT, INFO_LIMIT, PROTOCOL, Stream, check_address, connect, is_gone, job_record, place,
    remove_address, start_holder,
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
use std::sync::{Arc, Mutex, mpsc};
use std::thread;
use std::time::{Duration, Instant, SystemTime};

use job_record::{CHUNK, LogMode, offset};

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

enum Access<'a> {
    Read,
    Remove,
    Attach(&'a Control),
}

fn current_terminal(record: &Value) -> bool {
    // Older live holders lack a log stamp and still serve their own descriptor and open log.
    !record["logStamp"].is_null()
        && !job_record::active(record)
        && !job_record::expired(record, job_record::now())
}

/// Treat a broken exchange before the first reply as a handoff or crash. Never retry after the
/// holder has sent a reply, including an error or the first event of an established attachment.
fn reach<T>(
    scope: &str,
    id: &str,
    access: Access<'_>,
    mut exchange: impl FnMut(Stream) -> io::Result<T>,
    stored: impl FnOnce(Value) -> Result<T, Failure>,
) -> Result<T, Failure> {
    let folder = place::scope_folder(scope, false)?.ok_or_else(unknown)?;
    let file = place::job_file_id(scope, id);
    let until = Instant::now() + Duration::from_secs(10);
    loop {
        if let Access::Attach(control) = access {
            check_cancelled(control)?;
            // Replay new terminal attachments in the daemon, not on a holder still draining an old attachment.
            if let Some(record) = metadata(&folder, &file)?
                && current_terminal(&record)
            {
                job_record::check(&record, scope, id, &file)?;
                return stored(record);
            }
        }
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
            Err(_) => (),
        }
        let record = metadata(&folder, &file)?.ok_or_else(unknown)?;
        job_record::check(&record, scope, id, &file)?;
        // Read a committed terminal snapshot even while the holder drains old connections.
        // Opening a stale or concurrently reused log path is checked against the saved log stamp.
        if !matches!(access, Access::Remove)
            && !job_record::active(&record)
            && !job_record::expired(&record, job_record::now())
        {
            return stored(record);
        }
        if let Some(guard) = claim(&folder, &file)? {
            let Some(mut record) = metadata(&folder, &file)? else {
                place::remove(&folder, &file);
                return Err(unknown());
            };
            job_record::check(&record, scope, id, &file)?;
            if job_record::expired(&record, job_record::now()) {
                remove_record(&folder, &file)?;
                return Err(unknown());
            }
            if job_record::active(&record) {
                job_record::interrupt(&mut record);
                job_record::write(&folder, &file, &record, || ())
                    .map_err(|e| Failure::new("spawn_error", e.to_string()))?;
                remove_address(&folder, &file);
            }
            if matches!(access, Access::Remove) {
                remove_record(&folder, &file)?;
            }
            drop(guard);
            return stored(record);
        }
        if Instant::now() >= until {
            return Err(Failure::new("ETIMEDOUT", "the job holder did not answer"));
        }
        thread::sleep(Duration::from_millis(10));
    }
}

fn remove_record(folder: &Path, file: &str) -> Result<(), Failure> {
    let path = place::metadata(folder, file);
    let failure = |error| Failure::io(&error, "remove", &path.to_string_lossy());
    fs::remove_file(&path).map_err(failure)?;
    // Unlinking the claim makes the ID available to start again; commit the removal first.
    #[cfg(unix)]
    File::open(folder)
        .and_then(|dir| dir.sync_all())
        .map_err(failure)?;
    place::remove(folder, file);
    Ok(())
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

fn check_cancelled(control: &Control) -> Result<(), Failure> {
    if control.aborted.load(Ordering::SeqCst) || control.killed.load(Ordering::SeqCst) {
        Err(Failure::new("aborted", "aborted"))
    } else {
        Ok(())
    }
}

fn ask(scope: &str, id: &str, op: &str, mut args: Value) -> Result<Frame, Failure> {
    args["protocol"] = json!(PROTOCOL);
    args["scope"] = json!(scope);
    args["id"] = json!(id);
    args["op"] = json!(op);
    let access = if op == "remove" {
        Access::Remove
    } else {
        Access::Read
    };
    let request = Frame::new(REQUEST, 1, args);
    let reply = reach(
        scope,
        id,
        access,
        |mut stream| {
            stream.set_read_timeout(Some(if op == "cancel" || op == "remove" {
                CLOSE_LIMIT
            } else {
                INFO_LIMIT
            }))?;
            frame::write_frame(&mut stream, &request)?;
            read(&mut BufReader::new(stream))
        },
        |record| match op {
            "info" | "cancel" => Ok(Frame::new(
                RESULT,
                1,
                json!({"job":job_record::descriptor(record)}),
            )),
            "remove" => Ok(Frame::new(RESULT, 1, json!({}))),
            "log" => {
                let from = offset(&request.json, "offset", 0)?;
                let length = offset(&request.json, "length", CHUNK)?;
                let end = job_record::end(&record)?;
                let count = job_record::count(from, end, length)?;
                let bytes = if count == 0 {
                    Vec::new()
                } else {
                    RecordedLog::open(&record)?.read(from, count)?
                };
                Ok(Frame::with_payload(
                    RESULT,
                    1,
                    json!({"offset":from,"end":end,"eof":from+bytes.len() as u64==end}),
                    bytes,
                ))
            }
            _ => Err(Failure::new("EINVAL", "unknown job operation")),
        },
    )?;
    checked(reply)
}

struct RecordedLog<'a> {
    file: File,
    path: &'a str,
    stamp: &'a Value,
}

impl<'a> RecordedLog<'a> {
    fn open(record: &'a Value) -> Result<Self, Failure> {
        let path = field(record, "logPath")?;
        let file =
            job_record::open(path, LogMode::Finished).map_err(|e| Failure::io(&e, "open", path))?;
        Ok(Self {
            file,
            path,
            stamp: &record["logStamp"],
        })
    }

    fn read(&self, offset: u64, count: usize) -> Result<Vec<u8>, Failure> {
        let bytes = job_record::read(&self.file, self.path, offset, count)?;
        // Check the descriptor, not the path: rotation after opening must not interrupt this replay.
        // A fresh job that truncates the same inode also invalidates the original stamp.
        if !self.stamp.is_null() {
            let meta = self
                .file
                .metadata()
                .map_err(|e| Failure::io(&e, "fstat", self.path))?;
            if job_record::stamp(&self.file, &meta) != *self.stamp {
                return Err(Failure::new("EIO", "job log has changed"));
            }
        }
        Ok(bytes)
    }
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
                if !launched {
                    sweep_expired();
                }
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

/// Collect expired records in scopes that are never opened again, even across short-lived daemons.
/// Job creation drives the sweep, so it adds no periodic work on an idle machine.
fn sweep_expired() {
    const INTERVAL: Duration = Duration::from_secs(60 * 60);
    let root = place::runtime_folder();
    if !place::private_folder(&root, false).unwrap_or(false) {
        return;
    }
    let Ok(sweep) = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(root.join(".job-sweep"))
    else {
        return;
    };
    if sweep.try_lock().is_err()
        || sweep.metadata().is_ok_and(|meta| {
            meta.len() != 0
                && meta
                    .modified()
                    .is_ok_and(|time| time.elapsed().is_ok_and(|age| age < INTERVAL))
        })
    {
        return;
    }
    let Ok(folders) = fs::read_dir(&root) else {
        return;
    };
    let current = job_record::now();
    for folder in folders.flatten().map(|entry| entry.path()) {
        if !place::private_folder(&folder, false).unwrap_or(false) {
            continue;
        }
        let Ok(files) = place::job_ids(&folder) else {
            continue;
        };
        for file in files {
            if metadata(&folder, &file)
                .is_ok_and(|meta| meta.is_some_and(|record| job_record::expired(&record, current)))
                && let Ok(Some(_claim)) = claim(&folder, &file)
                && let Ok(Some(record)) = metadata(&folder, &file)
                && job_record::expired(&record, current)
                && let (Some(scope), Some(id)) = (record["scope"].as_str(), record["id"].as_str())
                && place::scope_path(scope) == folder
                && place::job_file_id(scope, id) == file
            {
                let _ = remove_record(&folder, &file);
            }
        }
    }
    let _ = sweep.set_len(1);
    let _ = sweep.set_modified(SystemTime::now());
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
                    let job = if current_terminal(&meta) {
                        job_record::check(&meta, scope, id, &file)
                            .map(|()| job_record::descriptor(meta))
                    } else {
                        ask(scope, id, "info", json!({})).map(|reply| reply.json["job"].clone())
                    };
                    match job {
                        Ok(job) => jobs.push(job),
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
    enum Attachment {
        Live(Frame, BufReader<Stream>),
        Recorded(Value),
    }
    let (sender, receiver) = mpsc::channel();
    control.attach(sender);
    check_cancelled(control)?;
    let stop = Arc::new(AtomicBool::new(false));
    let socket = Arc::new(Mutex::new(None::<Stream>));
    let cancelled = stop.clone();
    let shutdown = socket.clone();
    thread::Builder::new()
        .spawn(move || {
            if receiver.recv().is_ok() {
                cancelled.store(true, Ordering::SeqCst);
                if let Some(stream) = shutdown.lock().unwrap().as_ref() {
                    stream.shutdown();
                }
            }
        })
        .map_err(broken)?;
    let request = json!({"protocol":PROTOCOL, "scope":scope, "id":id, "op":"attach", "from":json["from"], "output":json["output"]});
    let request = Frame::new(REQUEST, 1, request);
    let attachment = reach(
        scope,
        id,
        Access::Attach(control),
        |mut stream| {
            {
                let mut socket = socket.lock().unwrap();
                if stop.load(Ordering::SeqCst) {
                    return Err(io::ErrorKind::Interrupted.into());
                }
                *socket = Some(stream.try_clone()?);
            }
            frame::write_frame(&mut stream, &request)?;
            let mut reader = BufReader::new(stream);
            let reply = read(&mut reader)?;
            Ok(Attachment::Live(reply, reader))
        },
        |record| Ok(Attachment::Recorded(record)),
    );
    check_cancelled(control)?;
    let gate = Gate::new(output);
    let deliver = |mut frame: Frame| {
        frame.id = request_id;
        gate.pass(&stop, || {
            output.bulk(frame, None);
            true
        });
    };
    match attachment? {
        Attachment::Live(first, mut reader) => {
            let mut next = Ok(first);
            loop {
                check_cancelled(control)?;
                let frame = checked(next.map_err(broken)?)?;
                match frame.kind {
                    RESULT => return Ok(frame.json),
                    EVENT => deliver(frame),
                    _ => return Err(Failure::new("EPROTO", "unexpected job holder frame")),
                }
                next = read(&mut reader);
            }
        }
        Attachment::Recorded(record) => {
            let mut from = offset(json, "from", 0)?;
            let end = job_record::end(&record)?;
            let count = job_record::count(from, end, CHUNK)?;
            let log = if json["output"] != false && count != 0 {
                Some(RecordedLog::open(&record))
            } else {
                None
            };
            let job = job_record::descriptor(record.clone());
            deliver(Frame::new(
                EVENT,
                1,
                json!({"kind":"attached","job":job,"from":from,"end":end}),
            ));
            if let Some(log) = log {
                let log = log?;
                while from < end {
                    check_cancelled(control)?;
                    let count = job_record::count(from, end, CHUNK)?;
                    let bytes = log.read(from, count)?;
                    deliver(Frame::with_payload(
                        EVENT,
                        1,
                        json!({"kind":"output","offset":from}),
                        bytes,
                    ));
                    from += count as u64;
                }
            }
            check_cancelled(control)?;
            Ok(json!({"job":job}))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn attachment_cancels_before_the_holders_first_reply() {
        let scope = place::new_id();
        let folder = place::scope_folder(&scope, true).unwrap().unwrap();
        let id = "silent";
        let file = place::job_file_id(&scope, id);
        let mut listener = super::super::Listener::bind(&folder, &file, &scope).unwrap();
        let query = json!({"scope":scope,"id":id});
        let control = Arc::new(Control::default());
        let (done, result) = mpsc::channel();
        let worker = {
            let control = control.clone();
            thread::spawn(move || {
                let result = attach(1, &query, &Arc::new(Output::default()), &control);
                done.send(result).unwrap();
            })
        };
        let mut holder = listener.accept(Some(INFO_LIMIT)).unwrap().unwrap();
        holder.set_read_timeout(Some(INFO_LIMIT)).unwrap();
        assert_eq!(
            frame::read_frame(&mut holder).unwrap().unwrap().json["op"],
            "attach"
        );
        control.cancel(false);
        let cancelled = result.recv_timeout(INFO_LIMIT);
        drop(holder);
        worker.join().unwrap();
        place::remove(&folder, &file);
        assert_eq!(cancelled.unwrap().unwrap_err().code, "aborted");
    }

    #[test]
    fn interruption_does_not_adopt_a_replacement_log() {
        let scope = place::new_id();
        let folder = place::scope_folder(&scope, true).unwrap().unwrap();
        let id = "interrupted";
        let file = place::job_file_id(&scope, id);
        let path = folder.join("job.log");
        fs::write(&path, b"original").unwrap();
        let original = File::open(&path).unwrap();
        let record = json!({
            "scope":scope,"id":id,"fileId":file,"state":"running","pid":123,
            "endedAt":null,"end":8,"logPath":path,
            "logIdentity":job_record::identity(&original, &original.metadata().unwrap())
        });
        job_record::write(&folder, &file, &record, || ()).unwrap();
        fs::rename(&path, folder.join("job.log.old")).unwrap();
        fs::write(&path, b"replaced").unwrap();
        let query = json!({"scope":scope,"id":id});
        let recovered = info(&query).unwrap();
        assert_eq!(recovered["job"]["state"], "failed");
        assert_eq!(recovered["job"]["end"], 0);
        assert!(log(&query).unwrap().1.is_empty());
        assert_eq!(fs::read(path).unwrap(), b"replaced");
        drop(original);
        fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn retired_replay_cannot_read_same_size_replacement_at_the_log_path() {
        let scope = place::new_id();
        let folder = place::scope_folder(&scope, true).unwrap().unwrap();
        let id = "retired-log";
        let file = place::job_file_id(&scope, id);
        let path = folder.join("job.log");
        let rotated = folder.join("job.log.old");
        fs::write(&path, b"original").unwrap();
        let log_file = File::open(&path).unwrap();
        let record = json!({
            "scope":scope,"id":id,"fileId":file,"state":"exited",
            "endedAt":job_record::now(),"exitCode":0,"end":8,"logPath":path,
            "logStamp":job_record::stamp(&log_file, &log_file.metadata().unwrap())
        });
        job_record::write(&folder, &file, &record, || ()).unwrap();
        let query = json!({"scope":scope,"id":id});
        let reader = RecordedLog::open(&record).unwrap();
        assert_eq!(log(&query).unwrap().1, b"original");
        fs::rename(&path, &rotated).unwrap();
        fs::write(&path, b"replaced").unwrap();
        assert_eq!(info(&query).unwrap()["job"]["state"], "exited");
        assert_eq!(log(&query).unwrap_err().code, "EIO");
        remove(&query).unwrap();
        assert_eq!(reader.read(0, 8).unwrap(), b"original");
        assert_eq!(fs::read(path).unwrap(), b"replaced");
        assert!(metadata(&folder, &file).unwrap().is_none());
        drop(reader);
        drop(log_file);
        fs::remove_dir_all(folder).unwrap();
    }
}
