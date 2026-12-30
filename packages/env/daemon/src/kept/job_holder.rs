//! `pi-env hold-job`: one detached owner of a process group and its durable, byte-addressed output.

use super::{
    ENDED_LIFETIME, Listener, PROTOCOL, Stream, detach_stdio, jobs, place, prepare_holder,
};
use crate::errors::Failure;
use crate::exec::{self, Ending, ExecRequest, Groups, Message, Registered};
use crate::frame::{self, ERROR, EVENT, Frame, REQUEST, RESULT};
use crate::sys::{self, Input, Launch};
use serde_json::{Value, json};
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufReader, Write};
use std::path::{Path, PathBuf};
#[cfg(test)]
use std::sync::atomic::AtomicUsize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const INTERRUPTED: &str = "job holder exited unexpectedly";
const CHUNK: u64 = 256 * 1024;
const LOG_LIMIT: u64 = 1024 * 1024;
const CHECK_INTERVAL: Duration = Duration::from_secs(5);
/// How long to wait before retrying a claim check whose ownership is still unresolved.
const CLAIM_RETRY: Duration = Duration::from_millis(10);
/// How long an explicit removal retries a transiently busy claim before returning EBUSY.
const CLAIM_RETRY_BUDGET: Duration = Duration::from_secs(5);

struct State {
    job: Value,
    sending: usize,
    closing: bool,
}

impl State {
    fn ended(&self) -> bool {
        !self.job["endedAt"].is_null()
    }
    fn end(&self) -> u64 {
        self.job["end"].as_u64().unwrap()
    }
}

/// One claim confirmation attempt's outcome.
enum ClaimState {
    Owned,
    /// A concurrent removal or replacement raced the attempt; retrying may acquire it.
    Retry,
    /// Another holder owns the job, or this holder permanently relinquished it.
    Lost,
    /// An I/O error prevented confirming or reclaiming the claim; ownership is unknown, not lost.
    Error(Failure),
}

struct Holder {
    folder: PathBuf,
    file: String,
    scope: String,
    claim: Mutex<jobs::ClaimHandle>,
    relinquished: AtomicBool,
    log_path: String,
    log: Option<Mutex<File>>,
    state: Mutex<State>,
    changed: Condvar,
    events: Sender<Message>,
    #[cfg(test)]
    claim_retries: AtomicUsize,
    #[cfg(test)]
    finish_hook: Mutex<Option<FinishHook>>,
    #[cfg(test)]
    remove_commit_hook: Mutex<Option<Sender<()>>>,
}

#[cfg(test)]
struct FinishHook {
    entered: Sender<()>,
    release: Receiver<()>,
}

struct Running {
    groups: Groups,
    registered: Registered,
    deadline: Option<Instant>,
    stop: Arc<AtomicBool>,
    exited: Arc<AtomicBool>,
    reader: thread::JoinHandle<io::Result<()>>,
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn failed(e: io::Error) -> Failure {
    Failure::new("spawn_error", e.to_string())
}

fn busy() -> Failure {
    Failure::new("EBUSY", "the kept job is busy")
}

fn report(value: Value) {
    let mut stdout = io::stdout();
    let _ = writeln!(stdout, "{value}");
    let _ = stdout.flush();
    detach_stdio();
}

pub fn main(args: &[String]) -> i32 {
    let [folder, file] = args else {
        return 2;
    };
    let request: Value = match serde_json::from_reader(io::stdin()) {
        Ok(request) => request,
        Err(_) => return 2,
    };
    prepare_holder();
    match run(PathBuf::from(folder), file, request) {
        Ok(()) => 0,
        Err(error) => {
            report(json!({"error":error.to_json()}));
            1
        }
    }
}

enum LogMode {
    New,
    Interrupted,
    Finished,
}

fn open_log(path: &str, mode: LogMode) -> io::Result<File> {
    let path = Path::new(path);
    let fresh = matches!(mode, LogMode::New);
    let parent = path.parent().filter(|dir| !dir.as_os_str().is_empty());
    if fresh && let Some(parent) = parent {
        fs::create_dir_all(parent)?;
    }
    let mut options = OpenOptions::new();
    options
        .read(true)
        .write(!matches!(mode, LogMode::Finished))
        .create(fresh);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let log = options.open(path)?;
    if !log.metadata()?.is_file() {
        return Err(io::Error::other("job log must be a regular file"));
    }
    if fresh {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            log.set_permissions(fs::Permissions::from_mode(0o600))?;
        }
        log.set_len(0)?;
        #[cfg(unix)]
        File::open(parent.unwrap_or_else(|| Path::new(".")))?.sync_all()?;
    }
    Ok(log)
}

fn remaining(ended_at: u64, current: u64) -> Duration {
    ENDED_LIFETIME.saturating_sub(Duration::from_millis(current.saturating_sub(ended_at)))
}

/// Only a missing record permits a launch. A replacement holder serves the original log, even if it died before
/// reporting the spawn. An interrupted job's actual file length is the last committed output boundary we have.
fn restore(mut job: Value, scope: &str, id: &str, file: &str) -> Result<Value, Failure> {
    if job["scope"] != scope || job["id"] != id || job["fileId"] != file {
        return Err(jobs::unknown());
    }
    if job["end"].as_u64().is_none() || !job["logPath"].is_string() {
        return Err(Failure::new("EIO", "invalid job metadata"));
    }
    if matches!(job["state"].as_str(), Some("running" | "starting")) {
        #[cfg(unix)]
        if let Some(pid) = job["pid"].as_u64().and_then(|n| u32::try_from(n).ok())
            && let Some(stamp) = job["stamp"].as_u64()
        {
            sys::end_orphan(pid, stamp);
        }
        job["state"] = json!("failed");
        job["error"] = json!(INTERRUPTED);
        job["endedAt"] = json!(now());
    } else if job["endedAt"].as_u64().is_none() {
        return Err(Failure::new("EIO", "invalid job end time"));
    }
    let Some(fields) = job.as_object_mut() else {
        return Err(jobs::unknown());
    };
    for field in ["scope", "fileId", "holder", "holderStamp", "stamp"] {
        fields.remove(field);
    }
    Ok(job)
}

fn run(folder: PathBuf, file: &str, json: Value) -> Result<(), Failure> {
    run_with_serve_spawner(folder, file, json, |task| {
        thread::Builder::new().spawn(task).map(drop)
    })
}

fn run_with_serve_spawner(
    folder: PathBuf,
    file: &str,
    json: Value,
    spawn_serve: impl FnOnce(Box<dyn FnOnce() + Send>) -> io::Result<()>,
) -> Result<(), Failure> {
    let (scope, id) = jobs::key(&json)?;
    let request = match json["op"].as_str() {
        Some("recover") => None,
        Some("jobStart") => Some(jobs::validate(&json)?),
        _ => return Err(Failure::new("EINVAL", "invalid job holder request")),
    };
    if !place::valid_job_file_id(file) || place::job_file_id(scope, id) != file {
        return Err(Failure::new("EINVAL", "wrong kept job file id"));
    }
    place::claim_folder(&folder, scope)?;
    let Some(mut claim) = jobs::claim(&folder, file)? else {
        report(json!({"existing":true}));
        return Ok(());
    };
    let old = jobs::metadata(&folder, file)?;
    let fresh = old.is_none();
    let interrupted = old
        .as_ref()
        .is_some_and(|job| matches!(job["state"].as_str(), Some("starting" | "running")));
    let job = match old {
        Some(old) => restore(old, scope, id, file)?,
        None if request.is_none() => {
            place::remove(&folder, file);
            return Err(jobs::unknown());
        }
        None => {
            json!({"id":id,"tag":json["tag"],"pid":null,"state":"starting","startedAt":now(),"endedAt":null,"end":0,"logPath":json["logPath"],"exitCode":null,"signal":null,"error":null})
        }
    };
    if let Some(end) = job["endedAt"].as_u64()
        && remaining(end, now()).is_zero()
    {
        place::remove(&folder, file);
        return Err(jobs::unknown());
    }
    let cleanup = |error| {
        if !fresh {
            return error;
        }
        place::remove(&folder, file);
        error
    };
    claim
        .set_len(0)
        .and_then(|()| writeln!(claim, "{}", std::process::id()))
        .map_err(|e| cleanup(failed(e)))?;
    let listener = Listener::bind(&folder, file, scope).map_err(cleanup)?;
    let (events, messages) = mpsc::channel();
    let mut holder = Holder {
        folder: folder.clone(),
        file: file.into(),
        scope: scope.into(),
        claim: Mutex::new(claim),
        relinquished: AtomicBool::new(false),
        log_path: crate::field(&job, "logPath")?.to_owned(),
        log: None,
        state: Mutex::new(State {
            job,
            sending: 0,
            closing: false,
        }),
        changed: Condvar::new(),
        events,
        #[cfg(test)]
        claim_retries: AtomicUsize::new(0),
        #[cfg(test)]
        finish_hook: Mutex::new(None),
        #[cfg(test)]
        remove_commit_hook: Mutex::new(None),
    };
    let mode = if fresh {
        // Publish ownership before creating or truncating the caller's log.
        #[cfg(unix)]
        File::open(folder.parent().unwrap())
            .and_then(|parent| parent.sync_all())
            .map_err(|e| cleanup(failed(e)))?;
        holder
            .persist(&holder.state.lock().unwrap())
            .map_err(|e| cleanup(failed(e)))?;
        LogMode::New
    } else if interrupted {
        LogMode::Interrupted
    } else {
        LogMode::Finished
    };
    match open_log(&holder.log_path, mode) {
        Ok(log) => {
            let job = &mut holder.state.get_mut().unwrap().job;
            // A crash before the PID was recorded may have left the previous file untouched.
            if interrupted && !job["pid"].is_null() {
                match log.sync_all().and_then(|()| log.metadata()) {
                    Ok(metadata) => job["end"] = json!(metadata.len()),
                    Err(e) => {
                        job["end"] = json!(0);
                        job["error"] = json!(format!("{INTERRUPTED}: {e}"));
                    }
                }
            }
            holder.log = Some(Mutex::new(log));
        }
        // No command was attempted. Let the caller fix the path and retry without leaving a detached holder.
        // Once we call launch, its failed commands still have the normal inspection and idempotency contract.
        Err(e) if fresh => return Err(cleanup(failed(e))),
        Err(_) => {}
    }
    if !fresh {
        holder
            .persist(&holder.state.lock().unwrap())
            .map_err(failed)?;
    }
    let holder = Arc::new(holder);
    let serving = holder.clone();
    if let Err(e) = spawn_serve(Box::new(move || serve(&serving, listener))) {
        drop(holder);
        return Err(if fresh { cleanup(failed(e)) } else { failed(e) });
    }
    if !fresh {
        report(json!({"existing":true}));
    } else {
        match launch(&holder, request.unwrap()) {
            Ok(running) => {
                report(json!({"pid":holder.state.lock().unwrap().job["pid"]}));
                collect(&holder, running, messages);
            }
            Err(error) => {
                holder.finish("failed", None, Some(error.message.clone()));
                report(json!({"error":Failure::new("spawn_error",error.message).to_json()}));
            }
        }
    }
    drop(json);
    linger(&holder);
    Ok(())
}

fn linger(holder: &Holder) {
    loop {
        let state = holder.state.lock().unwrap();
        if state.closing {
            // An explicit removal owns the holder unless a busy claim rolls it back; wait for it to resolve.
            let state = holder.changed.wait_while(state, |s| s.closing).unwrap();
            drop(state);
            continue;
        }
        let ended_at = state.job["endedAt"].as_u64().unwrap();
        drop(state);
        match holder.ensure_claim() {
            ClaimState::Lost => return,
            ClaimState::Retry => {
                #[cfg(test)]
                holder.claim_retries.fetch_add(1, Ordering::SeqCst);
                let left = remaining(ended_at, now());
                if !left.is_zero() {
                    let state = holder.state.lock().unwrap();
                    if !state.closing {
                        let _ = holder
                            .changed
                            .wait_timeout_while(state, CLAIM_RETRY.min(left), |s| !s.closing)
                            .unwrap();
                    }
                    continue;
                }
            }
            ClaimState::Owned | ClaimState::Error(_) => (),
        }
        let state = holder.state.lock().unwrap();
        if state.closing {
            let state = holder.changed.wait_while(state, |s| s.closing).unwrap();
            drop(state);
            continue;
        }
        let linger = remaining(state.job["endedAt"].as_u64().unwrap(), now());
        let (state, _) = holder
            .changed
            .wait_timeout_while(state, linger, |s| !s.closing)
            .unwrap();
        if state.closing {
            let state = holder.changed.wait_while(state, |s| s.closing).unwrap();
            drop(state);
            continue;
        }
        let budget = if remaining(state.job["endedAt"].as_u64().unwrap(), now()).is_zero() {
            Duration::ZERO
        } else {
            CLAIM_RETRY_BUDGET
        };
        drop(state);
        if holder.remove_within(budget).is_err() && holder.state.lock().unwrap().closing {
            continue;
        }
        return;
    }
}

/// Spawn once, under the same reaping discipline as `process`. The single reader writes directly to disk:
/// neither a slow disk nor a disconnected observer can grow an unbounded queue of output in memory.
fn launch(holder: &Arc<Holder>, request: ExecRequest) -> Result<Running, Failure> {
    let command = exec::resolve_command(&request)?;
    let launch = Launch {
        cwd: &request.cwd,
        env: &command.env,
        inherit_env: request.inherit_env,
    };
    let input = if command.stdin_command.is_some() {
        Input::Pipe
    } else {
        Input::Null
    };
    let (mut child, group, pipe) = sys::spawn_merged(
        &command.program,
        &command.args,
        &launch,
        input,
        #[cfg(unix)]
        |pid| {
            let state = holder.state.lock().unwrap();
            let mut starting = state.job.clone();
            starting["pid"] = json!(pid);
            holder.write_metadata(starting)
        },
    )
    .map_err(failed)?;
    let started = Instant::now();
    let deadline = request
        .timeout
        .and_then(|timeout| started.checked_add(timeout));
    let pid = child.id();
    let groups: Groups = Default::default();
    let registered = exec::register(&groups, group);
    let stop = Arc::new(AtomicBool::new(false));
    let exited = Arc::new(AtomicBool::new(false));
    let abandon = |mut child: sys::Child, e| {
        stop.store(true, Ordering::SeqCst);
        exited.store(true, Ordering::SeqCst);
        registered.end(&groups);
        if sys::wait_for_exit(&mut child).is_ok() {
            sys::kill_group_after_exit(pid);
        }
        let _ = child.wait();
        failed(e)
    };
    let mut state = holder.state.lock().unwrap();
    state.job["pid"] = json!(pid);
    state.job["startedAt"] = json!(now());
    if let (Some(command), Some(stdin)) = (command.stdin_command, child.stdin.take()) {
        let stop = exited.clone();
        let writer = thread::Builder::new().spawn(move || {
            if let Ok(mut pipe) = sys::PipeWriter::new(stdin) {
                pipe.write_all(command.as_bytes(), &stop);
            }
        });
        if let Err(e) = writer {
            return Err(abandon(child, e));
        }
    }
    let reading = holder.clone();
    let stopped = stop.clone();
    let done = exited.clone();
    let reader = thread::Builder::new().spawn(move || {
        let mut result = Ok(());
        sys::drain_pipe(pipe, &stopped, &done, |bytes| {
            result = reading.write(bytes);
            result.is_ok()
        });
        let _ = reading.events.send(Message::Eof(0));
        result
    });
    let reader = match reader {
        Ok(reader) => reader,
        Err(e) => return Err(abandon(child, e)),
    };
    let ending = Ending {
        groups: groups.clone(),
        registered,
    };
    if let Err((child, e)) = exec::start_waiter(child, Some(ending), holder.events.clone()) {
        return Err(abandon(child, e));
    }
    state.job["state"] = json!("running");
    if let Err(e) = holder.persist(&state) {
        registered.kill(&groups);
        let _ = holder.events.send(Message::Kill);
        state.job["error"] = json!(e.to_string());
    }
    Ok(Running {
        groups,
        registered,
        deadline,
        stop,
        exited,
        reader,
    })
}

fn collect(holder: &Holder, mut running: Running, messages: Receiver<Message>) {
    let mut state = "exited";
    let mut status = None;
    let mut error = None;
    let mut reader = Some(running.reader);
    loop {
        if status.is_some() && reader.is_none() {
            break;
        }
        let now = Instant::now();
        let wait = running.deadline.map_or(Duration::from_secs(3600), |until| {
            until.saturating_duration_since(now)
        });
        // A delayed collector can wake after both the exit and the deadline. Drain queued events first.
        let event = if wait.is_zero() {
            match messages.try_recv() {
                Ok(message) => Ok(message),
                Err(mpsc::TryRecvError::Disconnected) => break,
                Err(mpsc::TryRecvError::Empty) => {
                    running.deadline = None;
                    state = "timed_out";
                    running.stop.store(true, Ordering::SeqCst);
                    running.registered.kill(&running.groups);
                    continue;
                }
            }
        } else {
            messages.recv_timeout(wait)
        };
        match event {
            Ok(Message::Cancel) if state == "exited" => {
                state = "cancelled";
                running.deadline = None;
                running.stop.store(true, Ordering::SeqCst);
                running.registered.kill(&running.groups);
            }
            Ok(Message::Exit(exit)) => {
                // Keep the leader's identity through the drain, including for metadata repair.
                status = Some(exit);
                running.exited.store(true, Ordering::SeqCst);
            }
            Ok(Message::Eof(_)) => {
                if let Some(reader) = reader.take()
                    && let Err(e) = reader.join().unwrap()
                {
                    error = Some(e.to_string());
                    running.registered.kill(&running.groups);
                }
            }
            Ok(Message::Kill) => {
                running.stop.store(true, Ordering::SeqCst);
                error = holder.state.lock().unwrap().job["error"]
                    .as_str()
                    .map(str::to_owned);
            }
            Ok(_) | Err(RecvTimeoutError::Timeout) => (),
            Err(RecvTimeoutError::Disconnected) => break,
        }
    }
    running.stop.store(true, Ordering::SeqCst);
    if let Some(reader) = reader
        && let Err(e) = reader.join().unwrap()
    {
        error = Some(e.to_string());
    }
    let status = match status.map(exec::Exited::reap) {
        Some(Ok(status)) => Some(status),
        Some(Err(e)) => {
            error = Some(e);
            None
        }
        None => None,
    };
    holder.finish(state, status, error);
}

impl Holder {
    fn remove(&self) -> Result<(), Failure> {
        self.remove_within(CLAIM_RETRY_BUDGET)
    }

    fn remove_within(&self, budget: Duration) -> Result<(), Failure> {
        if self.state.try_lock().is_ok_and(|state| state.closing) {
            return Err(busy());
        }
        // Retry a transiently contended claim before touching closing so non-remove requests stay accepted.
        let deadline = Instant::now() + budget;
        loop {
            match self.ensure_claim() {
                ClaimState::Owned => break,
                ClaimState::Lost => {
                    #[cfg(test)]
                    if let Some(notify) = self.remove_commit_hook.lock().unwrap().take() {
                        let _ = notify.send(());
                    }
                    if self.state.lock().unwrap().closing {
                        return Err(busy());
                    }
                    return Ok(());
                }
                ClaimState::Error(error) => return Err(error),
                ClaimState::Retry => {
                    #[cfg(test)]
                    self.claim_retries.fetch_add(1, Ordering::SeqCst);
                    let now = Instant::now();
                    if now >= deadline {
                        return Err(busy());
                    }
                    thread::sleep(CLAIM_RETRY.min(deadline.saturating_duration_since(now)));
                }
            }
        }
        #[cfg(test)]
        if let Some(notify) = self.remove_commit_hook.lock().unwrap().take() {
            let _ = notify.send(());
        }
        let mut state = self.state.lock().unwrap();
        if state.closing {
            return Err(busy());
        }
        // Close once removal commits; only this owner may roll closing back if the claim stays busy.
        state.closing = true;
        self.changed.notify_all();
        let state = self
            .changed
            .wait_timeout_while(state, Duration::from_secs(5), |s| s.sending != 0)
            .unwrap()
            .0;
        drop(state);
        // Start a fresh CLAIM_RETRY_BUDGET after draining senders so the drain cannot consume the retry budget.
        let deadline = Instant::now() + budget;
        loop {
            let mut state = self.state.lock().unwrap();
            let mut claim = self.claim.lock().unwrap();
            match self.ensure_claim_locked(&mut claim) {
                ClaimState::Owned => {
                    // Relinquish under the claim lock before unlinking so a concurrent finish cannot reacquire
                    // and recreate the folder and claim file after removal deletes them.
                    self.relinquished.store(true, Ordering::SeqCst);
                    drop(claim);
                    place::remove(&self.folder, &self.file);
                    drop(state);
                    return Ok(());
                }
                ClaimState::Lost => return Ok(()),
                ClaimState::Error(error) => {
                    drop(claim);
                    state.closing = false;
                    self.changed.notify_all();
                    return Err(error);
                }
                ClaimState::Retry => {
                    drop(claim);
                    drop(state);
                }
            }
            #[cfg(test)]
            self.claim_retries.fetch_add(1, Ordering::SeqCst);
            let now = Instant::now();
            if now >= deadline {
                let mut state = self.state.lock().unwrap();
                state.closing = false;
                self.changed.notify_all();
                return Err(busy());
            }
            thread::sleep(CLAIM_RETRY.min(deadline.saturating_duration_since(now)));
        }
    }

    fn persist(&self, state: &State) -> io::Result<()> {
        self.write_metadata(state.job.clone())
    }

    fn holds_claim(&self, claim: &File) -> bool {
        fs::metadata(place::claim(&self.folder, &self.file)).is_ok_and(|named| {
            claim
                .metadata()
                .is_ok_and(|held| sys::identity(&named) == sys::identity(&held))
        })
    }

    fn owns_claim(&self) -> bool {
        let claim = self.claim.lock().unwrap();
        !self.relinquished.load(Ordering::SeqCst) && self.holds_claim(&claim)
    }

    /// One attempt to confirm this holder owns the claim path, reacquiring it if a cleaner removed it and no other
    /// holder has it. Transient races return `Retry`; callers retry without holding the state mutex.
    fn ensure_claim(&self) -> ClaimState {
        let mut claim = self.claim.lock().unwrap();
        self.ensure_claim_locked(&mut claim)
    }

    fn ensure_claim_locked(&self, claim: &mut jobs::ClaimHandle) -> ClaimState {
        if self.relinquished.load(Ordering::SeqCst) {
            return ClaimState::Lost;
        }
        if self.holds_claim(claim) {
            return ClaimState::Owned;
        }
        if let Err(error) = place::claim_folder(&self.folder, &self.scope) {
            return ClaimState::Error(error);
        }
        match jobs::reclaim(&self.folder, &self.file) {
            Ok(jobs::Claim::Acquired(reclaimed)) => {
                *claim = reclaimed;
                ClaimState::Owned
            }
            Ok(jobs::Claim::Foreign) => {
                // Another holder owns this id now; never take over its record if it is later removed.
                self.relinquished.store(true, Ordering::SeqCst);
                ClaimState::Lost
            }
            Ok(jobs::Claim::Retry) => ClaimState::Retry,
            Err(error) => ClaimState::Error(error),
        }
    }

    fn write_metadata(&self, mut meta: Value) -> io::Result<()> {
        if !self.owns_claim() {
            return Err(io::Error::other("the kept job claim was lost"));
        }
        meta["scope"] = json!(self.scope);
        meta["fileId"] = json!(self.file);
        meta["holder"] = json!(std::process::id());
        #[cfg(unix)]
        {
            meta["holderStamp"] = json!(sys::process_stamp(std::process::id()));
        }
        #[cfg(unix)]
        if meta["endedAt"].is_null()
            && let Some(pid) = meta["pid"].as_u64()
        {
            meta["stamp"] = json!(
                sys::process_stamp(pid as u32)
                    .ok_or_else(|| io::Error::other("cannot identify job leader"))?
            );
        }
        let draft = place::metadata_draft(&self.folder, &self.file);
        let mut record = File::create(&draft)?;
        record.write_all(meta.to_string().as_bytes())?;
        record.sync_all()?;
        drop(record);
        #[cfg(test)]
        {
            let hook = self.finish_hook.lock().unwrap().take();
            if let Some(hook) = hook {
                let _ = hook.entered.send(());
                let _ = hook.release.recv();
            }
        }
        fs::rename(draft, place::metadata(&self.folder, &self.file))?;
        // Publishing the record is part of the Unix launch gate. Sync its directory entry before acknowledging.
        #[cfg(unix)]
        File::open(&self.folder)?.sync_all()?;
        Ok(())
    }

    fn write(&self, bytes: &[u8]) -> io::Result<()> {
        {
            let mut log = self.log.as_ref().unwrap().lock().unwrap();
            #[cfg(windows)]
            {
                // Windows seek_read also moves the shared file pointer.
                use std::io::{Seek, SeekFrom};
                log.seek(SeekFrom::End(0))?;
            }
            log.write_all(bytes)?;
        }
        let mut state = self.state.lock().unwrap();
        state.job["end"] = json!(state.end() + bytes.len() as u64);
        self.changed.notify_all();
        Ok(())
    }

    fn finish(
        &self,
        reason: &str,
        status: Option<std::process::ExitStatus>,
        error: Option<String>,
    ) {
        let synced = self
            .log
            .as_ref()
            .map_or(Ok(()), |log| log.lock().unwrap().sync_all());
        let mut pending_log_error = synced.err().map(|e| e.to_string());
        let mut pending_error = error;
        let ended_at = now();
        let mut terminal = false;
        // Resolve claim ownership before exposing terminal state so waiters cannot observe an unpublished result
        // while this first attempt can still publish immediately.
        loop {
            let outcome = self.ensure_claim();
            let mut state = self.state.lock().unwrap();
            if !terminal {
                if let Some(e) = pending_log_error.take() {
                    // Live bytes were never promised durable before this first flush.
                    state.job["end"] = json!(0);
                    pending_error = Some(e);
                }
                state.job["endedAt"] = json!(ended_at);
                state.job["state"] = json!(if pending_error.is_some() {
                    "failed"
                } else {
                    reason
                });
                state.job["error"] = json!(pending_error.take());
                state.job["exitCode"] = json!(status.map(sys::exit_code));
                state.job["signal"] = json!(status.and_then(sys::exit_signal));
                terminal = true;
            }
            match outcome {
                ClaimState::Owned => {
                    let unpublished = self.relinquished.load(Ordering::SeqCst)
                        || remaining(ended_at, now()).is_zero()
                        || !self.owns_claim();
                    if !unpublished
                        && let Err(e) = self.write_metadata(state.job.clone())
                        && !self.relinquished.load(Ordering::SeqCst)
                    {
                        state.job["state"] = json!("failed");
                        state.job["error"] = json!(e.to_string());
                    }
                    self.changed.notify_all();
                    break;
                }
                ClaimState::Lost => {
                    self.changed.notify_all();
                    break;
                }
                ClaimState::Error(_) => {
                    self.changed.notify_all();
                    break;
                }
                ClaimState::Retry => {
                    self.changed.notify_all();
                    drop(state);
                    #[cfg(test)]
                    self.claim_retries.fetch_add(1, Ordering::SeqCst);
                    let left = remaining(ended_at, now());
                    if left.is_zero() {
                        break;
                    }
                    thread::sleep(CLAIM_RETRY.min(left));
                }
            }
        }
    }

    fn read(&self, offset: u64, end: u64, length: u64) -> Result<Vec<u8>, Failure> {
        let available = end
            .checked_sub(offset)
            .ok_or_else(|| Failure::new("ERANGE", "offset past the job log"))?;
        let count = available.min(length).min(LOG_LIMIT) as usize;
        if count == 0 {
            return Ok(Vec::new());
        }
        let file = self
            .log
            .as_ref()
            .ok_or_else(|| Failure::new("ENOENT", "job log is missing"))?
            .lock()
            .unwrap();
        let bytes = crate::fs::pread(&file, &self.log_path, offset, count)?;
        if bytes.len() != count {
            return Err(Failure::new("EIO", "job log was truncated"));
        }
        Ok(bytes)
    }
}

fn serve(holder: &Arc<Holder>, mut listener: Listener) {
    let mut checked = Instant::now();
    loop {
        match listener.accept(Some(CHECK_INTERVAL.saturating_sub(checked.elapsed()))) {
            Ok(Some(stream)) => {
                let holder = holder.clone();
                let _ = thread::Builder::new().spawn(move || connection(&holder, stream));
            }
            Ok(None) => (),
            Err(_) => thread::sleep(Duration::from_secs(1)),
        }
        if checked.elapsed() < CHECK_INTERVAL {
            continue;
        }
        checked = Instant::now();
        if !repair_job_socket(holder, &mut listener) {
            return;
        }
    }
}

/// Keep the job socket and metadata in place. Provisional removal closing skips repair rather than stopping serve;
/// only a permanently relinquished holder returns false.
fn repair_job_socket(holder: &Holder, listener: &mut Listener) -> bool {
    let listening = listener.in_place(&holder.folder, &holder.file);
    if listening && place::metadata(&holder.folder, &holder.file).exists() {
        return true;
    }
    // Hold the same lock as removal through repair and publication so a close cannot resurrect the job.
    let state = holder.state.lock().unwrap();
    if state.closing {
        return !holder.relinquished.load(Ordering::SeqCst);
    }
    if !matches!(holder.ensure_claim(), ClaimState::Owned) {
        return true;
    }
    if !listening {
        let Ok(repaired) = Listener::bind(&holder.folder, &holder.file, &holder.scope) else {
            return true;
        };
        *listener = repaired;
    } else if place::claim_folder(&holder.folder, &holder.scope).is_err() {
        return true;
    }
    let _ = holder.persist(&state);
    true
}

fn connection(holder: &Arc<Holder>, mut stream: Stream) {
    let Ok(Some(request)) = frame::read_frame(&mut stream) else {
        return;
    };
    let attachment = request.json["op"] == "attach";
    if attachment {
        holder.state.lock().unwrap().sending += 1;
    }
    let result = respond(holder, &request, &mut stream);
    let remove = request.json["op"] == "remove" && result.is_ok();
    let reply = result.unwrap_or_else(|e| Frame::new(ERROR, request.id, e.to_json()));
    let _ = frame::write_frame(&mut stream, &reply);
    stream.finish_writing();
    // Removal must not cut an attachment off between its last output and the terminal result.
    if attachment {
        holder.state.lock().unwrap().sending -= 1;
        holder.changed.notify_all();
    }
    if remove {
        std::process::exit(0);
    }
}

fn offset(json: &Value, key: &str, default: u64) -> Result<u64, Failure> {
    if json[key].is_null() {
        Ok(default)
    } else {
        crate::number(json, key)
    }
}

fn respond(holder: &Arc<Holder>, request: &Frame, stream: &mut Stream) -> Result<Frame, Failure> {
    let json = &request.json;
    if request.kind != REQUEST || json["protocol"] != PROTOCOL {
        return Err(Failure::new("EPROTO", "unsupported job holder protocol"));
    }
    let mut state = holder.state.lock().unwrap();
    if json["scope"] != holder.scope
        || json["id"] != state.job["id"]
        || (state.closing && json["op"] != "remove")
    {
        return Err(jobs::unknown());
    }
    match json["op"].as_str() {
        Some("info") => (),
        Some("log") => {
            let from = offset(json, "offset", 0)?;
            let length = offset(json, "length", CHUNK)?;
            let end = state.end();
            drop(state);
            let data = holder.read(from, end, length)?;
            return Ok(Frame::with_payload(
                RESULT,
                request.id,
                json!({"offset":from,"end":end,"eof":from+data.len() as u64==end}),
                data,
            ));
        }
        Some("cancel") => {
            if !state.ended() {
                let _ = holder.events.send(Message::Cancel);
                state = holder.changed.wait_while(state, |s| !s.ended()).unwrap();
            }
        }
        Some("remove") => {
            if !state.ended() {
                return Err(Failure::new("EBUSY", "cancel the running job first"));
            }
            drop(state);
            holder.remove()?;
            return Ok(Frame::new(RESULT, request.id, json!({})));
        }
        Some("attach") => {
            let from = offset(json, "from", 0)?;
            if from > state.end() {
                return Err(Failure::new("ERANGE", "offset past the job log"));
            }
            let attached = json!({"kind":"attached","job":state.job,"from":from,"end":state.end()});
            drop(state);
            let result = follow(holder, stream, attached, from, json["output"] != false);
            return result.map(|job| Frame::new(RESULT, request.id, json!({"job":job})));
        }
        _ => return Err(Failure::new("EINVAL", "unknown job holder operation")),
    }
    Ok(Frame::new(RESULT, request.id, json!({"job":state.job})))
}

/// A read on the reverse direction wakes an idle waiter on disconnect, even for an output-free attachment.
fn follow(
    holder: &Arc<Holder>,
    stream: &mut Stream,
    attached: Value,
    mut from: u64,
    output: bool,
) -> Result<Value, Failure> {
    let mut read = BufReader::new(stream.try_clone().map_err(failed)?);
    let detached = Arc::new(AtomicBool::new(false));
    let watching = holder.clone();
    let stop = detached.clone();
    thread::Builder::new()
        .spawn(move || {
            let _ = frame::read_frame(&mut read);
            let _state = watching.state.lock().unwrap();
            stop.store(true, Ordering::SeqCst);
            watching.changed.notify_all();
        })
        .map_err(failed)?;
    frame::write_frame(stream, &Frame::new(EVENT, 1, attached)).map_err(failed)?;
    loop {
        let state = holder.state.lock().unwrap();
        let state = holder
            .changed
            .wait_while(state, |s| {
                !detached.load(Ordering::SeqCst) && !s.ended() && (!output || from == s.end())
            })
            .unwrap();
        if detached.load(Ordering::SeqCst) {
            return Err(Failure::new("aborted", "detached"));
        }
        let end = state.end();
        // An attachment may already have seen bytes the final flush could not commit.
        if !output || from >= end {
            return Ok(state.job.clone());
        }
        drop(state);
        let bytes = holder.read(from, end, CHUNK)?;
        let count = bytes.len() as u64;
        frame::write_frame(
            stream,
            &Frame::with_payload(EVENT, 1, json!({"kind":"output","offset":from}), bytes),
        )
        .map_err(failed)?;
        from += count;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recovery_does_not_extend_the_original_linger() {
        let day = 86_400_000;
        assert_eq!(remaining(7, 7), Duration::from_secs(86_400));
        assert_eq!(remaining(7, day + 6), Duration::from_millis(1));
        assert_eq!(remaining(7, day + 7), Duration::ZERO);
        assert_eq!(remaining(7, day + 8), Duration::ZERO);
    }

    #[cfg(unix)]
    fn finished_holder(scope: &str, id: &str) -> (Arc<Holder>, PathBuf, String, Listener) {
        let folder = place::scope_folder(scope, true).unwrap().unwrap();
        let file = place::job_file_id(scope, id);
        let claim = jobs::claim(&folder, &file).unwrap().unwrap();
        let listener = Listener::bind(&folder, &file, scope).unwrap();
        fs::write(
            place::metadata(&folder, &file),
            json!({"id": id, "scope": scope, "fileId": file, "holder": std::process::id(), "state": "exited"})
                .to_string(),
        )
        .unwrap();
        let (events, _messages) = mpsc::channel();
        let holder = Arc::new(Holder {
            folder: folder.clone(),
            file: file.clone(),
            scope: scope.to_string(),
            claim: Mutex::new(claim),
            relinquished: AtomicBool::new(false),
            log_path: folder.join("job.log").to_string_lossy().into_owned(),
            log: None,
            state: Mutex::new(State {
                job: json!({"id": id, "state": "exited", "endedAt": now(), "end": 0, "exitCode": 0, "error": null}),
                sending: 0,
                closing: false,
            }),
            changed: Condvar::new(),
            events,
            claim_retries: AtomicUsize::new(0),
            finish_hook: Mutex::new(None),
            remove_commit_hook: Mutex::new(None),
        });
        (holder, folder, file, listener)
    }

    #[cfg(unix)]
    #[test]
    fn removal_reclaims_a_missing_claim_after_exit() {
        let scope = place::new_id();
        let (holder, folder, file, _listener) = finished_holder(&scope, "finished");
        let claim = place::claim(&folder, &file);
        let metadata = place::metadata(&folder, &file);
        fs::remove_file(&claim).unwrap();
        holder.remove().unwrap();
        assert!(!folder.exists());
        assert!(!claim.exists());
        assert!(!metadata.exists());
        assert!(matches!(holder.ensure_claim(), ClaimState::Lost));
        assert!(!folder.exists());
    }

    #[cfg(unix)]
    #[test]
    fn removal_retries_a_temporary_claim_lock_without_holding_state() {
        let scope = place::new_id();
        let id = "removal-contended";
        let (holder, folder, file, _listener) = finished_holder(&scope, id);
        let claim_path = place::claim(&folder, &file);
        let metadata_path = place::metadata(&folder, &file);
        fs::remove_file(&claim_path).unwrap();
        let temporary = OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .open(&claim_path)
            .unwrap();
        temporary.try_lock().unwrap();
        let state = holder.state.lock().unwrap();
        let removing = {
            let holder = holder.clone();
            thread::spawn(move || holder.remove_within(Duration::from_secs(5)))
        };
        let observer = {
            let holder = holder.clone();
            let folder = folder.clone();
            let claim_path = claim_path.clone();
            thread::spawn(move || {
                let deadline = Instant::now() + Duration::from_secs(2);
                while holder.claim_retries.load(Ordering::SeqCst) == 0 {
                    assert!(
                        Instant::now() < deadline,
                        "removal did not retry the contended claim"
                    );
                    thread::yield_now();
                }
                assert!(folder.exists());
                assert!(claim_path.exists());
                drop(temporary);
            })
        };
        observer.join().unwrap();
        drop(state);
        removing.join().unwrap().unwrap();
        assert!(holder.state.lock().unwrap().closing);
        assert!(!folder.exists());
        assert!(!claim_path.exists());
        assert!(!metadata_path.exists());
        assert!(matches!(holder.ensure_claim(), ClaimState::Lost));
        assert!(!folder.exists());
    }

    #[cfg(unix)]
    #[test]
    fn removal_returns_ebusy_without_closing_when_claim_stays_locked() {
        let scope = place::new_id();
        let id = "removal-busy";
        let (holder, folder, file, _listener) = finished_holder(&scope, id);
        let claim_path = place::claim(&folder, &file);
        let metadata_path = place::metadata(&folder, &file);
        fs::remove_file(&claim_path).unwrap();
        let temporary = OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .open(&claim_path)
            .unwrap();
        temporary.try_lock().unwrap();
        let error = holder.remove_within(Duration::from_millis(50)).unwrap_err();
        assert_eq!(error.code, "EBUSY");
        assert!(!holder.state.lock().unwrap().closing);
        assert!(!holder.relinquished.load(Ordering::SeqCst));
        assert!(folder.exists());
        assert!(claim_path.exists());
        assert_eq!(
            fs::read_to_string(&metadata_path).unwrap(),
            json!({"id": id, "scope": scope, "fileId": file, "holder": std::process::id(), "state": "exited"})
                .to_string()
        );
        assert!(matches!(holder.ensure_claim(), ClaimState::Retry));
        drop(temporary);
        holder.remove().unwrap();
        assert!(!folder.exists());
        assert!(!claim_path.exists());
        assert!(!metadata_path.exists());
    }

    #[cfg(unix)]
    #[test]
    fn removal_rolls_back_closing_when_post_drain_claim_check_stays_busy() {
        let scope = place::new_id();
        let id = "removal-recheck-busy";
        let (holder, folder, file, _listener) = finished_holder(&scope, id);
        let claim_path = place::claim(&folder, &file);
        let metadata_path = place::metadata(&folder, &file);
        holder.state.lock().unwrap().sending = 1;
        let (release_tx, release_rx) = mpsc::channel();
        let locker = {
            let holder = holder.clone();
            let claim_path = claim_path.clone();
            thread::spawn(move || {
                let deadline = Instant::now() + Duration::from_secs(5);
                loop {
                    if holder.state.try_lock().is_ok_and(|state| state.closing) {
                        break;
                    }
                    assert!(
                        Instant::now() < deadline,
                        "removal did not commit to closing"
                    );
                    thread::sleep(Duration::from_millis(1));
                }
                fs::remove_file(&claim_path).unwrap();
                let temporary = OpenOptions::new()
                    .read(true)
                    .write(true)
                    .create_new(true)
                    .open(&claim_path)
                    .unwrap();
                temporary.try_lock().unwrap();
                holder.state.lock().unwrap().sending = 0;
                holder.changed.notify_all();
                let _ = release_rx.recv();
                drop(temporary);
            })
        };
        let error = holder.remove_within(Duration::from_millis(50)).unwrap_err();
        assert_eq!(error.code, "EBUSY");
        {
            let state = holder.state.lock().unwrap();
            assert!(!state.closing);
            assert_eq!(state.sending, 0);
        }
        assert!(!holder.relinquished.load(Ordering::SeqCst));
        assert!(folder.exists());
        assert!(claim_path.exists());
        assert!(metadata_path.exists());
        let _ = release_tx.send(());
        locker.join().unwrap();
        holder.remove().unwrap();
        assert!(!folder.exists());
        assert!(!claim_path.exists());
        assert!(!metadata_path.exists());
    }

    #[cfg(unix)]
    #[test]
    fn removal_reports_a_claim_io_error_without_acknowledging() {
        let scope = place::new_id();
        let id = "removal-claim-io";
        let (holder, folder, file, _listener) = finished_holder(&scope, id);
        let claim_path = place::claim(&folder, &file);
        let metadata_path = place::metadata(&folder, &file);
        let record = fs::read_to_string(&metadata_path).unwrap();
        fs::remove_file(&claim_path).unwrap();
        fs::create_dir(&claim_path).unwrap();
        assert!(matches!(holder.ensure_claim(), ClaimState::Error(_)));
        let error = holder.remove_within(Duration::from_millis(50)).unwrap_err();
        assert_eq!(error.code, "EISDIR");
        assert!(!holder.state.lock().unwrap().closing);
        assert!(!holder.relinquished.load(Ordering::SeqCst));
        assert!(folder.exists());
        assert!(claim_path.is_dir());
        assert_eq!(fs::read_to_string(&metadata_path).unwrap(), record);
        fs::remove_dir_all(folder).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn removal_claim_io_error_rolls_back_closing_and_preserves_metadata() {
        let scope = place::new_id();
        let id = "removal-recheck-io";
        let (holder, folder, file, _listener) = finished_holder(&scope, id);
        let claim_path = place::claim(&folder, &file);
        let metadata_path = place::metadata(&folder, &file);
        let record = fs::read_to_string(&metadata_path).unwrap();
        holder.state.lock().unwrap().sending = 1;
        let blocker = {
            let holder = holder.clone();
            let claim_path = claim_path.clone();
            thread::spawn(move || {
                let deadline = Instant::now() + Duration::from_secs(5);
                loop {
                    if holder.state.try_lock().is_ok_and(|state| state.closing) {
                        break;
                    }
                    assert!(
                        Instant::now() < deadline,
                        "removal did not commit to closing"
                    );
                    thread::sleep(Duration::from_millis(1));
                }
                fs::remove_file(&claim_path).unwrap();
                fs::create_dir(&claim_path).unwrap();
                {
                    let mut state = holder.state.lock().unwrap();
                    state.sending = 0;
                }
                holder.changed.notify_all();
            })
        };
        let error = holder.remove_within(Duration::from_millis(50)).unwrap_err();
        blocker.join().unwrap();
        assert_eq!(error.code, "EISDIR");
        {
            let state = holder.state.lock().unwrap();
            assert!(!state.closing);
            assert_eq!(state.sending, 0);
        }
        assert!(!holder.relinquished.load(Ordering::SeqCst));
        assert!(folder.exists());
        assert!(claim_path.is_dir());
        assert_eq!(fs::read_to_string(&metadata_path).unwrap(), record);
        fs::remove_dir_all(folder).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn finish_preserves_terminal_state_when_the_claim_check_errors() {
        let scope = place::new_id();
        let id = "terminal-claim-io";
        let (holder, folder, file, _listener) = finished_holder(&scope, id);
        let claim_path = place::claim(&folder, &file);
        let metadata_path = place::metadata(&folder, &file);
        let record = fs::read_to_string(&metadata_path).unwrap();
        fs::remove_file(&claim_path).unwrap();
        fs::create_dir(&claim_path).unwrap();
        let (done, finished) = mpsc::channel();
        let finishing = {
            let holder = holder.clone();
            thread::spawn(move || {
                holder.finish("failed", None, Some("original job error".into()));
                let _ = done.send(());
            })
        };
        finished
            .recv_timeout(Duration::from_secs(2))
            .expect("finish spun on a claim I/O error");
        finishing.join().unwrap();
        {
            let state = holder.state.lock().unwrap();
            assert_eq!(state.job["state"], "failed");
            assert_eq!(state.job["error"], "original job error");
            assert!(state.job["endedAt"].is_u64());
        }
        assert_eq!(fs::read_to_string(&metadata_path).unwrap(), record);
        fs::remove_dir_all(folder).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn overlapping_removal_returns_ebusy_without_interrupting_the_owner() {
        let scope = place::new_id();
        let id = "removal-overlap";
        let (holder, folder, file, _listener) = finished_holder(&scope, id);
        let claim_path = place::claim(&folder, &file);
        let metadata_path = place::metadata(&folder, &file);
        holder.state.lock().unwrap().sending = 1;
        let first = {
            let holder = holder.clone();
            thread::spawn(move || holder.remove())
        };
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let closing = holder.state.lock().unwrap().closing;
            if closing {
                break;
            }
            assert!(Instant::now() < deadline, "removal did not start");
            thread::sleep(Duration::from_millis(1));
        }
        let error = holder.remove_within(Duration::from_millis(50)).unwrap_err();
        assert_eq!(error.code, "EBUSY");
        assert!(holder.state.lock().unwrap().closing);
        {
            let mut state = holder.state.lock().unwrap();
            state.sending = 0;
        }
        holder.changed.notify_all();
        first.join().unwrap().unwrap();
        assert!(!folder.exists());
        assert!(!claim_path.exists());
        assert!(!metadata_path.exists());
    }

    #[cfg(unix)]
    #[test]
    fn competing_remove_observing_lost_defers_to_closing_owner() {
        let scope = place::new_id();
        let id = "removal-lost-closing";
        let (holder, folder, file, _listener) = finished_holder(&scope, id);
        let claim_path = place::claim(&folder, &file);
        let metadata_path = place::metadata(&folder, &file);
        let mut state = holder.state.lock().unwrap();
        state.closing = true;
        holder.relinquished.store(true, Ordering::SeqCst);
        let (reached_tx, reached_rx) = mpsc::channel();
        *holder.remove_commit_hook.lock().unwrap() = Some(reached_tx);
        let (done_tx, done_rx) = mpsc::channel();
        let removing = {
            let holder = holder.clone();
            thread::spawn(move || {
                let result = holder.remove_within(Duration::from_millis(50));
                let _ = done_tx.send(());
                result
            })
        };
        reached_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("removal did not observe Lost");
        assert!(
            matches!(
                done_rx.recv_timeout(Duration::from_millis(100)),
                Err(RecvTimeoutError::Timeout)
            ),
            "competing removal completed while the closing owner held state"
        );
        drop(state);
        let error = removing.join().unwrap().unwrap_err();
        assert_eq!(error.code, "EBUSY");
        assert!(folder.exists());
        assert!(claim_path.exists());
        assert!(metadata_path.exists());
        fs::remove_dir_all(folder).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn busy_removal_rollback_does_not_abandon_terminal_publication() {
        let scope = place::new_id();
        let id = "terminal-rollback";
        let (holder, folder, file, _listener) = finished_holder(&scope, id);
        let claim_path = place::claim(&folder, &file);
        let metadata_path = place::metadata(&folder, &file);
        fs::write(
            &metadata_path,
            json!({"id": id, "scope": scope, "fileId": file, "holder": std::process::id(), "state": "running", "endedAt": null})
                .to_string(),
        )
        .unwrap();
        {
            let mut state = holder.state.lock().unwrap();
            state.job["state"] = json!("running");
            state.job["endedAt"] = json!(now());
            state.sending = 1;
        }
        let removing = {
            let holder = holder.clone();
            thread::spawn(move || holder.remove_within(Duration::from_millis(50)))
        };
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            if holder.state.lock().unwrap().closing {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "removal did not commit to closing"
            );
            thread::yield_now();
        }
        fs::remove_file(&claim_path).unwrap();
        let temporary = OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .open(&claim_path)
            .unwrap();
        temporary.try_lock().unwrap();
        let finishing = {
            let holder = holder.clone();
            thread::spawn(move || holder.finish("exited", None, None))
        };
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            let closing = holder.state.lock().unwrap().closing;
            if closing && holder.claim_retries.load(Ordering::SeqCst) > 0 {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "finish did not retry the contended claim while closing"
            );
            thread::yield_now();
        }
        {
            let mut state = holder.state.lock().unwrap();
            state.sending = 0;
        }
        holder.changed.notify_all();
        let error = removing.join().unwrap().unwrap_err();
        assert_eq!(error.code, "EBUSY");
        assert!(!holder.state.lock().unwrap().closing);
        assert!(!holder.relinquished.load(Ordering::SeqCst));
        assert!(folder.exists());
        assert_eq!(
            jobs::metadata(&folder, &file).unwrap().unwrap()["state"],
            "running"
        );
        drop(temporary);
        finishing.join().unwrap();
        let saved = jobs::metadata(&folder, &file).unwrap().unwrap();
        assert_eq!(saved["state"], "exited");
        assert!(saved["endedAt"].is_u64());
        fs::remove_dir_all(folder).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn socket_repair_continues_after_busy_removal_rolls_back() {
        let scope = place::new_id();
        let id = "repair-rollback";
        let (holder, folder, file, mut listener) = finished_holder(&scope, id);
        let claim_path = place::claim(&folder, &file);
        let metadata_path = place::metadata(&folder, &file);
        let socket_path = folder.join(format!("{file}.sock"));
        holder.state.lock().unwrap().sending = 1;
        let removing = {
            let holder = holder.clone();
            thread::spawn(move || holder.remove_within(Duration::from_millis(50)))
        };
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            if holder.state.lock().unwrap().closing {
                break;
            }
            assert!(Instant::now() < deadline, "removal did not start");
            thread::yield_now();
        }
        fs::remove_file(&socket_path).unwrap();
        fs::remove_file(&metadata_path).unwrap();
        fs::remove_file(&claim_path).unwrap();
        let temporary = OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .open(&claim_path)
            .unwrap();
        temporary.try_lock().unwrap();
        // Repair skips provisional closing instead of exiting serve.
        assert!(repair_job_socket(&holder, &mut listener));
        assert!(!listener.in_place(&folder, &file));
        assert!(!metadata_path.exists());
        {
            let mut state = holder.state.lock().unwrap();
            state.sending = 0;
        }
        holder.changed.notify_all();
        let error = removing.join().unwrap().unwrap_err();
        assert_eq!(error.code, "EBUSY");
        assert!(!holder.state.lock().unwrap().closing);
        assert!(!holder.relinquished.load(Ordering::SeqCst));
        drop(temporary);
        // Once removal rolls back, the same serve loop repairs the listener and metadata.
        let deadline = Instant::now() + Duration::from_secs(5);
        while !listener.in_place(&folder, &file) {
            assert!(repair_job_socket(&holder, &mut listener));
            assert!(
                Instant::now() < deadline,
                "socket was not repaired after removal rolled back"
            );
            thread::sleep(Duration::from_millis(1));
        }
        assert!(listener.in_place(&folder, &file));
        assert!(metadata_path.exists());
        assert!(matches!(holder.ensure_claim(), ClaimState::Owned));
        fs::remove_dir_all(folder).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn committed_removal_cannot_be_resurrected_by_terminal_publication() {
        let scope = place::new_id();
        let id = "no-resurrect";
        let (holder, folder, file, _listener) = finished_holder(&scope, id);
        let claim_path = place::claim(&folder, &file);
        let metadata_path = place::metadata(&folder, &file);
        let draft_path = place::metadata_draft(&folder, &file);
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        *holder.finish_hook.lock().unwrap() = Some(FinishHook {
            entered: entered_tx,
            release: release_rx,
        });
        let (reached_tx, reached_rx) = mpsc::channel();
        *holder.remove_commit_hook.lock().unwrap() = Some(reached_tx);
        let finishing = {
            let holder = holder.clone();
            thread::spawn(move || holder.finish("exited", None, None))
        };
        entered_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("finish did not reach publication hook");
        let (done_tx, done_rx) = mpsc::channel();
        let removing = {
            let holder = holder.clone();
            thread::spawn(move || {
                let result = holder.remove();
                let _ = done_tx.send(());
                result
            })
        };
        reached_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("removal did not reach the commit boundary");
        let completed_while_paused =
            matches!(done_rx.recv_timeout(Duration::from_millis(100)), Ok(()));
        let _ = release_tx.send(());
        finishing.join().unwrap();
        removing.join().unwrap().unwrap();
        assert!(
            !completed_while_paused,
            "removal completed while publication held state"
        );
        assert!(holder.relinquished.load(Ordering::SeqCst));
        assert!(!folder.exists());
        assert!(!metadata_path.exists());
        assert!(!draft_path.exists());
        assert!(!claim_path.exists());
        assert!(matches!(holder.ensure_claim(), ClaimState::Lost));
        assert!(!folder.exists());
        {
            let state = holder.state.lock().unwrap();
            assert_eq!(state.job["state"], "exited");
            assert!(state.job["error"].is_null());
        }
    }

    #[cfg(unix)]
    #[test]
    fn removal_leaves_a_replacement_holders_record() {
        let scope = place::new_id();
        let (holder, folder, file, _listener) = finished_holder(&scope, "replaced");
        let claim_path = place::claim(&folder, &file);
        let metadata_path = place::metadata(&folder, &file);
        fs::remove_file(&claim_path).unwrap();
        let replacement = OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .open(&claim_path)
            .unwrap();
        replacement.try_lock().unwrap();
        let record = json!({"id": "replaced", "scope": scope, "fileId": file, "holder": 987654, "state": "running"})
            .to_string();
        fs::write(&metadata_path, &record).unwrap();
        holder.remove().unwrap();
        assert!(folder.exists());
        assert!(claim_path.exists());
        assert_eq!(fs::read_to_string(&metadata_path).unwrap(), record);
        drop(replacement);
        fs::remove_dir_all(folder).unwrap();
    }

    #[cfg(unix)]
    fn dead_pid() -> u32 {
        let mut child = {
            let _spawn = sys::spawn_guard();
            std::process::Command::new("sh")
                .args(["-c", "exit 0"])
                .spawn()
                .unwrap()
        };
        child.wait().unwrap();
        child.id()
    }

    #[cfg(unix)]
    #[test]
    fn reclaim_rejects_a_dead_foreign_holder_record() {
        let scope = place::new_id();
        let id = "dead-replacement";
        let (holder, folder, file, listener) = finished_holder(&scope, id);
        let claim_path = place::claim(&folder, &file);
        let metadata_path = place::metadata(&folder, &file);
        fs::remove_file(&claim_path).unwrap();
        let dead_pid = dead_pid();
        fs::write(&claim_path, format!("{dead_pid}\n")).unwrap();
        let record = json!({
            "id": id,
            "scope": scope,
            "fileId": file,
            "holder": dead_pid,
            "state": "running",
            "endedAt": null
        })
        .to_string();
        fs::write(&metadata_path, &record).unwrap();
        holder.finish("exited", None, None);
        holder.remove().unwrap();
        assert!(folder.exists());
        assert_eq!(fs::read_to_string(&metadata_path).unwrap(), record);
        assert_eq!(
            fs::read_to_string(&claim_path).unwrap(),
            format!("{dead_pid}\n")
        );
        assert!(listener.in_place(&folder, &file));
        // A fresh holder can still recover the dead replacement's record.
        assert!(jobs::claim(&folder, &file).unwrap().is_some());
        fs::remove_dir_all(folder).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_foreign_holder_permanently_relinquishes_repair() {
        let scope = place::new_id();
        let id = "relinquished";
        let (holder, folder, file, listener) = finished_holder(&scope, id);
        let claim_path = place::claim(&folder, &file);
        let metadata_path = place::metadata(&folder, &file);
        fs::remove_file(&claim_path).unwrap();
        let dead_pid = dead_pid();
        let replacement = OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .open(&claim_path)
            .unwrap();
        replacement.try_lock().unwrap();
        fs::write(
            &metadata_path,
            json!({"id": id, "scope": scope, "fileId": file, "holder": dead_pid, "state": "running"})
                .to_string(),
        )
        .unwrap();
        // A repair cycle observes the foreign holder and relinquishes its claim for good.
        assert!(matches!(holder.ensure_claim(), ClaimState::Lost));
        // B finishes or is cancelled and removed while A stays alive.
        place::remove(&folder, &file);
        drop(replacement);
        assert!(!folder.exists());
        // A's next repair cycle, persistence, and removal do not resurrect its record.
        assert!(matches!(holder.ensure_claim(), ClaimState::Lost));
        {
            let state = holder.state.lock().unwrap();
            assert!(holder.persist(&state).is_err());
        }
        assert!(!folder.exists());
        assert!(!claim_path.exists());
        assert!(!metadata_path.exists());
        holder.remove().unwrap();
        assert!(!folder.exists());
        assert!(!listener.in_place(&folder, &file));
    }

    #[cfg(unix)]
    #[test]
    fn temporary_claim_lock_contention_does_not_relinquish_repair() {
        let scope = place::new_id();
        let id = "contended";
        let (holder, folder, file, _listener) = finished_holder(&scope, id);
        let claim_path = place::claim(&folder, &file);
        fs::remove_file(&claim_path).unwrap();
        let temporary = OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .open(&claim_path)
            .unwrap();
        temporary.try_lock().unwrap();
        // The claim is briefly locked while the record still names this holder: retry, do not relinquish.
        assert!(matches!(holder.ensure_claim(), ClaimState::Retry));
        assert!(!holder.relinquished.load(Ordering::SeqCst));
        drop(temporary);
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            match holder.ensure_claim() {
                ClaimState::Owned => break,
                ClaimState::Error(error) => panic!("claim I/O error: {}", error.message),
                ClaimState::Retry => {
                    assert!(
                        Instant::now() < deadline,
                        "claim was not repaired after temporary contention cleared"
                    );
                    thread::sleep(Duration::from_millis(5));
                }
                ClaimState::Lost => panic!("temporary contention relinquished the claim"),
            }
        }
        assert!(holder.owns_claim());
        fs::remove_dir_all(folder).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn terminal_publication_retries_a_temporary_claim_lock() {
        let scope = place::new_id();
        let id = "terminal-contended";
        let (holder, folder, file, _listener) = finished_holder(&scope, id);
        let claim_path = place::claim(&folder, &file);
        let metadata_path = place::metadata(&folder, &file);
        fs::remove_file(&claim_path).unwrap();
        fs::write(
            &metadata_path,
            json!({"id": id, "scope": scope, "fileId": file, "holder": std::process::id(), "state": "running", "endedAt": null})
                .to_string(),
        )
        .unwrap();
        let temporary = OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .open(&claim_path)
            .unwrap();
        temporary.try_lock().unwrap();
        let release = thread::spawn(move || {
            thread::sleep(Duration::from_millis(100));
            drop(temporary);
        });
        holder.finish("exited", None, None);
        release.join().unwrap();
        let saved = jobs::metadata(&folder, &file).unwrap().unwrap();
        assert_eq!(saved["state"], "exited");
        assert!(saved["endedAt"].is_u64());
        assert!(holder.owns_claim());
        fs::remove_dir_all(folder).unwrap();
    }

    #[cfg(unix)]
    #[test]
    #[ignore = "subprocess helper for the clean-exit claim lock regression"]
    fn clean_exit_wait_for_stop() {
        let Some(stop) = std::env::var_os("PI_ENV_TEST_STOP") else {
            return;
        };
        if let Some(ready) = std::env::var_os("PI_ENV_TEST_READY") {
            fs::write(ready, b"ready").unwrap();
        }
        let stop = PathBuf::from(stop);
        while !stop.exists() {
            thread::sleep(Duration::from_millis(5));
        }
    }

    #[cfg(unix)]
    #[test]
    fn clean_exit_retries_terminal_publication_while_the_claim_lock_is_held() {
        let scope = place::new_id();
        let id = "clean-exit";
        let folder = place::scope_folder(&scope, true).unwrap().unwrap();
        let file = place::job_file_id(&scope, id);
        let claim = jobs::claim(&folder, &file).unwrap().unwrap();
        let _listener = Listener::bind(&folder, &file, &scope).unwrap();
        let log_path = folder.join("job.log");
        let log_path_string = log_path.to_string_lossy().into_owned();
        let log = open_log(&log_path_string, LogMode::New).unwrap();
        let job = json!({
            "id": id,
            "scope": scope,
            "fileId": file,
            "holder": std::process::id(),
            "pid": null,
            "state": "starting",
            "startedAt": now(),
            "endedAt": null,
            "end": 0,
            "logPath": log_path_string,
            "exitCode": null,
            "signal": null,
            "error": null
        });
        fs::write(place::metadata(&folder, &file), job.to_string()).unwrap();
        let (events, messages) = mpsc::channel();
        let holder = Arc::new(Holder {
            folder: folder.clone(),
            file: file.clone(),
            scope: scope.clone(),
            claim: Mutex::new(claim),
            relinquished: AtomicBool::new(false),
            log_path: log_path_string,
            log: Some(Mutex::new(log)),
            state: Mutex::new(State {
                job,
                sending: 0,
                closing: false,
            }),
            changed: Condvar::new(),
            events,
            claim_retries: AtomicUsize::new(0),
            finish_hook: Mutex::new(None),
            remove_commit_hook: Mutex::new(None),
        });
        let stop = folder.join("stop");
        let ready = folder.join("ready");
        let executable = std::env::current_exe().unwrap();
        let request = jobs::validate(&json!({
            "op": "jobStart",
            "id": id,
            "scope": scope,
            "cwd": folder.to_string_lossy(),
            "logPath": log_path.to_string_lossy(),
            "argv": [executable.to_string_lossy(), "--ignored", "clean_exit_wait_for_stop"],
            "env": {
                "PI_ENV_TEST_STOP": stop.to_string_lossy(),
                "PI_ENV_TEST_READY": ready.to_string_lossy(),
            }
        }))
        .unwrap();
        let running = launch(&holder, request).unwrap();
        for _ in 0..500 {
            if ready.exists() {
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }
        assert!(ready.exists(), "clean-exit helper did not start");
        let claim_path = place::claim(&folder, &file);
        fs::remove_file(&claim_path).unwrap();
        let temporary = OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .open(&claim_path)
            .unwrap();
        temporary.try_lock().unwrap();
        let collecting = {
            let holder = holder.clone();
            thread::spawn(move || collect(&holder, running, messages))
        };
        let (seen_tx, seen_rx) = mpsc::channel();
        let waiter = {
            let holder = holder.clone();
            thread::spawn(move || {
                let state = holder.state.lock().unwrap();
                let state = holder.changed.wait_while(state, |s| !s.ended()).unwrap();
                let job = state.job.clone();
                drop(state);
                let _ = seen_tx.send(job);
            })
        };
        fs::write(&stop, b"go").unwrap();
        let observed = seen_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("a status waiter stayed blocked by the temporary claim lock");
        assert_eq!(observed["state"], "exited");
        let readable = Instant::now() + Duration::from_secs(5);
        while holder.state.try_lock().is_err() {
            assert!(
                Instant::now() < readable,
                "status readers stayed blocked by the temporary claim lock"
            );
            thread::sleep(Duration::from_millis(1));
        }
        let unpublished = jobs::metadata(&folder, &file).unwrap().unwrap();
        assert_eq!(unpublished["state"], "running");
        drop(temporary);
        collecting.join().unwrap();
        waiter.join().unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let saved = jobs::metadata(&folder, &file).unwrap().unwrap();
            if saved["state"] == "exited" {
                assert_eq!(saved["exitCode"], 0);
                assert!(saved["error"].is_null());
                break;
            }
            assert!(
                Instant::now() < deadline,
                "terminal metadata was not published after the temporary claim lock released"
            );
            thread::sleep(Duration::from_millis(5));
        }
        assert!(holder.owns_claim());
        fs::remove_dir_all(folder).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn dropping_a_claim_unlocks_it_while_a_fork_still_holds_the_file() {
        let scope = place::new_id();
        let folder = place::scope_folder(&scope, true).unwrap().unwrap();
        let file = place::job_file_id(&scope, "test");
        let claim = jobs::claim(&folder, &file).unwrap().unwrap();
        // Like a child between fork and exec, this duplicate shares the open file description.
        let inherited = claim.try_clone().unwrap();
        assert!(jobs::claim(&folder, &file).unwrap().is_none());
        drop(claim);
        let reclaimed = jobs::claim(&folder, &file).unwrap();
        drop(inherited);
        fs::remove_dir_all(folder).unwrap();
        assert!(reclaimed.is_some());
    }

    #[cfg(unix)]
    #[test]
    fn recovery_cannot_claim_a_live_holder_while_its_socket_is_missing() {
        let scope = place::new_id();
        let folder = place::scope_folder(&scope, true).unwrap().unwrap();
        let file = place::job_file_id(&scope, "test");
        let pid = std::process::id();
        let stamp = sys::process_stamp(pid).unwrap();
        let claim = |stamp| {
            let meta = json!({"holder": pid, "holderStamp": stamp});
            fs::write(place::metadata(&folder, &file), meta.to_string()).unwrap();
            jobs::claim(&folder, &file).unwrap().is_some()
        };
        assert!(!claim(stamp));
        assert!(claim(stamp - 1));
        // Legacy records have only a PID. It can belong to an unrelated process after a restart.
        fs::write(
            place::metadata(&folder, &file),
            json!({"holder": pid}).to_string(),
        )
        .unwrap();
        let can_recover = jobs::claim(&folder, &file).unwrap().is_some();
        let _listener = Listener::bind(&folder, &file, &scope).unwrap();
        assert!(jobs::claim(&folder, &file).unwrap().is_none());
        fs::remove_dir_all(folder).unwrap();
        assert!(can_recover);
    }

    #[cfg(unix)]
    #[test]
    fn metadata_failure_preserves_the_callers_log() {
        let scope = place::new_id();
        let folder = place::scope_folder(&scope, true).unwrap().unwrap();
        let file = place::job_file_id(&scope, "test");
        let log = folder.join("previous.log");
        fs::write(&log, b"previous output").unwrap();
        // Force the initial record write to fail before any user process can start.
        fs::create_dir(place::metadata_draft(&folder, &file)).unwrap();
        let request = json!({"op":"jobStart","id":"test","scope":scope,"cwd":folder,"command":"true","logPath":log});
        let error = run(folder.clone(), &file, request).unwrap_err();
        let contents = fs::read(&log).unwrap();
        fs::remove_dir_all(folder).unwrap();
        assert_eq!(error.code, "spawn_error");
        assert_eq!(contents, b"previous output");
    }

    #[cfg(unix)]
    #[test]
    fn the_command_cannot_run_if_recording_its_pid_fails() {
        let prefix = std::env::temp_dir().join("pi-job-uncommitted-");
        let folder = sys::mkdtemp(&prefix.to_string_lossy()).unwrap();
        let launch = Launch {
            cwd: &folder,
            env: &Default::default(),
            inherit_env: true,
        };
        let result = sys::spawn_merged(
            "sh",
            &["-c".into(), "touch ran".into()],
            &launch,
            Input::Null,
            |pid| {
                assert!(sys::process_stamp(pid).is_some());
                Err(io::Error::other("metadata write failed"))
            },
        );
        let error = result.err().unwrap();
        assert_eq!(error.to_string(), "metadata write failed");
        assert!(!std::path::Path::new(&folder).join("ran").exists());
        fs::remove_dir(folder).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn slow_log_write_does_not_discard_buffered_bytes_after_exit() {
        let (read, mut write) = sys::pipe().unwrap();
        write.write_all(b"first").unwrap();
        let exited = AtomicBool::new(false);
        let mut output = Vec::new();
        let mut writer = Some(write);
        sys::drain_pipe(read, &AtomicBool::new(false), &exited, |data| {
            output.extend_from_slice(data);
            if let Some(mut write) = writer.take() {
                write.write_all(b"last").unwrap();
                drop(write);
                exited.store(true, Ordering::SeqCst);
                // Model a filesystem write outlasting an entire idle interval.
                thread::sleep(Duration::from_millis(150));
            }
            true
        });
        assert_eq!(output, b"firstlast");
    }

    #[cfg(unix)]
    #[test]
    fn orphan_cleanup_reaches_the_session_after_its_leader_is_reaped() {
        let cwd = sys::tmpdir();
        let launch = Launch {
            cwd: &cwd,
            env: &Default::default(),
            inherit_env: true,
        };
        let mut stamp = None;
        let (mut child, _, mut pipe) = sys::spawn_merged(
            "sh",
            &["-c".into(), "sleep 10 & echo ready".into()],
            &launch,
            Input::Null,
            |pid| {
                stamp = sys::process_stamp(pid);
                Ok(())
            },
        )
        .unwrap();
        let pid = child.id();
        assert!(child.wait().unwrap().success());
        let mut data = [0; 6];
        io::Read::read_exact(&mut pipe, &mut data).unwrap();
        assert_eq!(&data, b"ready\n");
        sys::end_orphan(pid, stamp.unwrap());
        let start = Instant::now();
        assert_eq!(io::Read::read(&mut pipe, &mut data).unwrap(), 0);
        assert!(start.elapsed() < Duration::from_secs(5));
    }

    #[cfg(unix)]
    #[test]
    fn fresh_serve_spawn_failure_cleans_up_holder_files() {
        let scope = place::new_id();
        let id = "serve-spawn-fail";
        let folder = place::scope_folder(&scope, true).unwrap().unwrap();
        let file = place::job_file_id(&scope, id);
        let log = folder.join("job.log");
        let request = json!({
            "op": "jobStart",
            "id": id,
            "scope": scope,
            "cwd": folder,
            "command": "true",
            "logPath": log
        });
        let err = run_with_serve_spawner(folder.clone(), &file, request, |_| {
            Err(io::Error::other("simulated serve spawn failure"))
        })
        .unwrap_err();
        assert_eq!(err.code, "spawn_error");
        assert!(!place::claim(&folder, &file).exists());
        assert!(!place::metadata(&folder, &file).exists());
        assert!(!folder.join(format!("{file}.sock")).exists());
        let _ = fs::remove_dir_all(&folder);
    }

    #[cfg(unix)]
    #[test]
    fn linger_retries_contended_claim_without_holding_state_and_exits_when_lost() {
        let scope = place::new_id();
        let id = "linger-retry";
        let (holder, folder, file, _listener) = finished_holder(&scope, id);
        let claim_path = place::claim(&folder, &file);
        let metadata_path = place::metadata(&folder, &file);
        fs::remove_file(&claim_path).unwrap();
        let temporary = OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .open(&claim_path)
            .unwrap();
        temporary.try_lock().unwrap();

        let lingering = {
            let holder = holder.clone();
            thread::spawn(move || linger(&holder))
        };

        // `linger` retries shortly on `ClaimState::Retry` instead of sleeping 24h, without holding `holder.state`.
        let deadline = Instant::now() + Duration::from_secs(5);
        while holder.claim_retries.load(Ordering::SeqCst) < 2 {
            assert!(
                Instant::now() < deadline,
                "linger did not retry contended claim promptly"
            );
            // Locking `holder.state` stays responsive while linger retries `ensure_claim`.
            let _state = holder.state.lock().unwrap();
            drop(_state);
            thread::sleep(Duration::from_millis(5));
        }

        // Atomically replace metadata with a foreign holder so the next retry observes `ClaimState::Lost` and exits promptly.
        let draft_path = place::metadata_draft(&folder, &file);
        fs::write(
            &draft_path,
            json!({"id": id, "scope": scope, "fileId": file, "holder": 987_654, "state": "running"})
                .to_string(),
        )
        .unwrap();
        fs::rename(&draft_path, &metadata_path).unwrap();
        drop(temporary);

        let (done_tx, done_rx) = mpsc::channel();
        thread::spawn(move || {
            lingering.join().unwrap();
            let _ = done_tx.send(());
        });
        done_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("linger did not exit after claim became Lost");
        let _ = fs::remove_dir_all(&folder);
    }
}
