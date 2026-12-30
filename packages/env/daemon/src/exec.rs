//! `exec`: Durable's `NodeExecutionEnv.exec` semantics (docs/semantics.md), output streamed as `output` events; and what
//! the commands of `exec`, `pty` and `process` share: cancellation, starting, reading pipes and reaping.

use crate::decode::StreamDecoder;
use crate::errors::Failure;
use crate::frame::{EVENT, Frame};
use crate::output::{Gate, Output};
use crate::sys::{self, Child, Input, Launch};
use crate::window::{Pending, Window};
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::Path;
use std::process::ExitStatus;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

const EXIT_STDIO_GRACE: Duration = Duration::from_millis(100);
/// How long output may still drain after a timeout, abort or kill once the process exited. A hard wall-clock
/// cutoff, unlike `EXIT_STDIO_GRACE`: a descendant outside the command's session can keep writing without pause.
const INTERRUPTED_STDIO_DRAIN: Duration = Duration::from_millis(100);
/// How often a delivery waiting for the link to drain looks again.
const UNSENT_POLL: Duration = Duration::from_millis(20);

/// The groups of the commands this daemon started and has not reaped, by registration: ended when the connection ends.
pub type Groups = Arc<Mutex<HashMap<u64, sys::Group>>>;

/// The next registration's key.
static NEXT_TOKEN: AtomicU64 = AtomicU64::new(1);

/// One command's registration in `Groups`, its key there: a later command, even one with the same pid once this one is
/// reaped, gets an entry of its own.
#[derive(Clone, Copy)]
pub struct Registered {
    token: u64,
}

/// Registers the group of a command just started.
pub fn register(groups: &Groups, group: sys::Group) -> Registered {
    let token = NEXT_TOKEN.fetch_add(1, Ordering::Relaxed);
    groups.lock().unwrap().insert(token, group);
    Registered { token }
}

impl Registered {
    /// Ends the command's group while it is registered: whoever reaps the command forgets it first, so on Unix its pid
    /// names no other process here.
    pub fn kill(&self, groups: &Groups) {
        if let Some(group) = groups.lock().unwrap().get(&self.token) {
            group.end();
        }
    }

    /// Removes this registration, if it is still there, and hands back its group. Dropping a group closes it: on Windows
    /// that ends what is left in its job unless it was released.
    pub fn forget(&self, groups: &Groups) -> Option<sys::Group> {
        groups.lock().unwrap().remove(&self.token)
    }

    /// Ends the command's group and forgets this registration, before the command is reaped, so that no kill looking in
    /// `groups` reaches a reused pid. Under the registry's lock: a `kill_all` meanwhile waits for it, so a daemon that
    /// exits right after does not cut it short.
    pub fn end(&self, groups: &Groups) {
        let mut groups = groups.lock().unwrap();
        if let Some(group) = groups.remove(&self.token) {
            group.end();
        }
    }
}

/// Ends the groups of every registered command.
pub fn kill_all(groups: &Groups) {
    for group in groups.lock().unwrap().values() {
        group.end();
    }
}

pub enum Message {
    Data(usize, Vec<u8>),
    Eof(usize),
    Exit(Exited),
    /// Abort: the command settles as `aborted`.
    Cancel,
    /// Kill without aborting, as `cleanup()` does: the command settles with the killed process's status.
    Kill,
}

/// Keep the leader's pid reserved until all operations on its group have finished.
pub struct Exited {
    child: Child,
    result: std::io::Result<()>,
}

impl Exited {
    pub fn reap(mut self) -> Result<ExitStatus, String> {
        self.result
            .and(self.child.wait())
            .map_err(|error| error.to_string())
    }
}

/// Cancellation of one request, registered before the request runs so a cancel that arrives first is not lost.
#[derive(Default)]
pub struct Control {
    pub aborted: AtomicBool,
    pub killed: AtomicBool,
    sender: Mutex<Option<Sender<Message>>>,
}

impl Control {
    pub fn cancel(&self, kill: bool) {
        let sender = self.sender.lock().unwrap();
        if kill {
            self.killed.store(true, Ordering::SeqCst);
        } else {
            self.aborted.store(true, Ordering::SeqCst);
        }
        if let Some(sender) = sender.as_ref() {
            let _ = sender.send(if kill { Message::Kill } else { Message::Cancel });
        }
    }

    pub fn attach(&self, sender: Sender<Message>) {
        *self.sender.lock().unwrap() = Some(sender);
    }
}

#[derive(Debug)]
pub struct ExecRequest {
    pub command: Option<String>,
    pub argv: Option<Vec<String>>,
    pub cwd: String,
    pub env: Map<String, Value>,
    pub inherit_env: bool,
    pub shell_path: Option<String>,
    pub timeout: Option<Duration>,
    pub spill: Option<(u64, u64)>,
    pub window: Option<Window>,
    pub stdin: Option<Vec<u8>>,
}

impl ExecRequest {
    pub fn from_json(json: &Value, payload: Vec<u8>) -> Result<ExecRequest, Failure> {
        let strings = |value: &Value| -> Option<Vec<String>> {
            value
                .as_array()?
                .iter()
                .map(|item| item.as_str().map(str::to_string))
                .collect()
        };
        Ok(ExecRequest {
            command: json["command"].as_str().map(str::to_string),
            argv: strings(&json["argv"]),
            cwd: json["cwd"]
                .as_str()
                .ok_or_else(|| Failure::new("EINVAL", "exec needs cwd"))?
                .to_string(),
            env: json["env"].as_object().cloned().unwrap_or_default(),
            inherit_env: json["inheritEnv"].as_bool().unwrap_or(true),
            shell_path: json["shellPath"].as_str().map(str::to_string),
            timeout: match &json["timeoutMs"] {
                Value::Null => None,
                value => Some(crate::window::non_negative_ms(value, "timeoutMs")?),
            },
            spill: json["spill"].as_object().and_then(|spill| {
                Some((
                    spill.get("afterBytes")?.as_u64()?,
                    spill.get("afterLines")?.as_u64()?,
                ))
            }),
            window: Window::from_json(&json["window"])?,
            stdin: if json["hasStdin"].as_bool().unwrap_or(false) {
                Some(payload)
            } else {
                None
            },
        })
    }
}

fn random_uuid() -> String {
    let mut bytes = sys::random_bytes();
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    )
}

/// Spill of the complete raw output, started once it crosses either threshold, like Node's.
struct Spill {
    after_bytes: u64,
    after_lines: u64,
    seen_bytes: u64,
    seen_newlines: u64,
    prefix: Vec<Vec<u8>>,
    file: Option<File>,
    dir: Option<String>,
    path: Option<String>,
    failed: Option<String>,
}

impl Spill {
    fn push(&mut self, chunk: &[u8], tmpdir: &str) {
        if self.failed.is_some() || chunk.is_empty() {
            return;
        }
        if self.file.is_none() {
            self.seen_bytes += chunk.len() as u64;
            self.seen_newlines += chunk.iter().filter(|byte| **byte == b'\n').count() as u64;
            let lines = self.seen_newlines + u64::from(chunk.last() != Some(&b'\n'));
            if self.seen_bytes <= self.after_bytes && lines <= self.after_lines {
                self.prefix.push(chunk.to_vec());
                return;
            }
            if let Err(error) = self.start(tmpdir) {
                self.failed = Some(error);
                return;
            }
        }
        if let Some(file) = &mut self.file
            && let Err(error) = file.write_all(chunk)
        {
            self.fail(error.to_string());
        }
    }

    /// Record a mid-spill failure, drop the open handle before removing the spill directory, and clear `path` so a
    /// concurrent timeout or abort never reports a deleted or partial `spillPath`.
    fn fail(&mut self, error: String) {
        self.failed = Some(error);
        drop(self.file.take());
        let dir = self.dir.take();
        let path = self.path.take();
        if let Some(dir) = dir {
            let _ = std::fs::remove_dir_all(&dir);
        } else if let Some(path) = path
            && let Some(dir) = Path::new(&path).parent()
        {
            let _ = std::fs::remove_dir_all(dir);
        }
    }

    /// `createTempFile({ prefix: "pi-output-", suffix: ".log" })`: a fresh `tmp-` directory holding the file.
    fn start(&mut self, tmpdir: &str) -> Result<(), String> {
        self.start_with(tmpdir, |path| {
            OpenOptions::new().append(true).create(true).open(path)
        })
    }

    fn start_with(
        &mut self,
        tmpdir: &str,
        open: impl FnOnce(&Path) -> std::io::Result<File>,
    ) -> Result<(), String> {
        let prefix = Path::new(tmpdir)
            .join("tmp-")
            .to_string_lossy()
            .into_owned();
        let directory = sys::mkdtemp(&prefix).map_err(|error| error.to_string())?;
        let path = Path::new(&directory)
            .join(format!("pi-output-{}.log", random_uuid()))
            .to_string_lossy()
            .into_owned();
        let opened = (|| -> std::io::Result<File> {
            let mut file = open(Path::new(&path))?;
            for chunk in self.prefix.drain(..) {
                file.write_all(&chunk)?;
            }
            Ok(file)
        })();
        match opened {
            Ok(file) => {
                self.file = Some(file);
                self.dir = Some(directory);
                self.path = Some(path);
                Ok(())
            }
            Err(error) => {
                let _ = std::fs::remove_dir_all(&directory);
                Err(error.to_string())
            }
        }
    }
}

/// The registration of a `process` or `pty` program, whose group is ended once the program exits, before it is reaped.
pub struct Ending {
    pub groups: Groups,
    pub registered: Registered,
}

/// Wait for exit without reaping. The receiver reaps after unregistering the group. With `ending`, the child's
/// group is killed once it exits, before the exit is sent. A thread that cannot start hands the child back with the
/// error, so the caller kills and reaps it.
pub fn start_waiter(
    child: Child,
    ending: Option<Ending>,
    sender: Sender<Message>,
) -> Result<(), (Child, std::io::Error)> {
    // The waiter receives the child once it runs, so a waiter that cannot start leaves the child here to reap.
    let (give, take) = mpsc::channel::<Child>();
    let started = thread::Builder::new().spawn(move || {
        let Ok(mut child) = take.recv() else {
            return;
        };
        let result = sys::wait_for_exit(&mut child);
        if let Some(ending) = ending {
            ending.registered.end(&ending.groups);
        }
        let _ = sender.send(Message::Exit(Exited { child, result }));
    });
    match started {
        Ok(_) => {
            let _ = give.send(child);
            Ok(())
        }
        Err(error) => Err((child, error)),
    }
}

/// The `argv` of a request: `None` when absent, else a non-empty array of strings.
pub fn argv(json: &Value) -> Result<Option<Vec<String>>, Failure> {
    match &json["argv"] {
        Value::Null => Ok(None),
        value => value
            .as_array()
            .and_then(|items| {
                items
                    .iter()
                    .map(|item| item.as_str().map(str::to_string))
                    .collect::<Option<Vec<String>>>()
            })
            .filter(|argv| !argv.is_empty())
            .map(Some)
            .ok_or_else(|| Failure::new("EINVAL", "argv must be a non-empty array of strings")),
    }
}

/// The running request a follow-up request names in `target` (`ptyWrite`, `processWrite`, ...); `what` names its kind
/// in the error.
pub fn running<T>(
    requests: &Mutex<HashMap<u32, Arc<T>>>,
    json: &Value,
    what: &str,
) -> Result<Arc<T>, Failure> {
    let target = json["target"]
        .as_u64()
        .ok_or_else(|| Failure::new("EINVAL", "missing field target"))?;
    u32::try_from(target)
        .ok()
        .and_then(|id| requests.lock().unwrap().get(&id).cloned())
        .ok_or_else(|| Failure::new("EBADF", format!("no running {what} with this id")))
}

/// Read one pipe on its own thread until it ends or `stop` is set. With `gate`, reading waits while too much output is
/// unsent.
pub fn spawn_reader(
    stream: usize,
    pipe: impl sys::Pipe + Send + 'static,
    sender: Sender<Message>,
    stop: Arc<AtomicBool>,
    gate: Option<Gate>,
) -> std::io::Result<JoinHandle<()>> {
    thread::Builder::new().spawn(move || {
        sys::read_pipe(pipe, &stop, |bytes| {
            let deliver = || sender.send(Message::Data(stream, bytes.to_vec())).is_ok();
            match &gate {
                Some(gate) => gate.pass(&stop, deliver),
                None => deliver(),
            }
        });
        let _ = sender.send(Message::Eof(stream));
    })
}

fn output_frame(id: u32, stream: &str, text: String, skipped: Option<Value>) -> Frame {
    let mut json = json!({ "kind": "output", "stream": stream });
    if let Some(skipped) = skipped {
        json["skipped"] = skipped;
    }
    Frame::with_payload(EVENT, id, json, text.into_bytes())
}

/// A shell or argv invocation, including the selected shell's command transport.
pub struct CommandLaunch<'a> {
    pub program: String,
    pub args: Vec<String>,
    pub stdin_command: Option<String>,
    pub env: std::borrow::Cow<'a, Map<String, Value>>,
}

pub fn resolve_command(request: &ExecRequest) -> Result<CommandLaunch<'_>, Failure> {
    // A string runs through the shell (as its last argument, on stdin for legacy WSL bash, or in an environment variable
    // for bash on Windows); argv runs directly.
    let mut env_command = None;
    let (program, args, stdin_command) = match (&request.command, &request.argv) {
        (Some(command), _) => {
            let shell = sys::shell_config(request.shell_path.as_deref())?;
            let mut args = shell.args;
            match shell.transport {
                sys::CommandTransport::Argv => {
                    args.push(command.clone());
                    (shell.program, args, None)
                }
                sys::CommandTransport::Stdin => (shell.program, args, Some(command.clone())),
                sys::CommandTransport::Env => {
                    env_command = Some(command.clone());
                    (shell.program, args, None)
                }
            }
        }
        (None, Some(argv)) => match argv.split_first() {
            Some((first, rest)) => (
                sys::resolve_program(first, &request.cwd, &request.env)?,
                rest.to_vec(),
                None,
            ),
            None => return Err(Failure::new("spawn_error", "Empty argv: no program to run")),
        },
        (None, None) => return Err(Failure::new("EINVAL", "exec needs command or argv")),
    };
    if !Path::new(&request.cwd).exists() {
        return Err(Failure::new(
            "spawn_error",
            format!(
                "Working directory does not exist: {}\nCannot execute bash commands.",
                request.cwd
            ),
        ));
    }
    let mut env = std::borrow::Cow::Borrowed(&request.env);
    if let Some(command) = env_command {
        env.to_mut()
            .insert(sys::SHELL_COMMAND_ENV_VAR.into(), Value::String(command));
    }
    Ok(CommandLaunch {
        program,
        args,
        stdin_command,
        env,
    })
}

/// Run one command, sending output events for request `id`, until it settles.
pub fn run(
    id: u32,
    request: ExecRequest,
    tmpdir: &str,
    output: &Arc<Output>,
    control: &Control,
    groups: &Groups,
) -> Result<Value, Failure> {
    run_with_command(
        id,
        request,
        tmpdir,
        output,
        control,
        groups,
        resolve_command,
    )
}

fn run_with_command(
    id: u32,
    mut request: ExecRequest,
    tmpdir: &str,
    output: &Arc<Output>,
    control: &Control,
    groups: &Groups,
    resolve: impl FnOnce(&ExecRequest) -> Result<CommandLaunch<'_>, Failure>,
) -> Result<Value, Failure> {
    let (sender, receiver) = mpsc::channel();
    control.attach(sender.clone());
    if control.aborted.load(Ordering::SeqCst) {
        return Err(Failure::new("aborted", "aborted"));
    }
    let request_stdin = request.stdin.take();
    let CommandLaunch {
        program,
        args,
        stdin_command,
        env,
    } = resolve(&request)?;
    let launch = Launch {
        cwd: &request.cwd,
        env: &env,
        inherit_env: request.inherit_env,
    };
    if stdin_command.is_some() && request_stdin.is_some() {
        return Err(Failure::new(
            "spawn_error",
            "stdin is not available when the shell reads the command from standard input",
        ));
    }
    let stdin_bytes = stdin_command.map(String::into_bytes).or(request_stdin);
    let stdin = if stdin_bytes.is_some() {
        Input::Pipe
    } else {
        Input::Null
    };
    let (mut child, group) = sys::spawn(&program, &args, &launch, stdin)
        .map_err(|error| Failure::new("spawn_error", error.to_string()))?;
    // The process runs once the spawn returns: its run time and the deadline count from here, not from after the setup
    // below (writing the command to its stdin may wait for it to read), and not the work of the spawn itself.
    let started = Instant::now();
    let pid = child.id();
    let registered = register(groups, group);
    let deadline = request
        .timeout
        .and_then(|timeout| started.checked_add(timeout));
    let stop = Arc::new(AtomicBool::new(false));
    // Without a window, output is not coalesced; reading then waits for the link.
    let gate = if request.window.is_none() {
        Some(Gate::new(output))
    } else {
        None
    };
    // A thread that cannot start (a task limit) fails the command; the started child is killed and reaped. Readers
    // already running see `stop` within 100 ms.
    let abandon = |mut child: Child, error: std::io::Error| {
        stop.store(true, Ordering::SeqCst);
        registered.end(groups);
        if sys::wait_for_exit(&mut child).is_ok() {
            sys::kill_group_after_exit(pid);
        }
        let _ = child.wait();
        Failure::new("spawn_error", error.to_string())
    };
    // Ensures the stdin writer thread and its buffer always finish before `run_exec` returns (normal, timeout, abort,
    // or abandon). `PipeWriter::write_all` polls `stop` every 100 ms on both Unix and Windows, so `join` is bounded.
    struct StdinGuard {
        stop: Arc<AtomicBool>,
        handle: Option<thread::JoinHandle<()>>,
    }
    impl Drop for StdinGuard {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::SeqCst);
            if let Some(handle) = self.handle.take() {
                let _ = handle.join();
            }
        }
    }
    let mut stdin_guard = StdinGuard {
        stop: stop.clone(),
        handle: None,
    };
    if let Some(stdin_bytes) = stdin_bytes
        && let Some(stdin) = child.stdin.take()
    {
        let mut writer = match sys::PipeWriter::new(stdin) {
            Ok(writer) => writer,
            Err(error) => return Err(abandon(child, error)),
        };
        let stop = stop.clone();
        match thread::Builder::new()
            .name("pi-env-stdin".into())
            .spawn(move || {
                writer.write_all(&stdin_bytes, &stop);
            }) {
            Ok(handle) => stdin_guard.handle = Some(handle),
            Err(error) => return Err(abandon(child, error)),
        }
    }
    let stdout = child.stdout.take().unwrap();
    if let Err(error) = spawn_reader(0, stdout, sender.clone(), stop.clone(), gate.clone()) {
        return Err(abandon(child, error));
    }
    let stderr = child.stderr.take().unwrap();
    if let Err(error) = spawn_reader(1, stderr, sender.clone(), stop.clone(), gate.clone()) {
        return Err(abandon(child, error));
    }
    if let Err((child, error)) = start_waiter(child, None, sender.clone()) {
        return Err(abandon(child, error));
    }
    drop(sender);

    let mut decoders = [StreamDecoder::new(), StreamDecoder::new()];
    let mut spill = request.spill.map(|(after_bytes, after_lines)| Spill {
        after_bytes,
        after_lines,
        seen_bytes: 0,
        seen_newlines: 0,
        prefix: Vec::new(),
        file: None,
        dir: None,
        path: None,
        failed: None,
    });
    let mut pending = request.window.map(Pending::new);
    let unsent = Arc::new(AtomicUsize::new(0));
    let names = ["stdout", "stderr"];
    let emit = |pending: &mut Option<Pending>, stream: usize, text: String| {
        if text.is_empty() {
            return;
        }
        match pending {
            Some(pending) => pending.push(names[stream], text),
            None => output.bulk(output_frame(id, names[stream], text, None), None),
        }
    };
    let deliver = |pending: &mut Pending| {
        for event in pending.take() {
            output.bulk(
                output_frame(id, event.stream, event.text, event.skipped),
                Some(unsent.clone()),
            );
        }
    };
    let mut ended = [false, false];
    let mut exited = None;
    // When the process exited, if before a timeout or abort: then only what it left running held the pipes.
    let mut exited_before_interruption: Option<Duration> = None;
    let mut idle_until: Option<Instant> = None;
    let mut drain_cutoff: Option<Instant> = None;
    let mut timed_out = false;
    let mut aborted = false;
    let mut killed = false;
    let kill = |killed: &mut bool, exited: &Option<Exited>| {
        if !*killed {
            *killed = true;
            registered.kill(groups);
            if exited.as_ref().is_some_and(|exit| exit.result.is_ok()) {
                sys::kill_group_after_exit(pid);
            }
        }
    };
    if control.killed.load(Ordering::SeqCst) {
        kill(&mut killed, &exited);
    }
    loop {
        let now = Instant::now();
        // Node's timer stays armed until the command settles, including the grace period after exit.
        if !timed_out && deadline.is_some_and(|deadline| now >= deadline) {
            timed_out = true;
            kill(&mut killed, &exited);
        }
        // A kill reaches the command's session, not a descendant that left it (`setsid`). Once the process exited,
        // bound the post-interruption drain by a fixed wall-clock cutoff, independent of its output resetting the
        // idle grace.
        if drain_cutoff.is_none() && (timed_out || aborted || killed) && exited.is_some() {
            drain_cutoff = Some(now + INTERRUPTED_STDIO_DRAIN);
        }
        if exited.is_some()
            && (ended[0] && ended[1] || drain_cutoff.is_some_and(|cutoff| now >= cutoff))
        {
            break;
        }
        if idle_until.is_some_and(|idle| now >= idle) {
            // Silence while the link held a reader up is not the end of the output: allow a full grace after release.
            if let Some(until) = gate
                .as_ref()
                .and_then(|gate| gate.extend_grace(now, EXIT_STDIO_GRACE))
            {
                idle_until = Some(until);
            } else {
                // A descendant may hold the pipes open after the process exited; stop waiting for it.
                break;
            }
        }
        if let Some(pending) = &mut pending
            && !pending.is_empty()
            && now >= pending.next_send()
            && unsent.load(Ordering::SeqCst) == 0
        {
            deliver(pending);
        }
        let mut wait = Duration::from_secs(3600);
        if let Some(deadline) = deadline.filter(|_| !timed_out) {
            wait = wait.min(deadline.saturating_duration_since(now));
        }
        if let Some(idle) = idle_until {
            wait = wait.min(idle.saturating_duration_since(now));
        }
        if let Some(cutoff) = drain_cutoff {
            wait = wait.min(cutoff.saturating_duration_since(now));
        }
        if let Some(pending) = pending.as_ref().filter(|pending| !pending.is_empty()) {
            wait = wait.min(if unsent.load(Ordering::SeqCst) > 0 {
                UNSENT_POLL
            } else {
                pending.next_send().saturating_duration_since(now)
            });
        }
        match receiver.recv_timeout(wait) {
            Ok(Message::Data(stream, bytes)) => {
                emit(&mut pending, stream, decoders[stream].decode(&bytes, false));
                if let Some(spill) = &mut spill {
                    spill.push(&bytes, tmpdir);
                    if spill.failed.is_some() {
                        kill(&mut killed, &exited);
                    }
                }
                if exited.is_some() {
                    idle_until = Some(Instant::now() + EXIT_STDIO_GRACE);
                }
            }
            Ok(Message::Eof(stream)) => ended[stream] = true,
            Ok(Message::Exit(exit)) => {
                if !timed_out && !aborted {
                    exited_before_interruption = Some(started.elapsed());
                }
                // A kill during fork can miss a descendant that keeps writing.
                // Signal again immediately, before waiting for the pipes to drain.
                if killed && exit.result.is_ok() {
                    sys::kill_group_after_exit(pid);
                }
                if exit.result.is_err() {
                    kill(&mut killed, &exited);
                    idle_until = Some(Instant::now());
                } else {
                    idle_until = Some(Instant::now() + EXIT_STDIO_GRACE);
                }
                exited = Some(exit);
            }
            Ok(Message::Cancel) => {
                aborted = true;
                kill(&mut killed, &exited);
            }
            Ok(Message::Kill) => kill(&mut killed, &exited),
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => break,
        }
    }
    // Like Node destroying its streams: readers stop within 100 ms, so the pipes close even if a descendant still holds
    // them.
    stop.store(true, Ordering::SeqCst);
    drop(stdin_guard);
    let status = exited.map(|exit| {
        // Keep the pid reserved through the entire drain, including late aborts.
        if let Some(group) = registered.forget(groups) {
            group.release();
        }
        exit.reap()
    });
    emit(&mut pending, 0, decoders[0].decode(&[], true));
    emit(&mut pending, 1, decoders[1].decode(&[], true));
    if let Some(pending) = &mut pending
        && !pending.is_empty()
    {
        deliver(pending);
    }
    let spill_path = spill
        .as_ref()
        .filter(|spill| spill.failed.is_none())
        .and_then(|spill| spill.path.clone());
    // A timeout or abort carries the spill file and, when the process had exited before it, its exit code and run time.
    let interrupted = |code: &str| {
        let mut extra = json!({});
        if let Some(path) = &spill_path {
            extra["spillPath"] = json!(path);
        }
        if let (Some(after), Some(Ok(status))) = (exited_before_interruption, &status) {
            extra["exitCode"] = json!(sys::exit_code(*status));
            extra["exitedAfterMs"] = json!(after.as_millis() as u64);
        }
        Failure::new(code, code).extra(extra)
    };
    if timed_out {
        return Err(interrupted("timeout"));
    }
    if aborted {
        return Err(interrupted("aborted"));
    }
    if let Some(error) = spill.as_ref().and_then(|spill| spill.failed.clone()) {
        return Err(Failure::new(
            "unknown",
            format!("Failed to preserve complete shell output: {error}"),
        ));
    }
    let status = match status {
        Some(Ok(status)) => status,
        Some(Err(error)) => return Err(Failure::new("spawn_error", error)),
        None => {
            return Err(Failure::new(
                "spawn_error",
                "process did not report its exit",
            ));
        }
    };
    let mut result = json!({ "exitCode": sys::exit_code(status) });
    if let Some(path) = spill_path {
        result["spillPath"] = json!(path);
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::frame::read_frame;

    /// Run `argv` in `cwd` as `exec` request 1 until it settles: its result and its stdout.
    fn exec(
        argv: &[&str],
        cwd: &str,
        timeout: Option<Duration>,
        control: &Control,
    ) -> (Result<Value, Failure>, String) {
        let output = Arc::new(Output::default());
        let writer = {
            let output = output.clone();
            thread::spawn(move || {
                let mut bytes = Vec::new();
                output.run(&mut bytes);
                bytes
            })
        };
        let request = ExecRequest {
            command: None,
            argv: Some(argv.iter().map(|arg| arg.to_string()).collect()),
            cwd: cwd.into(),
            env: Map::new(),
            inherit_env: true,
            shell_path: None,
            timeout,
            spill: None,
            window: None,
            stdin: None,
        };
        let groups: Groups = Arc::new(Mutex::new(HashMap::new()));
        let result = run(1, request, &sys::tmpdir(), &output, control, &groups);
        output.close();
        let bytes = writer.join().unwrap();
        let mut frames = bytes.as_slice();
        let mut stdout = String::new();
        while let Some(frame) = read_frame(&mut frames).unwrap() {
            if frame.json["stream"] == "stdout" {
                stdout.push_str(&String::from_utf8(frame.payload).unwrap());
            }
        }
        (result, stdout)
    }

    #[test]
    fn a_command_reports_its_exit_code_and_output() {
        let argv: &[&str] = if cfg!(windows) {
            &["cmd.exe", "/c", "echo out& exit 3"]
        } else {
            &["sh", "-c", "echo out; exit 3"]
        };
        let (result, stdout) = exec(argv, &sys::tmpdir(), None, &Control::default());
        assert_eq!(result.unwrap()["exitCode"], 3);
        assert_eq!(stdout.trim(), "out");
    }

    #[cfg(unix)]
    const LEADER_PID_ENV: &str = "PI_ENV_TEST_LEADER_PID";
    #[cfg(unix)]
    const READY_FILE_ENV: &str = "PI_ENV_TEST_READY_FILE";
    #[cfg(unix)]
    const DETACHED_READY_ENV: &str = "PI_ENV_TEST_DETACHED_READY";
    #[cfg(unix)]
    const STEADY_READY_ENV: &str = "PI_ENV_TEST_STEADY_READY";

    #[cfg(unix)]
    #[test]
    #[ignore = "started by the_leader_stays_unreaped_while_a_descendant_holds_stdio"]
    fn leader_watcher() {
        let Ok(leader) = std::env::var(LEADER_PID_ENV) else {
            return;
        };
        let leader: i32 = leader.parse().unwrap();
        let ready = std::env::var(READY_FILE_ENV).unwrap();
        let alive_path = Path::new(&ready).with_file_name("alive.fifo");
        let stop_path = Path::new(&ready).with_file_name("stop");
        // Hold `alive.fifo` open for writing; the kernel closes it on process death even if zombied.
        let mut alive = OpenOptions::new().write(true).open(&alive_path).unwrap();
        let _ = alive.write_all(b"a");
        let mut stdout = std::io::stdout();
        let _ = stdout.write_all(b"tick\n");
        let _ = stdout.flush();
        if let Ok(mut fifo) = OpenOptions::new().write(true).open(&ready) {
            let _ = fifo.write_all(b"1\n");
        }
        // Stay alive until pgroup teardown (or `stop`), even after recording `reaped`, so `alive.fifo` EOF
        // unambiguously proves process-group kill rather than self-exit on leader reap.
        let mut reported_reaped = false;
        let deadline = Instant::now() + Duration::from_secs(60);
        while Instant::now() < deadline && !stop_path.exists() {
            // SAFETY: signal 0 only checks that the leader (including a zombie) still exists.
            if !reported_reaped && unsafe { libc::kill(leader, 0) } != 0 {
                let _ = stdout.write_all(b"reaped\n");
                let _ = stdout.flush();
                reported_reaped = true;
            }
            let _ = stdout.write_all(b"tick\n");
            let _ = stdout.flush();
            thread::sleep(Duration::from_millis(10));
        }
    }

    #[cfg(unix)]
    #[test]
    fn the_leader_stays_unreaped_while_a_descendant_holds_stdio() {
        use std::io::Read;
        use std::os::fd::AsRawFd;
        use std::os::unix::fs::OpenOptionsExt;

        struct Cleanup {
            folder: String,
            alive: Option<File>,
        }
        impl Drop for Cleanup {
            fn drop(&mut self) {
                // Signal exit via a file rather than killing a recorded PID (avoids PID-reuse risk).
                let _ = std::fs::write(Path::new(&self.folder).join("stop"), b"1");
                if let Some(mut alive) = self.alive.take() {
                    let deadline = Instant::now() + Duration::from_secs(1);
                    let mut buf = [0u8; 16];
                    while Instant::now() < deadline {
                        match alive.read(&mut buf) {
                            Ok(0) => break,
                            Ok(_) => {}
                            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                                thread::sleep(Duration::from_millis(10));
                            }
                            Err(_) => break,
                        }
                    }
                }
                let _ = std::fs::remove_dir_all(&self.folder);
            }
        }

        // A live parent (including a zombie) still owns its pid. Once reaped, the
        // background helper is reparented and the pid is no longer safe to signal.
        // Use this binary instead of forking `/bin/sleep` in a loop and synchronize
        // through a blocking FIFO before `exit 3` (zero CPU spin, no fork churn).
        let prefix = Path::new(&sys::tmpdir()).join("pi-env-leader-");
        let folder = sys::mkdtemp(&prefix.to_string_lossy()).unwrap();
        let ready = Path::new(&folder)
            .join("ready.fifo")
            .to_string_lossy()
            .into_owned();
        let alive_path = Path::new(&folder)
            .join("alive.fifo")
            .to_string_lossy()
            .into_owned();
        for path in [&ready, &alive_path] {
            let fifo = std::ffi::CString::new(path.as_str()).unwrap();
            // SAFETY: `fifo` is a valid NUL-terminated path in our temp directory.
            assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
        }
        let alive_reader = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NONBLOCK)
            .open(&alive_path)
            .unwrap();
        let mut cleanup = Cleanup {
            folder,
            alive: Some(alive_reader),
        };
        let helper = std::env::current_exe()
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let script = r#"PI_ENV_TEST_LEADER_PID="$$" PI_ENV_TEST_READY_FILE="$2" "$1" --ignored --exact exec::tests::leader_watcher & read _ < "$2"; exit 3"#;
        let started = Instant::now();
        let (result, stdout) = exec(
            &["sh", "-c", script, "sh", &helper, &ready],
            &cleanup.folder,
            Some(Duration::from_millis(1500)),
            &Control::default(),
        );
        assert!(stdout.contains("tick"), "watcher never ran: {stdout:?}");
        assert!(
            !stdout.contains("reaped"),
            "leader was reaped early: {stdout:?}"
        );
        let failure = result.unwrap_err().to_json();
        assert_eq!(failure["code"], "timeout");
        assert_eq!(failure["exitCode"], 3, "leader did not exit before timeout");
        // Verify timeout teardown closed the watcher's write end of `alive.fifo` (EOF even if zombied).
        let alive = cleanup.alive.as_mut().unwrap();
        let fd = alive.as_raw_fd();
        let mut saw_alive_byte = false;
        let mut saw_eof = false;
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            let mut buf = [0u8; 16];
            match alive.read(&mut buf) {
                Ok(0) if saw_alive_byte => {
                    saw_eof = true;
                    break;
                }
                Ok(0) => {}
                Ok(_) => saw_alive_byte = true,
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    let wait_ms = deadline
                        .saturating_duration_since(Instant::now())
                        .as_millis()
                        .min(50) as i32;
                    let mut pfd = libc::pollfd {
                        fd,
                        events: libc::POLLIN | libc::POLLHUP,
                        revents: 0,
                    };
                    // SAFETY: one valid pollfd for our open FIFO reader descriptor.
                    let _ = unsafe { libc::poll(&mut pfd, 1, wait_ms) };
                }
                Err(error) => panic!("reading alive.fifo failed: {error}"),
            }
        }
        assert!(saw_alive_byte, "watcher never opened alive.fifo");
        assert!(saw_eof, "timeout teardown left watcher holding alive.fifo");
        assert!(
            started.elapsed() < Duration::from_secs(10),
            "exec timeout and watcher FIFO EOF took {:?} (expected well before 60s watcher lifetime)",
            started.elapsed()
        );
        cleanup.alive.take();
    }

    #[cfg(unix)]
    #[test]
    #[ignore = "started by a_timeout_bounds_the_drain_from_a_detached_writer"]
    fn detached_writer() {
        let Ok(ready) = std::env::var(DETACHED_READY_ENV) else {
            return;
        };
        // Leave the command's session, as a daemonized descendant does; stdout stays the command's pipe.
        // SAFETY: `setsid` takes no arguments and only affects this process.
        assert!(unsafe { libc::setsid() } >= 0, "setsid failed");
        let mut ready = OpenOptions::new().write(true).open(ready).unwrap();
        let _ = ready.write_all(b"1\n");
        drop(ready);
        let mut stdout = std::io::stdout();
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if stdout.write_all(b"tick\n").is_err() || stdout.flush().is_err() {
                return;
            }
            thread::sleep(Duration::from_millis(10));
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_timeout_bounds_the_drain_from_a_detached_writer() {
        let prefix = Path::new(&sys::tmpdir()).join("pi-env-detached-");
        let folder = sys::mkdtemp(&prefix.to_string_lossy()).unwrap();
        let ready = Path::new(&folder)
            .join("ready.fifo")
            .to_string_lossy()
            .into_owned();
        let fifo = std::ffi::CString::new(ready.as_str()).unwrap();
        // SAFETY: `fifo` is a valid NUL-terminated path in our temp directory.
        assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
        let helper = std::env::current_exe()
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let script = r#"PI_ENV_TEST_DETACHED_READY="$2" "$1" --ignored --exact exec::tests::detached_writer & read _ < "$2"; sleep 5"#;
        let started = Instant::now();
        let (result, stdout) = exec(
            &["sh", "-c", script, "sh", &helper, &ready],
            &folder,
            Some(Duration::from_millis(1500)),
            &Control::default(),
        );
        let elapsed = started.elapsed();
        let _ = std::fs::remove_dir_all(&folder);
        assert!(
            stdout.contains("tick"),
            "detached writer never wrote: {stdout:?}"
        );
        let failure = result.unwrap_err().to_json();
        assert_eq!(failure["code"], "timeout");
        assert!(
            elapsed < Duration::from_millis(3500),
            "timeout waited {elapsed:?} for a detached writer that writes for 5 s"
        );
    }

    #[test]
    fn exec_request_rejects_invalid_timeout_and_window_interval() {
        // 1e22 ms is past Unix's Instant range (i64 seconds), not Windows' (u64 seconds).
        let huge: &[f64] = if cfg!(unix) { &[1e30, 1e22] } else { &[1e30] };
        let mut bad_values = vec![json!(-1), json!("5")];
        for &value in huge {
            bad_values.push(json!(value));
        }
        for bad in bad_values {
            let request = json!({
                "command": "echo hi",
                "cwd": sys::tmpdir(),
                "timeoutMs": bad
            });
            assert_eq!(
                ExecRequest::from_json(&request, Vec::new())
                    .unwrap_err()
                    .code,
                "EINVAL",
                "{bad}"
            );
            let request = json!({
                "command": "echo hi",
                "cwd": sys::tmpdir(),
                "window": {
                    "maxBytes": 1000,
                    "maxLines": 20,
                    "minIntervalMs": bad,
                    "bytesPerSecond": 1000
                }
            });
            assert_eq!(
                ExecRequest::from_json(&request, Vec::new())
                    .unwrap_err()
                    .code,
                "EINVAL",
                "{bad}"
            );
        }
        let ok = ExecRequest::from_json(
            &json!({
                "command": "echo hi",
                "cwd": sys::tmpdir(),
                "timeoutMs": 0
            }),
            Vec::new(),
        )
        .unwrap();
        assert_eq!(ok.timeout, Some(Duration::ZERO));
        assert_eq!(ok.stdin, None);
        let omitted = ExecRequest::from_json(
            &json!({
                "command": "echo hi",
                "cwd": sys::tmpdir()
            }),
            Vec::new(),
        )
        .unwrap();
        assert_eq!(omitted.timeout, None);
        assert_eq!(omitted.stdin, None);
        let with_stdin = ExecRequest::from_json(
            &json!({
                "command": "cat",
                "cwd": sys::tmpdir(),
                "hasStdin": true
            }),
            b"secret-payload".to_vec(),
        )
        .unwrap();
        assert_eq!(
            with_stdin.stdin.as_deref(),
            Some(b"secret-payload".as_slice())
        );
    }

    #[cfg(unix)]
    #[test]
    fn writes_stdin_payload_to_child_process() {
        let output = Arc::new(Output::default());
        let writer = {
            let output = output.clone();
            thread::spawn(move || {
                let mut bytes = Vec::new();
                output.run(&mut bytes);
                bytes
            })
        };
        let request = ExecRequest {
            command: None,
            argv: Some(vec!["cat".into()]),
            cwd: sys::tmpdir(),
            env: Map::new(),
            inherit_env: true,
            shell_path: None,
            timeout: Some(Duration::from_secs(5)),
            spill: None,
            window: None,
            stdin: Some(b"hello from daemon stdin\n".to_vec()),
        };
        let groups: Groups = Arc::new(Mutex::new(HashMap::new()));
        let result = run(
            1,
            request,
            &sys::tmpdir(),
            &output,
            &Control::default(),
            &groups,
        );
        output.close();
        let bytes = writer.join().unwrap();
        let mut frames = bytes.as_slice();
        let mut stdout = String::new();
        while let Some(frame) = read_frame(&mut frames).unwrap() {
            if frame.json["stream"] == "stdout" {
                stdout.push_str(&String::from_utf8(frame.payload).unwrap());
            }
        }
        assert_eq!(result.unwrap()["exitCode"], 0);
        assert_eq!(stdout, "hello from daemon stdin\n");
    }

    #[test]
    fn running_rejects_u32_overflow_as_ebadf() {
        let requests: Mutex<HashMap<u32, Arc<u32>>> = Mutex::new(HashMap::new());
        requests.lock().unwrap().insert(1, Arc::new(42));
        assert_eq!(
            *running(&requests, &json!({ "target": 1 }), "terminal").unwrap(),
            42
        );
        let overflow = (1u64 << 32) + 1;
        assert_eq!(
            running(&requests, &json!({ "target": overflow }), "terminal")
                .unwrap_err()
                .code,
            "EBADF"
        );
        assert_eq!(
            running(&requests, &json!({ "target": u64::MAX }), "process")
                .unwrap_err()
                .code,
            "EBADF"
        );
        assert_eq!(
            running(&requests, &json!({ "target": -1 }), "process")
                .unwrap_err()
                .code,
            "EINVAL"
        );
        assert_eq!(
            running(&requests, &json!({}), "process").unwrap_err().code,
            "EINVAL"
        );
    }

    #[cfg(unix)]
    #[test]
    fn stdin_command_avoids_stdout_deadlock_and_respects_timeout_and_cancel() {
        let run_stdin_command = |program: &str,
                                 args: Vec<String>,
                                 stdin_command: String,
                                 timeout: Option<Duration>,
                                 control: &Control|
         -> (Result<Value, Failure>, String, Groups) {
            let output = Arc::new(Output::default());
            let writer = {
                let output = output.clone();
                thread::spawn(move || {
                    let mut bytes = Vec::new();
                    output.run(&mut bytes);
                    bytes
                })
            };
            let request = ExecRequest {
                command: None,
                argv: None,
                cwd: sys::tmpdir(),
                env: Map::new(),
                inherit_env: true,
                shell_path: None,
                timeout,
                spill: None,
                window: None,
                stdin: None,
            };
            let groups: Groups = Arc::new(Mutex::new(HashMap::new()));
            let program = program.to_string();
            let result = run_with_command(
                1,
                request,
                &sys::tmpdir(),
                &output,
                control,
                &groups,
                |req| {
                    Ok(CommandLaunch {
                        program,
                        args,
                        stdin_command: Some(stdin_command),
                        env: std::borrow::Cow::Borrowed(&req.env),
                    })
                },
            );
            output.close();
            let bytes = writer.join().unwrap();
            let mut frames = bytes.as_slice();
            let mut stdout = String::new();
            while let Some(frame) = read_frame(&mut frames).unwrap() {
                if frame.json["stream"] == "stdout" {
                    stdout.push_str(&String::from_utf8(frame.payload).unwrap());
                }
            }
            (result, stdout, groups)
        };

        // 1. A large stdin_command (> pipe capacity) that writes > 256 KiB to stdout while sh -s is still reading
        //    stdin would deadlock if stdin were written synchronously before stdout readers started.
        let line = format!("printf '%01024d\\n' 1; # {}\n", "x".repeat(900));
        let script = line.repeat(300);
        assert!(script.len() > 256 * 1024);
        let (result, stdout, groups) = run_stdin_command(
            "sh",
            vec!["-s".into()],
            script,
            Some(Duration::from_secs(20)),
            &Control::default(),
        );
        assert_eq!(result.unwrap()["exitCode"], 0);
        assert!(stdout.len() >= 300_000, "stdout len {}", stdout.len());
        assert!(groups.lock().unwrap().is_empty());

        // 2. A blocked stdin_command write to a process that never reads stdin respects timeout.
        let big = "a".repeat(512 * 1024);
        let started = Instant::now();
        let (result, _, groups) = run_stdin_command(
            "sleep",
            vec!["30".into()],
            big.clone(),
            Some(Duration::from_millis(200)),
            &Control::default(),
        );
        assert_eq!(result.unwrap_err().code, "timeout");
        assert!(started.elapsed() < Duration::from_secs(5));
        assert!(groups.lock().unwrap().is_empty());

        // 3. A blocked stdin_command write also respects explicit cancel.
        let control = Arc::new(Control::default());
        let cancel_control = control.clone();
        let canceller = thread::spawn(move || {
            thread::sleep(Duration::from_millis(100));
            cancel_control.cancel(false);
        });
        let started = Instant::now();
        let (result, _, groups) =
            run_stdin_command("sleep", vec!["30".into()], big, None, &control);
        canceller.join().unwrap();
        assert_eq!(result.unwrap_err().code, "aborted");
        assert!(started.elapsed() < Duration::from_secs(5));
        assert!(groups.lock().unwrap().is_empty());
    }

    #[cfg(unix)]
    #[test]
    #[ignore = "started by a_timeout_after_the_process_exited_reports_its_exit_code_and_run_time"]
    fn steady_writer() {
        let Ok(ready) = std::env::var(STEADY_READY_ENV) else {
            return;
        };
        let mut ready = OpenOptions::new().write(true).open(ready).unwrap();
        let _ = ready.write_all(b"1\n");
        drop(ready);
        let mut stdout = std::io::stdout();
        let deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < deadline {
            if stdout.write_all(b"tick\n").is_err() || stdout.flush().is_err() {
                return;
            }
            thread::sleep(Duration::from_millis(10));
        }
    }

    // pi #11613: a timeout after the process exited, while what it left running kept writing, keeps its exit code.
    #[cfg(unix)]
    #[test]
    fn a_timeout_after_the_process_exited_reports_its_exit_code_and_run_time() {
        let prefix = Path::new(&sys::tmpdir()).join("pi-env-steady-");
        let folder = sys::mkdtemp(&prefix.to_string_lossy()).unwrap();
        let ready = Path::new(&folder)
            .join("ready.fifo")
            .to_string_lossy()
            .into_owned();
        let fifo = std::ffi::CString::new(ready.as_str()).unwrap();
        // SAFETY: `fifo` is a valid NUL-terminated path in our temp directory.
        assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
        let helper = std::env::current_exe()
            .unwrap()
            .to_string_lossy()
            .into_owned();
        // Synchronize on a FIFO and write from this binary rather than forking `/bin/sleep` in a loop so macOS
        // scheduling jitter cannot stall stdout past `EXIT_STDIO_GRACE`.
        let script = r#"PI_ENV_TEST_STEADY_READY="$2" "$1" --ignored --exact exec::tests::steady_writer & read _ < "$2"; sleep 0.2; exit 3"#;
        let timeout = Some(Duration::from_millis(1500));
        let (result, _) = exec(
            &["sh", "-c", script, "sh", &helper, &ready],
            &folder,
            timeout,
            &Control::default(),
        );
        let _ = std::fs::remove_dir_all(&folder);
        let failure = result.unwrap_err().to_json();
        assert_eq!(failure["code"], "timeout");
        assert_eq!(failure["exitCode"], 3);
        let after = failure["exitedAfterMs"].as_u64().unwrap();
        // From 100: the shell already runs while `spawn` returns, and the clock starts after that.
        assert!((100..1500).contains(&after), "exited after {after} ms");
    }

    #[cfg(unix)]
    #[test]
    fn a_timeout_while_the_process_runs_reports_no_exit() {
        let timeout = Some(Duration::from_millis(200));
        let (result, _) = exec(
            &["sleep", "5"],
            &sys::tmpdir(),
            timeout,
            &Control::default(),
        );
        let failure = result.unwrap_err().to_json();
        assert_eq!(failure["code"], "timeout");
        assert!(failure.get("exitCode").is_none());
    }

    /// Start a program that runs for half a minute, in its group.
    fn long_running() -> (Child, sys::Group) {
        let tmpdir = sys::tmpdir();
        let launch = Launch {
            cwd: &tmpdir,
            env: &Map::new(),
            inherit_env: true,
        };
        let (program, args) = if cfg!(windows) {
            ("cmd.exe", ["/c", "ping -n 30 127.0.0.1 >nul"].as_slice())
        } else {
            ("sleep", ["30"].as_slice())
        };
        let args: Vec<String> = args.iter().map(|arg| arg.to_string()).collect();
        sys::spawn(program, &args, &launch, Input::Null).unwrap()
    }

    #[test]
    fn a_registration_ends_and_forgets_only_its_own_group() {
        let groups: Groups = Arc::new(Mutex::new(HashMap::new()));
        let (mut first_child, group) = long_running();
        let first = register(&groups, group);
        let (mut second_child, group) = long_running();
        let second = register(&groups, group);
        first.end(&groups);
        first_child.wait().unwrap();
        // Forgotten, the first registration reaches nothing, also once its pid names another program.
        first.kill(&groups);
        thread::sleep(Duration::from_millis(200));
        assert!(
            second_child.try_wait().unwrap().is_none(),
            "the second command runs"
        );
        assert_eq!(groups.lock().unwrap().len(), 1);
        kill_all(&groups);
        second_child.wait().unwrap();
        assert!(second.forget(&groups).is_some());
        assert!(groups.lock().unwrap().is_empty());
    }

    #[test]
    fn spill_cleans_up_temp_dir_on_start_and_mid_spill_write_failures() {
        let prefix = Path::new(&sys::tmpdir()).join("pi-env-spill-cleanup-");
        let root = sys::mkdtemp(&prefix.to_string_lossy()).unwrap();

        // 1. Failure opening the spill file after `mkdtemp` removes the created directory.
        let mut spill = Spill {
            after_bytes: 1,
            after_lines: 100,
            seen_bytes: 0,
            seen_newlines: 0,
            prefix: vec![b"seed".to_vec()],
            file: None,
            dir: None,
            path: None,
            failed: None,
        };
        assert!(
            spill
                .start_with(&root, |_| Err(std::io::Error::other("open failed")))
                .is_err()
        );
        assert!(spill.file.is_none());
        assert!(spill.dir.is_none());
        assert!(spill.path.is_none());
        assert_eq!(std::fs::read_dir(&root).unwrap().count(), 0);

        // 2. Failure flushing prefix chunks drops the file handle before removing the directory.
        let mut spill = Spill {
            after_bytes: 1,
            after_lines: 100,
            seen_bytes: 0,
            seen_newlines: 0,
            prefix: vec![b"seed".to_vec()],
            file: None,
            dir: None,
            path: None,
            failed: None,
        };
        assert!(
            spill
                .start_with(&root, |path| {
                    File::create(path)?;
                    File::open(path)
                })
                .is_err()
        );
        assert!(spill.file.is_none());
        assert!(spill.dir.is_none());
        assert!(spill.path.is_none());
        assert_eq!(std::fs::read_dir(&root).unwrap().count(), 0);

        // 3. Mid-spill write_all failure drops the file handle, deletes the temp dir, and clears path.
        let mut spill = Spill {
            after_bytes: 2,
            after_lines: 100,
            seen_bytes: 0,
            seen_newlines: 0,
            prefix: Vec::new(),
            file: None,
            dir: None,
            path: None,
            failed: None,
        };
        spill.push(b"abc", &root);
        let path = spill.path.clone().expect("spill started");
        assert!(Path::new(&path).exists());
        // Replace with a read-only handle so the next `write_all` deterministically fails.
        spill.file = Some(File::open(&path).unwrap());
        spill.push(b"more", &root);
        assert!(spill.failed.is_some());
        assert!(spill.file.is_none());
        assert!(spill.dir.is_none());
        assert!(spill.path.is_none());
        assert!(!Path::new(&path).exists());
        assert_eq!(std::fs::read_dir(&root).unwrap().count(), 0);

        // Later chunks after failure are ignored and create no new temp dirs.
        spill.push(b"after-failure", &root);
        assert_eq!(std::fs::read_dir(&root).unwrap().count(), 0);

        let _ = std::fs::remove_dir_all(&root);
    }

    /// Commands whose grandchild outlives its parent, which a walk of the process tree from the command's pid misses.
    #[cfg(windows)]
    mod orphans {
        use super::*;
        use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
        use std::process::{Command, Stdio};
        use windows_sys::Win32::Foundation::{FALSE, WAIT_OBJECT_0, WAIT_TIMEOUT};
        use windows_sys::Win32::System::Threading::{
            OpenProcess, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE, TerminateProcess,
            WaitForSingleObject,
        };

        /// The environment variable naming the file `grandchild_process` writes its pid to.
        const PID_FILE: &str = "PI_ENV_TEST_GRANDCHILD_PID";

        /// Not a test: the grandchild the commands below start, this test binary run again. It writes its pid to the
        /// file `PID_FILE` names, then sleeps for a minute. A script interpreter would be slower to start: Windows
        /// PowerShell took over 20 s on CI's ARM runner, past the deadlines of these tests.
        #[test]
        #[ignore = "started by the other tests of this module"]
        fn grandchild_process() {
            let Ok(path) = std::env::var(PID_FILE) else {
                return;
            };
            // Renamed into place, so a reader never sees it half written.
            let draft = format!("{path}.tmp");
            std::fs::write(&draft, std::process::id().to_string()).unwrap();
            std::fs::rename(&draft, &path).unwrap();
            thread::sleep(Duration::from_secs(60));
        }

        /// Starts the grandchild through a `cmd` that exits at once, so its parent is gone.
        const ORPHAN: &str = "cmd /c start \"\" /b %GRANDCHILD%\r\n";

        /// Starts the grandchild as a child of the command.
        const CHILD: &str = "start \"\" /b %GRANDCHILD%\r\n";

        /// Keeps the command running for a minute.
        const WAIT: &str = "ping -n 60 127.0.0.1 >nul\r\n";

        /// A folder with `command.cmd`, which runs `lines`; `%GRANDCHILD%` in them starts `grandchild_process`, which
        /// writes its pid to `pid` in the folder.
        fn scripts(lines: &str) -> String {
            let prefix = std::env::temp_dir().join("pi-env-orphans-");
            let folder = sys::mkdtemp(&prefix.to_string_lossy()).unwrap();
            let binary = std::env::current_exe().unwrap();
            let grandchild = format!(
                "\"{}\" --ignored --exact exec::tests::orphans::grandchild_process",
                binary.display()
            );
            std::fs::write(
                Path::new(&folder).join("command.cmd"),
                format!(
                    "@echo off\r\nset \"{PID_FILE}=%~dp0pid\"\r\nset GRANDCHILD={grandchild}\r\n{lines}"
                ),
            )
            .unwrap();
            folder
        }

        fn command(folder: &str) -> String {
            format!("{folder}\\command.cmd")
        }

        /// The running grandchild, once it wrote its pid.
        fn grandchild(folder: &str) -> OwnedHandle {
            let path = Path::new(folder).join("pid");
            let deadline = Instant::now() + Duration::from_secs(30);
            loop {
                if let Some(pid) = std::fs::read_to_string(&path)
                    .ok()
                    .and_then(|text| text.trim().parse::<u32>().ok())
                {
                    // SAFETY: a plain process query; the handle is owned from here.
                    let handle =
                        unsafe { OpenProcess(PROCESS_SYNCHRONIZE | PROCESS_TERMINATE, FALSE, pid) };
                    assert!(!handle.is_null(), "the grandchild runs");
                    // SAFETY: a valid process handle this function owns.
                    return unsafe { OwnedHandle::from_raw_handle(handle as _) };
                }
                assert!(Instant::now() < deadline, "the grandchild did not start");
                thread::sleep(Duration::from_millis(50));
            }
        }

        /// Whether `process` has ended within `wait`; one still running is killed, so no test leaves it behind.
        fn ended(process: &OwnedHandle, wait: Duration) -> bool {
            let handle = process.as_raw_handle() as _;
            // SAFETY: a valid process handle.
            let waited = unsafe { WaitForSingleObject(handle, wait.as_millis() as u32) };
            if waited == WAIT_TIMEOUT {
                // SAFETY: as above.
                unsafe {
                    TerminateProcess(handle, 1);
                    WaitForSingleObject(handle, 5000);
                }
            }
            waited == WAIT_OBJECT_0
        }

        #[test]
        fn an_abort_kills_what_the_command_started_also_after_its_parent_exited() {
            let folder = scripts(&format!("{ORPHAN}{WAIT}"));
            let control = Arc::new(Control::default());
            let running = {
                let (folder, control) = (folder.clone(), control.clone());
                thread::spawn(move || {
                    exec(
                        &["cmd.exe", "/c", command(&folder).as_str()],
                        &folder,
                        None,
                        &control,
                    )
                    .0
                })
            };
            let grandchild = grandchild(&folder);
            control.cancel(false);
            assert_eq!(running.join().unwrap().unwrap_err().code, "aborted");
            assert!(ended(&grandchild, Duration::from_secs(5)));
            let _ = std::fs::remove_dir_all(&folder);
        }

        #[test]
        fn a_timeout_kills_what_the_command_started_also_after_its_parent_exited() {
            let folder = scripts(&format!("{ORPHAN}{WAIT}"));
            let running = {
                let folder = folder.clone();
                thread::spawn(move || {
                    let timeout = Some(Duration::from_secs(10));
                    let control = Control::default();
                    exec(
                        &["cmd.exe", "/c", command(&folder).as_str()],
                        &folder,
                        timeout,
                        &control,
                    )
                    .0
                })
            };
            let grandchild = grandchild(&folder);
            assert_eq!(running.join().unwrap().unwrap_err().code, "timeout");
            assert!(ended(&grandchild, Duration::from_secs(5)));
            let _ = std::fs::remove_dir_all(&folder);
        }

        #[test]
        fn what_a_command_leaves_in_the_background_keeps_running() {
            let folder = scripts(ORPHAN);
            let command = command(&folder);
            let argv = ["cmd.exe", "/c", command.as_str()];
            let (result, _) = exec(&argv, &folder, None, &Control::default());
            assert_eq!(result.unwrap()["exitCode"], 0);
            // It starts after the command settled: one killed with the command's job never writes its pid.
            let grandchild = grandchild(&folder);
            assert!(!ended(&grandchild, Duration::from_millis(500)));
            let _ = std::fs::remove_dir_all(&folder);
        }

        #[test]
        fn a_running_command_ends_with_the_daemon() {
            let folder = scripts(&format!("{ORPHAN}{WAIT}"));
            let launch = Launch {
                cwd: &folder,
                env: &Map::new(),
                inherit_env: true,
            };
            let (mut child, group) = sys::spawn(
                "cmd.exe",
                &["/c".into(), command(&folder)],
                &launch,
                Input::Null,
            )
            .unwrap();
            let grandchild = grandchild(&folder);
            // The daemon's handle closes when it ends, however it ends.
            drop(group);
            assert!(ended(&grandchild, Duration::from_secs(5)));
            child.wait().unwrap();
            let _ = std::fs::remove_dir_all(&folder);
        }

        #[test]
        fn ending_a_group_kills_the_programs_children_outside_its_job() {
            // A child outside the job, as a packaged (MSIX) program's are: here one started before the assignment.
            let folder = scripts(&format!("{CHILD}{WAIT}"));
            let mut child = Command::new("cmd.exe")
                .args(["/c", &command(&folder)])
                .current_dir(&folder)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .unwrap();
            let grandchild = grandchild(&folder);
            let group = sys::group(&child).unwrap();
            group.end();
            assert!(ended(&grandchild, Duration::from_secs(5)));
            child.wait().unwrap();
            let _ = std::fs::remove_dir_all(&folder);
        }
    }
}
