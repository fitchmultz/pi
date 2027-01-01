//! pi-env: a small daemon that gives a Pi Durable host an execution environment on this machine over stdin/stdout
//! (docs/protocol.md). Started as `pi-env serve --token <hex>`, usually through `ssh`; `pi-env agent` serves the same
//! sessions through a Radius relay instead (docs/agent.md), and `pi-env http` makes HTTP requests from this machine
//! (docs/http.md).

mod agent;
mod decode;
mod errors;
mod exec;
mod file_wait;
mod frame;
mod fs;
mod http;
mod http1;
mod input;
mod kept;
mod link;
mod list;
mod net;
mod output;
mod paths;
mod process;
mod pty;
mod scan;
mod search;
mod staged;
mod sys;
mod watch;
mod window;

use errors::Failure;
use exec::Control;
use frame::{CANCEL, ERROR, Frame, REQUEST, RESULT};
use output::Output;
use serde_json::{Value, json};
use staged::StagedWrite;
use std::collections::{HashMap, VecDeque};
use std::env;
use std::fs::{File, ReadDir};
use std::io::{self, Read, Write};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::thread;

const PROTOCOL: u64 = 1;
/// Operations added after protocol 1's first release; clients check `hello.features` before using them. `pty` marks
/// terminals on every system (Windows' daemons before it answered `pty` with `ENOTSUP`), `keptPty` kept terminals
/// (Windows' daemons before it had none), `stagedWrite` `write`'s `stage` with `stageChunk` and `commit`.
const FEATURES: &[&str] = &[
    "listFiles",
    "process",
    "fsyncdir",
    "search",
    "pty",
    "keptPty",
    "keptJobs",
    "stagedWrite",
    "execStdin",
    "inputAck",
];
/// The npm package version this daemon ships with (build.rs).
const VERSION: &str = env!("PI_ENV_VERSION");
const SCAN_CHUNK: usize = 64 * 1024;
/// Threads for file operations; commands run on their own threads.
const WORKERS: usize = 16;
/// Open handles per connection, beyond which opening fails with `EMFILE`.
const MAX_HANDLES: usize = 4096;
/// Replies with larger payloads queue behind command output instead of going first.
const CONTROL_PAYLOAD: usize = 64 * 1024;

struct FileHandle {
    file: File,
    path: String,
    stream: bool,
    /// A failed chunk write poisons a write handle, so later chunks cannot leave a gap.
    failed: AtomicBool,
    /// Chunk writes run one at a time in arrival order, though the client sends several at once.
    serial: Mutex<Serial>,
}

#[derive(Default)]
struct Serial {
    jobs: VecDeque<Job>,
    running: bool,
}

struct DirHandle {
    entries: ReadDir,
    path: String,
}

enum Handle {
    File(Arc<FileHandle>),
    Dir(Arc<Mutex<DirHandle>>),
    Search(Arc<search::Search>),
    Staged(Arc<StagedWrite>),
}

type Job = Box<dyn FnOnce() + Send>;

struct Server {
    output: Arc<Output>,
    /// The agent's port forwards: only sessions of `pi-env agent` have the `forwards` operations.
    forwards: Option<Arc<agent::Forwards>>,
    tmpdir: String,
    closed: AtomicBool,
    handles: Mutex<HashMap<u64, Handle>>,
    next_handle: AtomicU64,
    controls: Mutex<HashMap<u32, Arc<Control>>>,
    groups: exec::Groups,
    terminals: pty::Terminals,
    processes: process::Processes,
}

/// The answer to `hello`, in every mode: the machine, this binary and the operations `features` names.
fn hello(tmpdir: &str, features: &[&str]) -> Value {
    let mut hello = json!({
        "protocol": PROTOCOL,
        "version": VERSION,
        "os": env::consts::OS,
        "arch": env::consts::ARCH,
        "home": sys::home(),
        "separator": sys::PATH_SEPARATOR,
        "tmpdir": tmpdir,
        "cwd": sys::cwd(),
        "driveCwds": sys::drive_cwds(),
        "pid": std::process::id(),
        // How a client starts this binary's other modes (`pi-env http`); absent if the system cannot tell.
        "exe": env::current_exe().ok().map(|path| path.to_string_lossy().into_owned()),
        "features": features,
    });
    // Windows: where the user's local data is, which places Pi's folders there (docs/paths.md). Left out elsewhere and
    // when unset, as clients read an absent field.
    if let Some(data_home) = env::var("LOCALAPPDATA").ok().filter(|_| cfg!(windows)) {
        hello["dataHome"] = json!(data_home);
    }
    hello
}

fn field<'a>(json: &'a Value, key: &str) -> Result<&'a str, Failure> {
    json[key]
        .as_str()
        .ok_or_else(|| Failure::new("EINVAL", format!("missing field {key}")))
}

fn number(json: &Value, key: &str) -> Result<u64, Failure> {
    json[key]
        .as_u64()
        .ok_or_else(|| Failure::new("EINVAL", format!("missing or invalid field {key}")))
}

fn optional_number(json: &Value, key: &str) -> Result<Option<u64>, Failure> {
    match &json[key] {
        Value::Null => Ok(None),
        value => value
            .as_u64()
            .map(Some)
            .ok_or_else(|| Failure::new("EINVAL", format!("invalid field {key}"))),
    }
}

fn flag(json: &Value, key: &str) -> bool {
    json[key].as_bool().unwrap_or(false)
}

impl Server {
    fn file(&self, json: &Value) -> Result<Arc<FileHandle>, Failure> {
        match self.handles.lock().unwrap().get(&number(json, "handle")?) {
            Some(Handle::File(file)) => Ok(file.clone()),
            Some(_) => Err(Failure::new("EBADF", "not a file handle")),
            None => Err(Failure::new("EBADF", "unknown handle")),
        }
    }

    fn staged(&self, json: &Value) -> Result<Arc<StagedWrite>, Failure> {
        match self.handles.lock().unwrap().get(&number(json, "handle")?) {
            Some(Handle::Staged(staged)) => Ok(staged.clone()),
            Some(_) => Err(Failure::new("EBADF", "not a staged write handle")),
            None => Err(Failure::new("EBADF", "unknown handle")),
        }
    }

    fn insert(&self, handle: Handle) -> Result<u64, Failure> {
        let mut handles = self.handles.lock().unwrap();
        if self.closed.load(Ordering::SeqCst) {
            return Err(Failure::new("EBADF", "session closed"));
        }
        if handles.len() >= MAX_HANDLES {
            return Err(Failure::new("EMFILE", "EMFILE: too many open files"));
        }
        let id = self.next_handle.fetch_add(1, Ordering::Relaxed);
        handles.insert(id, handle);
        Ok(id)
    }

    /// Tear down the session: reject late handle inserts and drop open handles, terminals and processes outside their
    /// mutexes (closing a Windows console waits for its host to exit).
    fn close(&self) {
        let handles = {
            let mut handles = self.handles.lock().unwrap();
            self.closed.store(true, Ordering::SeqCst);
            std::mem::take(&mut *handles)
        };
        let terminals = {
            let mut terminals = self.terminals.lock().unwrap();
            std::mem::take(&mut *terminals)
        };
        let processes = {
            let mut processes = self.processes.lock().unwrap();
            std::mem::take(&mut *processes)
        };
        drop(handles);
        drop(terminals);
        drop(processes);
    }

    fn insert_file(&self, file: File, path: &str, stream: bool) -> Result<u64, Failure> {
        self.insert(Handle::File(Arc::new(FileHandle {
            file,
            path: path.to_string(),
            stream,
            failed: AtomicBool::new(false),
            serial: Mutex::new(Serial::default()),
        })))
    }

    fn dispatch(
        &self,
        id: u32,
        json: &Value,
        payload: Vec<u8>,
        control: &Control,
    ) -> Result<(Value, Vec<u8>), Failure> {
        if json.is_null() {
            return Err(Failure::new("EINVAL", "invalid JSON"));
        }
        let op = json["op"].as_str().unwrap_or_default();
        let plain = |value: Result<Value, Failure>| value.map(|value| (value, Vec::new()));
        match op {
            "hello" => plain(Ok(hello(
                &self.tmpdir,
                &match self.forwards {
                    Some(_) => [FEATURES, &["forwards"]].concat(),
                    None => FEATURES.to_vec(),
                },
            ))),
            "lstat" => plain(fs::lstat(field(json, "path")?)),
            "realpath" => plain(fs::realpath(field(json, "path")?)),
            "write" if flag(json, "stage") => {
                let path = field(json, "path")?;
                let parents = json["parents"].as_bool().unwrap_or(true);
                let staged = StagedWrite::new(path, parents, number(json, "size")?, &payload)?;
                plain(Ok(
                    json!({ "handle": self.insert(Handle::Staged(Arc::new(staged)))? }),
                ))
            }
            "write" => {
                let path = field(json, "path")?;
                let parents = json["parents"].as_bool().unwrap_or(true);
                let (file, stream) = fs::write(
                    path,
                    flag(json, "append"),
                    parents,
                    &payload,
                    &control.aborted,
                )?;
                if !flag(json, "keep") {
                    return plain(Ok(json!({})));
                }
                plain(Ok(
                    json!({ "handle": self.insert_file(file, path, stream)? }),
                ))
            }
            "writeChunk" => {
                let handle = self.file(json)?;
                if handle.failed.load(Ordering::SeqCst) {
                    return Err(Failure::new("EBADF", "an earlier write failed"));
                }
                fs::write_all(
                    &handle.file,
                    &handle.path,
                    handle.stream,
                    &payload,
                    &control.aborted,
                )
                .inspect_err(|_| {
                    handle.failed.store(true, Ordering::SeqCst);
                })?;
                plain(Ok(json!({})))
            }
            "stageChunk" => {
                let staged = self.staged(json)?;
                plain(
                    staged
                        .put(number(json, "offset")?, &payload)
                        .map(|()| json!({})),
                )
            }
            "commit" => {
                // Taken out under one lock, so a second commit cannot write again; a failed commit leaves nothing to
                // retry, as a failed `write` would.
                let id = number(json, "handle")?;
                let mut handles = self.handles.lock().unwrap();
                let staged = match handles.remove(&id) {
                    Some(Handle::Staged(staged)) => staged,
                    Some(other) => {
                        handles.insert(id, other);
                        return Err(Failure::new("EBADF", "not a staged write handle"));
                    }
                    None => return Err(Failure::new("EBADF", "unknown handle")),
                };
                drop(handles);
                plain(staged.commit(&control.aborted).map(|()| json!({})))
            }
            "truncate" => plain(fs::truncate(
                field(json, "path")?,
                number(json, "size")?,
                &control.aborted,
            )),
            "fsync" => plain(fs::fsync(field(json, "path")?, &control.aborted)),
            "fsyncdir" => plain(fs::fsync_dir(field(json, "path")?)),
            "rename" => plain(fs::rename(field(json, "path")?, field(json, "to")?)),
            "mkdir" => plain(fs::mkdir(field(json, "path")?, flag(json, "recursive"))),
            "rm" => plain(fs::rm(
                field(json, "path")?,
                flag(json, "recursive"),
                flag(json, "force"),
            )),
            "mkdtemp" => plain(fs::mkdtemp(field(json, "path")?)),
            "open" => {
                let path = field(json, "path")?;
                if json["mode"].as_str() == Some("read") {
                    // Node's `open(path, "r")`: any kind of file, blocking; reads report what the file is.
                    let file = fs::open(path, sys::OpenMode::Read, &control.aborted)?;
                    let (mut result, stream) = match file.metadata() {
                        Ok(metadata) => (
                            json!({ "stat": fs::info(path, &metadata) }),
                            fs::is_stream(&metadata),
                        ),
                        Err(error) => (
                            json!({ "statError": Failure::io(&error, "fstat", path).to_json() }),
                            true,
                        ),
                    };
                    file_wait::check(&control.aborted)
                        .map_err(|error| Failure::io(&error, "open", path))?;
                    result["handle"] = json!(self.insert_file(file, path, stream)?);
                    return plain(Ok(result));
                }
                let (file, info) = fs::open_reader(path, flag(json, "noFollow"))?;
                plain(Ok(
                    json!({ "handle": self.insert_file(file, path, false)?, "info": info }),
                ))
            }
            "pread" => {
                let handle = self.file(json)?;
                let length = number(json, "length")?.min(frame::MAX_PAYLOAD as u64) as usize;
                let bytes = match optional_number(json, "offset")? {
                    Some(offset) => fs::pread_with_stop(
                        &handle.file,
                        &handle.path,
                        offset,
                        length,
                        &control.aborted,
                    )?,
                    None => fs::read(&handle.file, &handle.path, length, &control.aborted)?,
                };
                Ok((json!({}), bytes))
            }
            "fstat" => {
                let handle = self.file(json)?;
                let metadata = handle
                    .file
                    .metadata()
                    .map_err(|error| Failure::io(&error, "fstat", &handle.path))?;
                plain(Ok(fs::info(&handle.path, &metadata)))
            }
            "scanLines" => {
                let handle = self.file(json)?;
                plain(scan_lines(&handle.file, &handle.path, json, control))
            }
            "opendir" => {
                let path = field(json, "path")?;
                let entries =
                    sys::read_dir(path).map_err(|error| Failure::io(&error, "opendir", path))?;
                let handle = self.insert(Handle::Dir(Arc::new(Mutex::new(DirHandle {
                    entries,
                    path: path.to_string(),
                }))))?;
                plain(Ok(json!({ "handle": handle })))
            }
            "readdir" => plain(self.read_dir(json)),
            "listFiles" => list::run(json, &|| control.aborted.load(Ordering::SeqCst)),
            "searchOpen" => {
                let search = search::open(json)?;
                plain(Ok(
                    json!({ "handle": self.insert(Handle::Search(Arc::new(search)))? }),
                ))
            }
            "searchQuery" => {
                // Cloned out of the map, so a slow query holds up no other request on handles.
                let search = match self.handles.lock().unwrap().get(&number(json, "handle")?) {
                    Some(Handle::Search(search)) => search.clone(),
                    _ => return Err(Failure::new("EBADF", "not a search handle")),
                };
                plain(search.query(json))
            }
            "close" => {
                self.handles
                    .lock()
                    .unwrap()
                    .remove(&number(json, "handle")?);
                plain(Ok(json!({})))
            }
            "exec" => plain(exec::run(
                id,
                exec::ExecRequest::from_json(json, payload)?,
                &self.tmpdir,
                &self.output,
                control,
                &self.groups,
            )),
            "watch" => plain(watch::run(id, json, &self.output, control)),
            "pty" if !json["keep"].is_null() => plain(kept::start(
                id,
                json,
                &self.output,
                control,
                &self.terminals,
            )),
            "pty" => plain(pty::run(
                id,
                pty::PtyRequest::from_json(json)?,
                &self.output,
                control,
                &self.groups,
                &self.terminals,
            )),
            "ptyAttach" => plain(kept::attach(
                id,
                json,
                &self.output,
                control,
                &self.terminals,
            )),
            "jobStart" => plain(kept::jobs::start(json)),
            "jobAttach" => plain(kept::jobs::attach(id, json, &self.output, control)),
            "jobInfo" => plain(kept::jobs::info(json)),
            "jobList" => plain(kept::jobs::list(json)),
            "jobLog" => kept::jobs::log(json),
            "jobCancel" => plain(kept::jobs::cancel(json)),
            "jobRemove" => plain(kept::jobs::remove(json)),
            "ptyList" => plain(kept::list(json)),
            "ptyClose" => plain(kept::close(json)),
            "process" => plain(process::run(
                id,
                process::ProcessRequest::from_json(json)?,
                &self.output,
                control,
                &self.groups,
                &self.processes,
            )),
            "forwards" | "forwardSet" | "forwardRemove" if self.forwards.is_some() => {
                plain(self.forwards.as_ref().unwrap().handle(op, json))
            }
            _ => Err(Failure::new("EINVAL", format!("unknown operation {op}"))),
        }
    }

    fn read_dir(&self, json: &Value) -> Result<Value, Failure> {
        let max = usize::try_from(number(json, "max")?.max(1)).unwrap_or(usize::MAX);
        // Lock only this directory, so other requests are not held up by a slow listing.
        let dir = match self.handles.lock().unwrap().get(&number(json, "handle")?) {
            Some(Handle::Dir(dir)) => dir.clone(),
            _ => return Err(Failure::new("EBADF", "not a directory handle")),
        };
        let mut dir = dir.lock().unwrap();
        let mut entries = Vec::new();
        let mut done = false;
        while entries.len() < max {
            match dir.entries.next() {
                None => {
                    done = true;
                    break;
                }
                Some(Err(error)) => return Err(Failure::io(&error, "readdir", &dir.path)),
                Some(Ok(entry)) => entries.push(fs::dir_entry(&dir.path, &entry.file_name())),
            }
        }
        Ok(json!({ "entries": entries, "done": done }))
    }
}

fn scan_lines(file: &File, path: &str, json: &Value, control: &Control) -> Result<Value, Failure> {
    let start_line = number(json, "startLine")?;
    let end_line = optional_number(json, "endLine")?;
    if end_line.is_some_and(|end| end <= start_line) {
        return Err(Failure::new("EINVAL", "Invalid line range"));
    }
    let mut scanner = scan::LineScanner::new(start_line, end_line);
    let mut buffer = vec![0u8; SCAN_CHUNK];
    let mut position = 0u64;
    loop {
        let read = file_wait::retry(&control.aborted, || {
            sys::read_at(file, &mut buffer, position)
        })
        .map_err(|error| Failure::io(&error, "read", path))?;
        if read == 0 {
            return Ok(scanner.finish());
        }
        scanner.push(&buffer[..read]);
        position += read as u64;
    }
}

fn start_workers() -> Sender<Job> {
    let (jobs, queue) = mpsc::channel::<Job>();
    let queue = Arc::new(Mutex::new(queue));
    for _ in 0..WORKERS {
        let queue: Arc<Mutex<Receiver<Job>>> = queue.clone();
        thread::spawn(move || {
            loop {
                let job = queue.lock().unwrap().recv();
                match job {
                    Ok(job) => job(),
                    Err(_) => return,
                }
            }
        });
    }
    jobs
}

fn respond(
    server: &Server,
    id: u32,
    request: Frame,
    control: Arc<Control>,
    waits: Option<&file_wait::Waits>,
) {
    let is_exec = matches!(
        request.json["op"].as_str(),
        Some("exec" | "pty" | "ptyAttach" | "process" | "jobAttach")
    );
    let dispatch = || server.dispatch(id, &request.json, request.payload, &control);
    let result = match waits {
        Some(waits) => waits
            .run(&control, dispatch)
            .unwrap_or_else(|error| Err(Failure::new(sys::error_name(&error), error.to_string()))),
        None => dispatch(),
    };
    let reply = match result {
        Ok((json, payload)) => Frame::with_payload(RESULT, id, json, payload),
        Err(failure) => Frame::new(ERROR, id, failure.to_json()),
    };
    server.controls.lock().unwrap().remove(&id);
    // A command's result follows its output; large payloads do not hold up pings and small replies.
    if is_exec || reply.payload.len() > CONTROL_PAYLOAD {
        server.output.bulk(reply, None);
    } else {
        server.output.control(reply);
    }
}

/// Queue `job` behind the handle's earlier writes. One worker drains that handle, including on a stream.
fn run_in_order(jobs: &Sender<Job>, handle: Arc<FileHandle>, job: Job) -> io::Result<()> {
    let mut serial = handle.serial.lock().unwrap();
    serial.jobs.push_back(job);
    if serial.running {
        return Ok(());
    }
    serial.running = true;
    drop(serial);
    let drainer = handle.clone();
    let drain = move || {
        loop {
            let next = {
                let mut serial = drainer.serial.lock().unwrap();
                let next = serial.jobs.pop_front();
                if next.is_none() {
                    serial.running = false;
                }
                next
            };
            match next {
                Some(job) => job(),
                None => return,
            }
        }
    };
    let result = if cfg!(unix) && handle.stream {
        thread::Builder::new().spawn(drain).map(drop)
    } else {
        jobs.send(Box::new(drain))
            .map_err(|_| io::Error::new(io::ErrorKind::BrokenPipe, "file pool closed"))
    };
    if result.is_err() {
        // Only the frame reader queues writes. If a drainer could not start, this is still the only job.
        let mut serial = handle.serial.lock().unwrap();
        serial.jobs.clear();
        serial.running = false;
        handle.failed.store(true, Ordering::SeqCst);
    }
    result
}

fn file_open_may_wait(json: &Value) -> bool {
    cfg!(unix)
        && match json["op"].as_str() {
            Some("open") => json["mode"].as_str() == Some("read"),
            Some("write") => !flag(json, "stage"),
            Some("commit" | "truncate" | "fsync") => true,
            _ => false,
        }
}

fn fail_file_worker(server: &Server, id: u32, error: io::Error) {
    server.controls.lock().unwrap().remove(&id);
    let failure = Failure::new("spawn_error", error.to_string());
    server
        .output
        .control(Frame::new(ERROR, id, failure.to_json()));
}

fn queue_file(
    server: &Arc<Server>,
    request: Frame,
    control: Arc<Control>,
    jobs: &Sender<Job>,
    waits: &Arc<file_wait::Waits>,
) {
    let id = request.id;
    let op = request.json["op"].as_str();
    let handle = match op {
        Some("writeChunk") => server.file(&request.json).ok(),
        Some("pread" | "scanLines") if cfg!(unix) => server.file(&request.json).ok(),
        _ => None,
    };
    let stream = cfg!(unix) && handle.as_ref().is_some_and(|file| file.stream);
    let check_path = file_open_may_wait(&request.json);
    let serial = handle.filter(|_| op == Some("writeChunk"));
    let worker = server.clone();
    let waits = waits.clone();
    let run = move || {
        if check_path {
            // Only a scheduling hint, not a substitute for open. Resolve symlinks here, away from the
            // frame reader. Even if the target changes before open, the real syscall remains cancellable.
            let staged = if request.json["op"].as_str() == Some("commit") {
                worker.staged(&request.json).ok()
            } else {
                None
            };
            let path = staged
                .as_ref()
                .map(|staged| staged.path())
                .or_else(|| request.json["path"].as_str());
            if path
                .is_some_and(|path| std::fs::metadata(path).is_ok_and(|stat| fs::is_stream(&stat)))
            {
                let isolated = worker.clone();
                if let Err(error) = thread::Builder::new()
                    .spawn(move || respond(&isolated, id, request, control, Some(&waits)))
                {
                    fail_file_worker(&worker, id, error);
                }
                return;
            }
        }
        respond(
            &worker,
            id,
            request,
            control,
            (stream || check_path).then_some(&*waits),
        );
    };
    if let Some(file) = serial {
        if let Err(error) = run_in_order(jobs, file, Box::new(run)) {
            fail_file_worker(server, id, error);
        }
    } else if stream {
        if let Err(error) = thread::Builder::new().spawn(run) {
            fail_file_worker(server, id, error);
        }
    } else {
        let _ = jobs.send(Box::new(run));
    }
}

/// Long-running commands, recursive watches, and holder RPCs must not occupy the file pool.
fn uses_dedicated_thread(op: Option<&str>) -> bool {
    matches!(
        op,
        Some(
            "exec"
                | "watch"
                | "pty"
                | "ptyAttach"
                | "ptyList"
                | "ptyClose"
                | "process"
                | "jobStart"
                | "jobAttach"
                | "jobInfo"
                | "jobList"
                | "jobLog"
                | "jobCancel"
                | "jobRemove"
        )
    )
}

fn serve_frames(server: &Arc<Server>, input: &mut dyn Read) -> io::Result<()> {
    let waits = Arc::<file_wait::Waits>::default();
    #[cfg(unix)]
    waits.start()?;
    let result = serve_frames_with_waits(server, input, &waits);
    #[cfg(unix)]
    waits.close();
    result
}

fn serve_frames_with_waits(
    server: &Arc<Server>,
    input: &mut dyn Read,
    waits: &Arc<file_wait::Waits>,
) -> io::Result<()> {
    let jobs = start_workers();
    while let Some(request) = frame::read_frame(input)? {
        match request.kind {
            REQUEST
                if matches!(
                    request.json["op"].as_str(),
                    Some(
                        "ptyWrite"
                            | "ptyResize"
                            | "ptyForeground"
                            | "processWrite"
                            | "processCloseStdin"
                    )
                ) =>
            {
                // Admit input here, in arrival order: through the worker pool, two writes could swap. `None`:
                // the target's input writer or kept holder answers without blocking this reader.
                let reply = match request.json["op"].as_str() {
                    Some("ptyWrite") => pty::write(
                        &server.terminals,
                        &request.json,
                        request.payload,
                        request.id,
                        &server.output,
                    ),
                    Some("ptyResize") => pty::resize(&server.terminals, &request.json).map(Some),
                    Some("processWrite") => process::write(
                        &server.processes,
                        &request.json,
                        request.payload,
                        request.id,
                        &server.output,
                    ),
                    Some("processCloseStdin") => process::close_stdin(
                        &server.processes,
                        &request.json,
                        request.id,
                        &server.output,
                    ),
                    _ => pty::foreground(&server.terminals, &request.json, request.id),
                };
                if let Some(result) = reply.transpose() {
                    server.output.control(input::reply(request.id, result));
                }
            }
            REQUEST => {
                let id = request.id;
                // Registered before the request runs, so a cancel right behind it is not lost.
                let control = Arc::new(Control::default());
                server.controls.lock().unwrap().insert(id, control.clone());
                // Long-running commands, recursive watches, and holder RPCs must not occupy the file pool.
                if uses_dedicated_thread(request.json["op"].as_str()) {
                    let worker = server.clone();
                    let spawned = thread::Builder::new()
                        .stack_size(16 * 1024 * 1024)
                        .spawn(move || respond(&worker, id, request, control, None));
                    if let Err(error) = spawned {
                        server.controls.lock().unwrap().remove(&id);
                        let failure = Failure::new("spawn_error", error.to_string());
                        server
                            .output
                            .bulk(Frame::new(ERROR, id, failure.to_json()), None);
                    }
                } else {
                    queue_file(server, request, control, &jobs, waits);
                }
            }
            CANCEL => {
                let control = server.controls.lock().unwrap().get(&request.id).cloned();
                if let Some(control) = control {
                    control.cancel(request.json["mode"].as_str() == Some("kill"));
                    #[cfg(unix)]
                    waits.notify_cancel();
                }
            }
            _ => {}
        }
    }
    Ok(())
}

fn serve(token: &str) -> io::Result<()> {
    let groups: exec::Groups = Arc::new(Mutex::new(Default::default()));
    {
        // A client that stops the daemon (Node's `child.kill()`), or a hangup, leaves nothing running either.
        let groups = groups.clone();
        sys::on_exit_signal(move |signal| {
            exec::kill_all(&groups);
            std::process::exit(128 + signal);
        });
    }
    let silent = {
        let groups = groups.clone();
        // A client that went silent (a phone that lost its network) leaves nothing running.
        move || {
            exec::kill_all(&groups);
            std::process::exit(0);
        }
    };
    let session = Session {
        groups,
        forwards: None,
    };
    link::stdio(token, silent, |output, input| {
        serve_session(output, input, session)
    })
}

/// What a session of `run_session` shares with its caller: the commands it started, and the agent's forwards.
struct Session {
    groups: exec::Groups,
    forwards: Option<Arc<agent::Forwards>>,
}

/// Serve one client's frames from `input`, writing replies to the writer `writer` makes (on the writer's own thread),
/// until input ends; then kill everything the session started. `silent` runs once when no byte arrived for 30 seconds.
fn run_session<W: Write>(
    input: impl Read,
    writer: impl FnOnce() -> W + Send + 'static,
    session: Session,
    silent: impl FnOnce() + Send + 'static,
) -> io::Result<()> {
    link::run(input, writer, silent, |output, input| {
        serve_session(output, input, session)
    })
}

/// Answer the frames of one session's link until input ends; then kill everything the session started.
fn serve_session(output: &Arc<Output>, input: &mut dyn Read, session: Session) -> io::Result<()> {
    let server = Arc::new(Server {
        output: output.clone(),
        forwards: session.forwards,
        tmpdir: sys::tmpdir(),
        closed: AtomicBool::new(false),
        handles: Mutex::new(HashMap::new()),
        next_handle: AtomicU64::new(1),
        controls: Mutex::new(HashMap::new()),
        groups: session.groups,
        terminals: Arc::new(Mutex::new(HashMap::new())),
        processes: Arc::new(Mutex::new(HashMap::new())),
    });
    let result = serve_frames(&server, input);
    // However input ended, the client is gone: stop everything it started. Cancelling every request also ends the
    // attachments to kept terminals, which only detach, in a process that lives on (`pi-env agent`).
    exec::kill_all(&server.groups);
    for control in server.controls.lock().unwrap().values() {
        control.cancel(false);
    }
    server.close();
    result
}

fn main() {
    let args: Vec<String> = env::args().collect();
    match args.get(1).map(String::as_str) {
        Some(mode @ ("serve" | "http")) => {
            let token = args
                .iter()
                .position(|arg| arg == "--token")
                .and_then(|index| args.get(index + 1));
            let Some(token) = token else {
                eprintln!("usage: pi-env {mode} --token <hex>");
                std::process::exit(2);
            };
            let served = match mode {
                "serve" => serve(token),
                _ => http::serve(token),
            };
            if let Err(error) = served {
                eprintln!("pi-env: {error}");
                std::process::exit(1);
            }
            // Request threads may still be winding down; nothing is left to answer them.
            std::process::exit(0);
        }
        Some("--version") => println!("pi-env {VERSION}"),
        Some("hold-job") => std::process::exit(kept::hold_job(&args[2..])),
        Some("hold") => std::process::exit(kept::hold(&args[2..])),
        Some(command @ ("agent" | "install" | "enroll" | "status" | "uninstall" | "paths")) => {
            std::process::exit(agent::main(command, &args[2..]));
        }
        _ => {
            eprintln!("usage: pi-env serve --token <hex>");
            eprintln!("       pi-env http --token <hex> (docs/http.md)");
            eprintln!(
                "       pi-env agent|install|enroll|status|uninstall|paths [options] (docs/agent.md)"
            );
            // The agent's options too: installers detect what this pi-env supports from them.
            eprintln!("{}", agent::USAGE);
            std::process::exit(2);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    fn test_server() -> Arc<Server> {
        Arc::new(Server {
            output: Arc::new(Output::default()),
            forwards: None,
            tmpdir: sys::tmpdir(),
            closed: AtomicBool::new(false),
            handles: Mutex::new(HashMap::new()),
            next_handle: AtomicU64::new(1),
            controls: Mutex::new(HashMap::new()),
            groups: Arc::new(Mutex::new(HashMap::new())),
            terminals: Arc::new(Mutex::new(HashMap::new())),
            processes: Arc::new(Mutex::new(HashMap::new())),
        })
    }

    #[test]
    fn server_close_drains_handles_and_rejects_late_inserts() {
        let prefix = Path::new(&sys::tmpdir()).join("pi-env-server-close-");
        let root = sys::mkdtemp(&prefix.to_string_lossy()).unwrap();
        let file_path = Path::new(&root).join("sample.txt");
        std::fs::write(&file_path, b"hi").unwrap();
        let staged_path = Path::new(&root).join("staged.txt");

        let server = test_server();
        // Keep an extra `Arc<Server>` alive (as a blocked worker thread does after a session ends).
        let retained = server.clone();

        let file = Arc::new(FileHandle {
            file: File::open(&file_path).unwrap(),
            path: file_path.to_string_lossy().into_owned(),
            stream: false,
            failed: AtomicBool::new(false),
            serial: Mutex::new(Serial::default()),
        });
        let file_weak = Arc::downgrade(&file);
        let file_id = server.insert(Handle::File(file)).unwrap();

        let staged =
            Arc::new(StagedWrite::new(staged_path.to_str().unwrap(), false, 4, b"ab").unwrap());
        let staged_weak = Arc::downgrade(&staged);
        let staged_id = server.insert(Handle::Staged(staged)).unwrap();

        assert_eq!(server.handles.lock().unwrap().len(), 2);
        assert!(file_weak.upgrade().is_some());
        assert!(staged_weak.upgrade().is_some());

        server.close();
        assert!(retained.handles.lock().unwrap().is_empty());
        assert!(retained.terminals.lock().unwrap().is_empty());
        assert!(retained.processes.lock().unwrap().is_empty());
        // Both handles are dropped immediately even while `retained` keeps `Server` alive.
        assert!(file_weak.upgrade().is_none());
        assert!(staged_weak.upgrade().is_none());
        assert!(retained.file(&json!({ "handle": file_id })).is_err());
        assert!(retained.staged(&json!({ "handle": staged_id })).is_err());

        // Late handle inserts after close are rejected with `EBADF` and do not populate `handles`.
        let late_file = File::open(&file_path).unwrap();
        let err = retained
            .insert_file(late_file, file_path.to_str().unwrap(), false)
            .unwrap_err();
        assert_eq!(err.code, "EBADF");
        assert!(retained.handles.lock().unwrap().is_empty());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn serve_session_closes_handles_on_eof() {
        let prefix = Path::new(&sys::tmpdir()).join("pi-env-session-eof-");
        let root = sys::mkdtemp(&prefix.to_string_lossy()).unwrap();
        let file_path = Path::new(&root).join("sample.txt");
        std::fs::write(&file_path, b"hello").unwrap();
        let (mut input_read, mut input_write) = {
            #[cfg(target_os = "macos")]
            let _fd = sys::fd_guard();
            io::pipe().unwrap()
        };
        let (mut reply_read, mut reply_write) = {
            #[cfg(target_os = "macos")]
            let _fd = sys::fd_guard();
            io::pipe().unwrap()
        };

        let output = Arc::new(Output::default());
        let writer = {
            let output = output.clone();
            thread::spawn(move || {
                output.run(&mut reply_write);
            })
        };
        let session_thread = {
            let output = output.clone();
            thread::spawn(move || {
                let session = Session {
                    groups: Arc::new(Mutex::new(HashMap::new())),
                    forwards: None,
                };
                serve_session(&output, &mut input_read, session).unwrap();
            })
        };

        frame::write_frame(
            &mut input_write,
            &Frame::new(
                REQUEST,
                1,
                json!({
                    "op": "open",
                    "path": file_path.to_str().unwrap(),
                    "mode": "read",
                }),
            ),
        )
        .unwrap();
        let reply = frame::read_frame(&mut reply_read).unwrap().unwrap();
        assert_eq!(reply.kind, RESULT);
        assert!(reply.json["handle"].is_u64());

        // Close client input (EOF): `serve_session` tears down cleanly and drops the open handle.
        drop(input_write);
        session_thread.join().unwrap();
        output.close();
        writer.join().unwrap();

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn pread_and_scan_lines_reject_invalid_optional_numbers_and_clamp_safely() {
        let prefix = Path::new(&sys::tmpdir()).join("pi-env-optional-num-");
        let root = sys::mkdtemp(&prefix.to_string_lossy()).unwrap();
        let file_path = Path::new(&root).join("lines.txt");
        std::fs::write(&file_path, b"alpha\nbeta\ngamma\n").unwrap();

        let server = test_server();
        let control = Control::default();
        let (opened, _) = server
            .dispatch(
                1,
                &json!({ "op": "open", "path": file_path.to_str().unwrap(), "mode": "read" }),
                Vec::new(),
                &control,
            )
            .unwrap();
        let handle = opened["handle"].as_u64().unwrap();

        // Absent and null offsets preserve sequential read semantics; valid u64 reads positionally.
        let (_, seq1) = server
            .dispatch(
                2,
                &json!({ "op": "pread", "handle": handle, "length": 5 }),
                Vec::new(),
                &control,
            )
            .unwrap();
        assert_eq!(seq1, b"alpha");
        let (_, seq2) = server
            .dispatch(
                3,
                &json!({ "op": "pread", "handle": handle, "offset": null, "length": 5 }),
                Vec::new(),
                &control,
            )
            .unwrap();
        assert_eq!(seq2, b"\nbeta");
        let (_, pos) = server
            .dispatch(
                4,
                &json!({ "op": "pread", "handle": handle, "offset": 6, "length": 4 }),
                Vec::new(),
                &control,
            )
            .unwrap();
        assert_eq!(pos, b"beta");
        let (_, clamped) = server
            .dispatch(
                5,
                &json!({ "op": "pread", "handle": handle, "offset": 0, "length": u64::MAX }),
                Vec::new(),
                &control,
            )
            .unwrap();
        assert_eq!(clamped, b"alpha\nbeta\ngamma\n");

        // Invalid non-null offsets fail with EINVAL instead of falling back to sequential read.
        for bad in [json!(-1), json!("bad"), json!(1.5), json!(true), json!([])] {
            let err = server
                .dispatch(
                    6,
                    &json!({ "op": "pread", "handle": handle, "offset": bad, "length": 4 }),
                    Vec::new(),
                    &control,
                )
                .unwrap_err();
            assert_eq!(err.code, "EINVAL", "pread offset={bad}");
        }

        // scanLines: absent/null/valid endLine work; invalid non-null endLine fails with EINVAL.
        let (all, _) = server
            .dispatch(
                7,
                &json!({ "op": "scanLines", "handle": handle, "startLine": 1 }),
                Vec::new(),
                &control,
            )
            .unwrap();
        assert_eq!(all["newlines"], 3);
        assert_eq!(all["end"], 17);
        let (all_null, _) = server
            .dispatch(
                8,
                &json!({ "op": "scanLines", "handle": handle, "startLine": 1, "endLine": null }),
                Vec::new(),
                &control,
            )
            .unwrap();
        assert_eq!(all_null["newlines"], 3);
        assert_eq!(all_null["end"], 17);
        let (bounded, _) = server
            .dispatch(
                9,
                &json!({ "op": "scanLines", "handle": handle, "startLine": 1, "endLine": 2 }),
                Vec::new(),
                &control,
            )
            .unwrap();
        assert_eq!(bounded["newlines"], 3);
        assert_eq!(bounded["end"], 10);
        for bad in [json!(-1), json!("bad"), json!(2.5), json!(false), json!({})] {
            let err = server
                .dispatch(
                    10,
                    &json!({ "op": "scanLines", "handle": handle, "startLine": 1, "endLine": bad }),
                    Vec::new(),
                    &control,
                )
                .unwrap_err();
            assert_eq!(err.code, "EINVAL", "scanLines endLine={bad}");
        }

        // readdir clamps max safely on huge u64 values.
        let (dir_opened, _) = server
            .dispatch(
                11,
                &json!({ "op": "opendir", "path": root }),
                Vec::new(),
                &control,
            )
            .unwrap();
        let dir_handle = dir_opened["handle"].as_u64().unwrap();
        let (entries, _) = server
            .dispatch(
                12,
                &json!({ "op": "readdir", "handle": dir_handle, "max": u64::MAX }),
                Vec::new(),
                &control,
            )
            .unwrap();
        assert_eq!(entries["done"], true);
        assert_eq!(entries["entries"].as_array().unwrap().len(), 1);

        server.close();
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn pty_list_and_close_use_dedicated_threads_and_do_not_starve_file_pool() {
        for op in ["ptyList", "ptyClose", "ptyAttach", "jobList", "jobRemove"] {
            assert!(
                uses_dedicated_thread(Some(op)),
                "{op} should use dedicated thread"
            );
        }
        for op in ["hello", "lstat", "open", "pread", "write", "close"] {
            assert!(
                !uses_dedicated_thread(Some(op)),
                "{op} should stay in file pool"
            );
        }

        #[cfg(unix)]
        {
            use std::time::{Duration, Instant};

            let (scope, folder, listener) = kept::test_bind_silent_holder();
            let (mut input_read, mut input_write) = sys::pipe().unwrap();
            let (mut reply_read, mut reply_write) = sys::pipe().unwrap();
            let output = Arc::new(Output::default());
            let writer = {
                let output = output.clone();
                thread::spawn(move || {
                    output.run(&mut reply_write);
                })
            };
            let session_thread = {
                let output = output.clone();
                thread::spawn(move || {
                    let session = Session {
                        groups: Arc::new(Mutex::new(HashMap::new())),
                        forwards: None,
                    };
                    serve_session(&output, &mut input_read, session).unwrap();
                })
            };

            // Flood more than WORKERS (16) blocked ptyList requests, then issue a file-pool `hello`.
            let list_count = (WORKERS + 4) as u32;
            for req_id in 1..=list_count {
                frame::write_frame(
                    &mut input_write,
                    &Frame::new(REQUEST, req_id, json!({ "op": "ptyList", "scope": scope })),
                )
                .unwrap();
            }
            let hello_id = list_count + 1;
            let sent = Instant::now();
            frame::write_frame(
                &mut input_write,
                &Frame::new(REQUEST, hello_id, json!({ "op": "hello" })),
            )
            .unwrap();
            let reply = frame::read_frame(&mut reply_read).unwrap().unwrap();
            assert_eq!(reply.id, hello_id);
            assert_eq!(reply.kind, RESULT);
            assert!(
                sent.elapsed() < Duration::from_secs(4),
                "hello was starved by blocked ptyList RPCs ({:?})",
                sent.elapsed()
            );

            // Drop the silent listener so blocked ptyList threads unblock immediately, then close session.
            drop(listener);
            drop(input_write);
            session_thread.join().unwrap();
            output.close();
            writer.join().unwrap();
            let _ = std::fs::remove_dir_all(&folder);
        }
    }
}
