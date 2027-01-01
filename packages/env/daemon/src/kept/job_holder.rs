//! `pi-env hold-job`: one detached owner of a process group and its durable, byte-addressed output.

use super::{
    INFO_LIMIT, Listener, connect, detach_stdio, job_record, jobs, place, prepare_holder,
    remove_address,
};
use crate::errors::Failure;
use crate::exec::{self, Ending, ExecRequest, Groups, Message, Registered};
use crate::sys::{self, Input, Launch};
use serde_json::{Value, json};
#[cfg(all(test, unix))]
use std::fs::OpenOptions;
use std::fs::{self, File};
use std::io::{self, Write};
use std::path::PathBuf;
#[cfg(test)]
use std::sync::atomic::AtomicUsize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

#[path = "job_holder_client.rs"]
mod client;

use client::connection;
use job_record::{LogMode, now, open as open_log, remaining};

const CHECK_INTERVAL: Duration = Duration::from_secs(5);
/// How long to wait before retrying a claim check whose ownership is still unresolved.
const CLAIM_RETRY: Duration = Duration::from_millis(10);
/// How long an explicit removal retries a transiently busy claim before returning EBUSY.
const CLAIM_RETRY_BUDGET: Duration = Duration::from_secs(5);

struct State {
    job: Value,
    sending: usize,
    connections: usize,
    delivery: Delivery,
    closing: bool,
}

#[derive(PartialEq, Eq)]
enum Delivery {
    Serving,
    PendingPublication,
    Draining,
}

impl State {
    fn ended(&self) -> bool {
        !self.job["endedAt"].is_null()
    }
    fn end(&self) -> Result<u64, Failure> {
        job_record::end(&self.job)
    }
    fn ended_at(&self) -> Result<u64, Failure> {
        self.job["endedAt"]
            .as_u64()
            .ok_or_else(|| Failure::new("EIO", "invalid job end time"))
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

// The collector must wake even if the log reader unwinds before producing a result.
struct LogReaderDone<'a>(&'a Sender<Message>);

impl Drop for LogReaderDone<'_> {
    fn drop(&mut self) {
        let _ = self.0.send(Message::Eof(0));
    }
}

fn join_log_reader(reader: thread::JoinHandle<io::Result<()>>) -> io::Result<()> {
    reader
        .join()
        .map_err(|_| io::Error::other("job log reader panicked"))?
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

fn run(folder: PathBuf, file: &str, json: Value) -> Result<(), Failure> {
    run_with_serve_spawner(folder, file, json, |task| {
        thread::Builder::new().spawn(task)
    })
}

fn run_with_serve_spawner(
    folder: PathBuf,
    file: &str,
    json: Value,
    spawn_serve: impl FnOnce(Box<dyn FnOnce() + Send>) -> io::Result<thread::JoinHandle<()>>,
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
    let mut log_stamp = Value::Null;
    let (job, request) = match (jobs::metadata(&folder, file)?, request) {
        (Some(old), Some(_)) => {
            job_record::check(&old, scope, id, file)?;
            report(json!({"existing":true}));
            return Ok(());
        }
        // An already running older daemon can exec the new binary during an upgrade.
        (Some(mut old), None) => {
            job_record::check(&old, scope, id, file)?;
            if job_record::active(&old) {
                job_record::interrupt(&mut old);
            }
            log_stamp = old["logStamp"].take();
            (job_record::descriptor(old), None)
        }
        (None, None) => {
            place::remove(&folder, file);
            return Err(jobs::unknown());
        }
        (None, Some(request)) => (
            json!({"id":id,"tag":json["tag"],"pid":null,"state":"starting","startedAt":now(),"endedAt":null,"end":0,"logPath":json["logPath"],"exitCode":null,"signal":null,"error":null}),
            Some(request),
        ),
    };
    let fresh = request.is_some();
    if job_record::expired(&job, now()) {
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
            connections: 0,
            delivery: Delivery::Serving,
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
        folder
            .parent()
            .ok_or_else(|| io::Error::other("kept job folder has no parent"))
            .and_then(File::open)
            .and_then(|parent| parent.sync_all())
            .map_err(|e| cleanup(failed(e)))?;
        holder
            .persist(&holder.state.lock().unwrap())
            .map_err(|e| cleanup(failed(e)))?;
        LogMode::New
    } else {
        LogMode::Finished
    };
    match open_log(&holder.log_path, mode) {
        Ok(log)
            if log_stamp.is_null()
                || log
                    .metadata()
                    .is_ok_and(|meta| job_record::stamp(&log, &meta) == log_stamp) =>
        {
            holder.log = Some(Mutex::new(log));
        }
        // No command was attempted. Let the caller fix the path and retry without leaving a detached holder.
        // Once we call launch, its failed commands still have the normal inspection and idempotency contract.
        Err(e) if fresh => return Err(cleanup(failed(e))),
        _ => {}
    }
    if !fresh {
        let mut meta = holder.state.lock().unwrap().job.clone();
        if !log_stamp.is_null() {
            meta["logStamp"] = log_stamp;
        }
        holder.write_metadata(meta).map_err(failed)?;
    }
    let holder = Arc::new(holder);
    let serving = holder.clone();
    let stop = Arc::new(AtomicBool::new(false));
    let stopping = stop.clone();
    let server = spawn_serve(Box::new(move || serve(&serving, listener, &stopping)))
        .map_err(|e| cleanup(failed(e)))?;
    if let Some(request) = request {
        match launch(&holder, request) {
            Ok(running) => {
                report(json!({"pid":holder.state.lock().unwrap().job["pid"]}));
                collect(&holder, running, messages);
            }
            Err(error) => {
                holder.finish("failed", None, Some(error.message.clone()));
                report(json!({"error":Failure::new("spawn_error",error.message).to_json()}));
            }
        }
    } else {
        report(json!({"existing":true}));
    }
    drop(json);
    linger(&holder)?;
    let mut state = holder.state.lock().unwrap();
    state.delivery = Delivery::Draining;
    // Prioritize complete delivery, with the original lifetime bounding an abandoned terminal stream.
    let drain = remaining(state.ended_at()?, now()).max(INFO_LIMIT);
    drop(
        holder
            .changed
            .wait_timeout_while(state, drain, |s| s.connections != 0)
            .unwrap(),
    );
    stop.store(true, Ordering::SeqCst);
    // Wake a blocked accept. If a cleaner removed the address, the current accept deadline wakes it instead.
    let _ = connect(&holder.folder, &holder.file);
    let _ = server.join();
    if holder.owns_claim() {
        remove_address(&holder.folder, &holder.file);
    }
    Ok(())
}

fn linger(holder: &Holder) -> Result<(), Failure> {
    loop {
        let state = holder.state.lock().unwrap();
        if state.delivery == Delivery::Draining || holder.relinquished.load(Ordering::SeqCst) {
            return Ok(());
        }
        if state.closing {
            // An explicit removal owns the holder unless a busy claim rolls it back; wait for it to resolve.
            let state = holder
                .changed
                .wait_while(state, |s| {
                    s.closing && !holder.relinquished.load(Ordering::SeqCst)
                })
                .unwrap();
            drop(state);
            continue;
        }
        let ended_at = state.ended_at()?;
        drop(state);
        match holder.ensure_claim() {
            ClaimState::Lost => return Ok(()),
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
            let state = holder
                .changed
                .wait_while(state, |s| {
                    s.closing && !holder.relinquished.load(Ordering::SeqCst)
                })
                .unwrap();
            drop(state);
            continue;
        }
        let linger = remaining(state.ended_at()?, now());
        let (state, _) = holder
            .changed
            .wait_timeout_while(state, linger, |s| {
                !s.closing && s.delivery != Delivery::Draining
            })
            .unwrap();
        if state.delivery == Delivery::Draining {
            return Ok(());
        }
        if state.closing {
            let state = holder
                .changed
                .wait_while(state, |s| {
                    s.closing && !holder.relinquished.load(Ordering::SeqCst)
                })
                .unwrap();
            drop(state);
            continue;
        }
        let budget = if remaining(state.ended_at()?, now()).is_zero() {
            Duration::ZERO
        } else {
            CLAIM_RETRY_BUDGET
        };
        drop(state);
        if holder.remove_within(budget).is_err() && holder.state.lock().unwrap().closing {
            continue;
        }
        return Ok(());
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
        let _notify = LogReaderDone(&reading.events);
        let mut result = Ok(());
        sys::drain_pipe(pipe, &stopped, &done, |bytes| {
            result = reading.write(bytes);
            result.is_ok()
        });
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
                    && let Err(e) = join_log_reader(reader)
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
        && let Err(e) = join_log_reader(reader)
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
                    self.changed.notify_all();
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
                u32::try_from(pid)
                    .ok()
                    .and_then(sys::process_stamp)
                    .ok_or_else(|| io::Error::other("cannot identify job leader"))?
            );
        }
        if let Some(log) = &self.log {
            let log = log.lock().unwrap();
            if meta["endedAt"].is_null() {
                meta["logIdentity"] = job_record::identity(&log, &log.metadata()?);
            } else if meta["logStamp"].is_null() {
                meta["logStamp"] = job_record::stamp(&log, &log.metadata()?);
            }
        }
        job_record::write(&self.folder, &self.file, &meta, || {
            #[cfg(test)]
            {
                let hook = self.finish_hook.lock().unwrap().take();
                if let Some(hook) = hook {
                    let _ = hook.entered.send(());
                    let _ = hook.release.recv();
                }
            }
        })
    }

    fn write(&self, bytes: &[u8]) -> io::Result<()> {
        {
            let mut log = self
                .log
                .as_ref()
                .ok_or_else(|| io::Error::other("job log is missing"))?
                .lock()
                .unwrap();
            #[cfg(windows)]
            {
                // Windows seek_read also moves the shared file pointer.
                use std::io::{Seek, SeekFrom};
                log.seek(SeekFrom::End(0))?;
            }
            log.write_all(bytes)?;
        }
        let mut state = self.state.lock().unwrap();
        let end = state
            .end()
            .map_err(|error| io::Error::other(error.message))?;
        state.job["end"] = json!(end + bytes.len() as u64);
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
                state.delivery = Delivery::PendingPublication;
                terminal = true;
            } else if state.delivery == Delivery::Draining {
                break;
            }
            match outcome {
                ClaimState::Owned => {
                    let unpublished = self.relinquished.load(Ordering::SeqCst)
                        || remaining(ended_at, now()).is_zero()
                        || !self.owns_claim();
                    if !unpublished {
                        match self.write_metadata(state.job.clone()) {
                            Ok(()) => state.delivery = Delivery::Draining,
                            Err(e) if !self.relinquished.load(Ordering::SeqCst) => {
                                state.job["state"] = json!("failed");
                                state.job["error"] = json!(e.to_string());
                            }
                            Err(_) => (),
                        }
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
        let count = job_record::count(offset, end, length)?;
        if count == 0 {
            return Ok(Vec::new());
        }
        let file = self
            .log
            .as_ref()
            .ok_or_else(|| Failure::new("ENOENT", "job log is missing"))?
            .lock()
            .unwrap();
        job_record::read(&file, &self.log_path, offset, count)
    }
}

fn serve(holder: &Arc<Holder>, mut listener: Listener, stop: &AtomicBool) {
    let finished = |state: &State| {
        stop.load(Ordering::SeqCst)
            || holder.relinquished.load(Ordering::SeqCst)
            || (state.delivery == Delivery::Draining && state.connections == 0)
    };
    let mut checked = Instant::now();
    loop {
        let state = holder.state.lock().unwrap();
        if finished(&state) {
            return;
        }
        let timeout = CHECK_INTERVAL.saturating_sub(checked.elapsed());
        drop(state);
        match listener.accept(Some(timeout)) {
            Ok(Some(mut stream)) => {
                let mut state = holder.state.lock().unwrap();
                if finished(&state) {
                    return;
                }
                if stream.set_read_timeout(Some(INFO_LIMIT)).is_ok() {
                    state.connections += 1;
                    let pending = PendingConnection(holder.clone());
                    drop(state);
                    let _ = thread::Builder::new().spawn(move || pending.serve(stream));
                }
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

struct PendingConnection(Arc<Holder>);

impl PendingConnection {
    fn serve(self, stream: super::Stream) {
        connection(&self.0, stream);
    }
}

impl Drop for PendingConnection {
    fn drop(&mut self) {
        self.0.state.lock().unwrap().connections -= 1;
        self.0.changed.notify_all();
    }
}

/// Keep the job socket and metadata in place. Provisional removal closing skips repair rather than stopping serve;
/// only a permanently relinquished holder returns false.
fn repair_job_socket(holder: &Holder, listener: &mut Listener) -> bool {
    let listening = listener.in_place(&holder.folder, &holder.file);
    // Hold the same lock as removal through repair and publication so a close cannot resurrect the job.
    let mut state = holder.state.lock().unwrap();
    if state.closing {
        return !holder.relinquished.load(Ordering::SeqCst);
    }
    if state.delivery == Delivery::Draining && state.connections == 0 {
        return false;
    }
    let recorded = place::metadata(&holder.folder, &holder.file).exists();
    if listening && recorded && state.delivery != Delivery::PendingPublication {
        return true;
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
    if (!recorded || state.delivery == Delivery::PendingPublication)
        && holder.persist(&state).is_ok()
        && state.delivery == Delivery::PendingPublication
    {
        state.delivery = Delivery::Draining;
        holder.changed.notify_all();
    }
    true
}

#[cfg(test)]
#[path = "job_holder_tests.rs"]
mod tests;
