//! `pty`: a program in a pseudo-terminal, for interactive terminals. Unlike `exec`, output is the terminal's raw
//! bytes, and the program reads input: `ptyWrite`, `ptyResize` and `ptyForeground` address the running `pty` request by
//! its id. A `pty` with `keep` runs under a holder instead (kept/).
//!
//! The pseudo-terminal itself differs per system (`unix.rs`: `openpty`; `windows.rs`: ConPTY with the bundled console
//! host, `conpty.rs`); both offer the same names: `spawn` and `Pty`.

use crate::errors::Failure;
use crate::exec::{Control, Ending, Groups, Message, register, running, start_waiter};
use crate::frame::{EVENT, Frame};
use crate::input::{self, Flow};
use crate::output::{Gate, Output};
use crate::sys::PipeWriter;
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::fs::File;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

#[cfg(unix)]
mod unix;
#[cfg(unix)]
pub use unix::*;

#[cfg(windows)]
mod conpty;
#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub use windows::*;

/// After the program exits, output still arriving is collected until this much silence.
pub const EXIT_GRACE: Duration = Duration::from_millis(100);
/// Largest terminal size accepted, in cells.
const MAX_CELLS: u64 = 4096;

/// What `ptyWrite`, `ptyResize` and `ptyForeground` reach: the terminal of one running `pty` request, or an attachment
/// to a kept terminal (`pty` with `keep`, `ptyAttach`), whose holder does the work.
pub enum Terminal {
    Own(Own),
    Kept(crate::kept::Attachment),
}

/// The terminal a `pty` request without `keep` runs its program in.
pub struct Own {
    input: Sender<input::Write>,
    flow: Flow,
    pty: Pty,
}

/// Running terminals by the id of their `pty` request.
pub type Terminals = Arc<Mutex<HashMap<u32, Arc<Terminal>>>>;

pub struct PtyRequest {
    argv: Option<Vec<String>>,
    pub cwd: String,
    env: Map<String, Value>,
    inherit_env: bool,
    pub cols: u16,
    pub rows: u16,
    input_ack: bool,
}

/// A program just started in a terminal of its own: the terminal, its output and input, the program and its group. The
/// output ends once no program holds the terminal: Linux reports `EIO` then, and a released Windows console ends.
pub struct Started {
    pub pty: Pty,
    pub reader: File,
    pub writer: PipeWriter<File>,
    pub child: crate::sys::Child,
    pub group: crate::sys::Group,
}

/// What is in front of the terminal, as `ptyForeground` reports it. Unix tells the program from a job; Windows can't.
pub enum Foreground {
    /// The program itself: a shell at its prompt.
    #[cfg_attr(windows, allow(dead_code))]
    Program,
    /// A job the program started (a shell's editor or build): its process group and its leader's name if known.
    #[cfg_attr(windows, allow(dead_code))]
    Job { pid: u32, name: Option<String> },
    /// The system cannot tell (Windows has no process groups): a job may be running.
    #[cfg_attr(unix, allow(dead_code))]
    Unknown,
}

/// `ptyForeground`'s answer: `{ kind: "program" }`, `{ kind: "job", pid, name }` or `{ kind: "unknown" }`.
pub fn foreground_json(foreground: Foreground) -> Value {
    match foreground {
        Foreground::Program => json!({ "kind": "program" }),
        Foreground::Job { pid, name } => json!({ "kind": "job", "pid": pid, "name": name }),
        Foreground::Unknown => json!({ "kind": "unknown" }),
    }
}

fn size(json: &Value, key: &str) -> Result<u16, Failure> {
    match json[key].as_u64() {
        Some(value) if (1..=MAX_CELLS).contains(&value) => Ok(value as u16),
        _ => Err(Failure::new(
            "EINVAL",
            format!("{key} must be between 1 and {MAX_CELLS}"),
        )),
    }
}

impl PtyRequest {
    pub fn from_json(json: &Value) -> Result<PtyRequest, Failure> {
        Ok(PtyRequest {
            argv: crate::exec::argv(json)?,
            cwd: json["cwd"]
                .as_str()
                .ok_or_else(|| Failure::new("EINVAL", "pty needs cwd"))?
                .to_string(),
            env: json["env"].as_object().cloned().unwrap_or_default(),
            inherit_env: json["inheritEnv"].as_bool().unwrap_or(true),
            cols: size(json, "cols")?,
            rows: size(json, "rows")?,
            input_ack: json["inputAck"].as_bool().unwrap_or(false),
        })
    }
}

fn find(terminals: &Terminals, json: &Value) -> Result<Arc<Terminal>, Failure> {
    running(terminals, json, "terminal")
}

/// Queue input for the terminal; it is written in the order it arrives, without holding up other requests.
pub fn write(
    terminals: &Terminals,
    json: &Value,
    payload: Vec<u8>,
    id: u32,
    output: &Arc<Output>,
) -> Result<Option<Value>, Failure> {
    match &*find(terminals, json)? {
        Terminal::Own(terminal) => {
            let ack = input::confirmed(&terminal.flow, payload.len(), id, output)?;
            let confirmed = ack.is_some();
            input::send(
                &terminal.input,
                input::Write {
                    bytes: payload,
                    ack,
                },
                confirmed,
            )
        }
        Terminal::Kept(attachment) => attachment.write(payload, id, output),
    }
}

/// Change the terminal's size.
pub fn resize(terminals: &Terminals, json: &Value) -> Result<Value, Failure> {
    let terminal = find(terminals, json)?;
    let (cols, rows) = (size(json, "cols")?, size(json, "rows")?);
    match &*terminal {
        Terminal::Own(terminal) => {
            terminal.pty.resize(cols, rows)?;
            Ok(json!({}))
        }
        Terminal::Kept(attachment) => attachment.resize(cols, rows),
    }
}

/// What is in the terminal's foreground (`foreground_json`): the program itself (a shell at its prompt), a job it
/// started (an editor), or unknown. `None` when the holder of a kept terminal answers request `id` itself, later.
pub fn foreground(terminals: &Terminals, json: &Value, id: u32) -> Result<Option<Value>, Failure> {
    let terminal = find(terminals, json)?;
    match &*terminal {
        Terminal::Own(terminal) => Ok(Some(foreground_json(terminal.pty.foreground()?))),
        Terminal::Kept(attachment) => attachment.foreground(id).map(|()| None),
    }
}

type IoTask = Box<dyn FnOnce() + Send>;
type ThreadSpawner = fn(IoTask) -> std::io::Result<thread::JoinHandle<()>>;
type WaiterSpawner = fn(
    crate::sys::Child,
    Option<Ending>,
    Sender<Message>,
) -> Result<(), (crate::sys::Child, std::io::Error)>;

struct IoSpawns {
    reader: ThreadSpawner,
    writer: ThreadSpawner,
    waiter: WaiterSpawner,
}

impl IoSpawns {
    const REAL: IoSpawns = IoSpawns {
        reader: |task| thread::Builder::new().spawn(task),
        writer: |task| thread::Builder::new().spawn(task),
        waiter: start_waiter,
    };
}

/// Run the program in a new terminal, sending a `started` event and then its output, until it exits.
pub fn run(
    id: u32,
    request: PtyRequest,
    output: &Arc<Output>,
    control: &Control,
    groups: &Groups,
    terminals: &Terminals,
) -> Result<Value, Failure> {
    run_with(
        id,
        request,
        output,
        control,
        groups,
        terminals,
        IoSpawns::REAL,
    )
}

fn run_with(
    id: u32,
    request: PtyRequest,
    output: &Arc<Output>,
    control: &Control,
    groups: &Groups,
    terminals: &Terminals,
    spawns: IoSpawns,
) -> Result<Value, Failure> {
    let (sender, receiver) = mpsc::channel();
    control.attach(sender.clone());
    if control.aborted.load(Ordering::SeqCst) {
        return Err(Failure::new("aborted", "aborted"));
    }
    if !std::path::Path::new(&request.cwd).exists() {
        return Err(Failure::new(
            "spawn_error",
            format!("Working directory does not exist: {}", request.cwd),
        ));
    }
    let Started {
        pty,
        reader,
        mut writer,
        child,
        group,
    } = spawn(&request)?;
    let pid = child.id();
    // When the program exits, what is left in its group (a Unix session, a Windows job) is ended before it is reaped,
    // as the jobs of a terminal that closes are: a background job does not outlive it.
    let registered = register(groups, group);
    let (input, inputs) = mpsc::channel::<input::Write>();
    let stop = Arc::new(AtomicBool::new(false));
    // A thread that cannot start (a task limit) fails the terminal; the started program is killed and reaped,
    // already-started I/O threads are joined, and the terminal is dropped outside any mutex lock.
    let abandon = |mut child: crate::sys::Child,
                   reader: Option<thread::JoinHandle<()>>,
                   writer: Option<thread::JoinHandle<()>>,
                   writer_pipe: Option<PipeWriter<File>>,
                   input: Sender<input::Write>,
                   pty: Pty,
                   error: std::io::Error| {
        stop.store(true, Ordering::SeqCst);
        registered.end(groups);
        // Close every PTY master descriptor before waiting for exit: on macOS, an exiting child's
        // `ttyclose` can wait for the master side to close, which would deadlock `wait_for_exit`.
        drop(input);
        drop(writer_pipe);
        if let Some(reader) = reader {
            let _ = reader.join();
        }
        if let Some(writer) = writer {
            let _ = writer.join();
        }
        drop(pty);
        if crate::sys::wait_for_exit(&mut child).is_ok() {
            crate::sys::kill_group_after_exit(pid);
        }
        let _ = child.wait();
        Failure::new("spawn_error", error.to_string())
    };
    // Like a full pipe: a program that writes faster than the link waits.
    let gate = Gate::new(output);
    let started = {
        let sender = sender.clone();
        let stop = stop.clone();
        let gate = gate.clone();
        (spawns.reader)(Box::new(move || {
            crate::sys::read_pipe(reader, &stop, |bytes| {
                gate.pass(&stop, || {
                    sender.send(Message::Data(0, bytes.to_vec())).is_ok()
                })
            });
            let _ = sender.send(Message::Eof(0));
        }))
    };
    let reader = match started {
        Ok(reader) => reader,
        Err(error) => return Err(abandon(child, None, None, Some(writer), input, pty, error)),
    };
    let started = {
        let stop = stop.clone();
        (spawns.writer)(Box::new(move || {
            for write in inputs {
                if !writer.write_all(&write.bytes, &stop) {
                    return;
                }
                write.succeeded();
            }
        }))
    };
    let writer = match started {
        Ok(writer) => writer,
        Err(error) => return Err(abandon(child, Some(reader), None, None, input, pty, error)),
    };
    let ending = Ending {
        groups: groups.clone(),
        registered,
    };
    if let Err((child, error)) = (spawns.waiter)(child, Some(ending), sender.clone()) {
        return Err(abandon(
            child,
            Some(reader),
            Some(writer),
            None,
            input,
            pty,
            error,
        ));
    }
    terminals.lock().unwrap().insert(
        id,
        Arc::new(Terminal::Own(Own {
            input,
            flow: Flow::new(request.input_ack),
            pty,
        })),
    );
    output.control(Frame::new(
        EVENT,
        id,
        json!({ "kind": "started", "pid": pid }),
    ));
    drop(sender);

    let mut status = None;
    let mut ended = false;
    let mut idle_until: Option<Instant> = None;
    let mut aborted = false;
    let mut killed = false;
    let kill = |killed: &mut bool| {
        if !*killed {
            *killed = true;
            // Only while its registration stands: the waiter forgets it under the lock before reaping it.
            registered.kill(groups);
        }
    };
    if control.killed.load(Ordering::SeqCst) {
        kill(&mut killed);
    }
    loop {
        if status.is_some() && ended {
            break;
        }
        let wait = match idle_until {
            Some(idle) => {
                let now = Instant::now();
                if now < idle {
                    idle - now
                } else if let Some(until) = gate.extend_grace(now, EXIT_GRACE) {
                    // Silence while the link held the reader up is not the end of the output: allow a full grace after release.
                    idle_until = Some(until);
                    until.saturating_duration_since(now)
                } else {
                    // A background job may keep the terminal open after the program exited.
                    break;
                }
            }
            None => Duration::from_secs(3600),
        };
        match receiver.recv_timeout(wait) {
            Ok(Message::Data(_, bytes)) => {
                output.bulk(
                    Frame::with_payload(EVENT, id, json!({ "kind": "output" }), bytes),
                    None,
                );
                if status.is_some() {
                    idle_until = Some(Instant::now() + EXIT_GRACE);
                }
            }
            Ok(Message::Eof(_)) => ended = true,
            Ok(Message::Exit(exit)) => {
                status = Some(exit.reap());
                idle_until = Some(Instant::now() + EXIT_GRACE);
            }
            Ok(Message::Cancel) => {
                aborted = true;
                kill(&mut killed);
            }
            Ok(Message::Kill) => kill(&mut killed),
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => break,
        }
    }
    stop.store(true, Ordering::SeqCst);
    // Ending the input channel ends the writer thread; dropping the terminal closes it, after the reader stopped and
    // outside the lock: closing a Windows console waits for its host to exit.
    let terminal = terminals.lock().unwrap().remove(&id);
    registered.forget(groups);
    let _ = reader.join();
    drop(terminal);
    let _ = writer.join();
    if aborted {
        return Err(Failure::new("aborted", "aborted"));
    }
    match status {
        Some(Ok(status)) => Ok(json!({ "exitCode": crate::sys::exit_code(status) })),
        Some(Err(error)) => Err(Failure::new("spawn_error", error)),
        None => Err(Failure::new(
            "spawn_error",
            "process did not report its exit",
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::frame::read_frame;

    /// A terminal of request 1 running on its own thread, its output collected.
    struct Running {
        output: Arc<Output>,
        writer: thread::JoinHandle<Vec<u8>>,
        result: thread::JoinHandle<Result<Value, Failure>>,
        control: Arc<Control>,
        terminals: Terminals,
    }

    fn start(argv: Option<&[&str]>) -> Running {
        let output = Arc::new(Output::default());
        let writer = {
            let output = output.clone();
            thread::spawn(move || {
                let mut bytes = Vec::new();
                output.run(&mut bytes);
                bytes
            })
        };
        let mut json = json!({ "cwd": crate::sys::tmpdir(), "cols": 80, "rows": 24 });
        if let Some(argv) = argv {
            json["argv"] = json!(argv);
        }
        let request = PtyRequest::from_json(&json).unwrap();
        let control = Arc::new(Control::default());
        let terminals: Terminals = Arc::new(Mutex::new(HashMap::new()));
        let result = {
            let (output, control, terminals) = (output.clone(), control.clone(), terminals.clone());
            thread::spawn(move || {
                let groups: Groups = Arc::new(Mutex::new(HashMap::new()));
                run(1, request, &output, &control, &groups, &terminals)
            })
        };
        Running {
            output,
            writer,
            result,
            control,
            terminals,
        }
    }

    impl Running {
        fn write(&self, target: &Value, bytes: &[u8]) {
            write(&self.terminals, target, bytes.to_vec(), 2, &self.output).unwrap();
        }

        /// Wait until the terminal is registered, as a `ptyWrite` or `ptyResize` after `started` finds it.
        fn target(&self) -> Value {
            let deadline = Instant::now() + Duration::from_secs(30);
            while !self.terminals.lock().unwrap().contains_key(&1) {
                assert!(Instant::now() < deadline, "the terminal did not start");
                thread::sleep(Duration::from_millis(10));
            }
            json!({ "target": 1 })
        }

        /// The request's result and the terminal's output.
        fn finish(self) -> (Result<Value, Failure>, Vec<u8>) {
            let result = self.result.join().unwrap();
            self.output.close();
            let bytes = self.writer.join().unwrap();
            let mut frames = bytes.as_slice();
            let mut output = Vec::new();
            while let Some(frame) = read_frame(&mut frames).unwrap() {
                if frame.json["kind"] == "output" {
                    output.extend(frame.payload);
                }
            }
            (result, output)
        }
    }

    fn contains(haystack: &[u8], needle: &[u8]) -> bool {
        haystack
            .windows(needle.len())
            .any(|window| window == needle)
    }

    #[test]
    fn a_program_runs_in_a_terminal_and_reports_its_exit_code() {
        let argv: &[&str] = if cfg!(windows) {
            &["cmd.exe", "/c", "echo hello& exit 3"]
        } else {
            &["sh", "-c", "echo hello; exit 3"]
        };
        let (result, output) = start(Some(argv)).finish();
        assert_eq!(result.unwrap()["exitCode"], 3);
        assert!(contains(&output, b"hello\r\n"), "{output:?}");
    }

    #[test]
    fn input_reaches_the_program_and_resizing_works() {
        let argv: &[&str] = if cfg!(windows) { &["cmd.exe"] } else { &["sh"] };
        let running = start(Some(argv));
        let target = running.target();
        let resized = json!({ "target": 1, "cols": 120, "rows": 40 });
        resize(&running.terminals, &resized).unwrap();
        running.write(&target, b"exit 7\r");
        let (result, _) = running.finish();
        assert_eq!(result.unwrap()["exitCode"], 7);
    }

    #[test]
    fn output_is_passed_through_as_the_program_wrote_it() {
        // A link (OSC 8) and a line longer than the terminal is wide: Windows' own console host would rewrite the one
        // and break the other.
        let long = "x".repeat(100);
        let script = format!(
            "printf '\\033]8;;https://example.com\\033\\\\link\\033]8;;\\033\\\\\\n{long}\\n'"
        );
        let argv: Vec<String> = if cfg!(windows) {
            let command = format!(
                "$e = [char]27; [Console]::Out.Write(\"$e]8;;https://example.com$e\\link$e]8;;$e\\`n{long}`n\")"
            );
            [
                "powershell.exe",
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                &command,
            ]
            .map(str::to_string)
            .to_vec()
        } else {
            ["sh", "-c", &script].map(str::to_string).to_vec()
        };
        let argv: Vec<&str> = argv.iter().map(String::as_str).collect();
        let (result, output) = start(Some(&argv)).finish();
        assert_eq!(result.unwrap()["exitCode"], 0);
        let link = b"\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\\r\n";
        assert!(
            contains(&output, link),
            "{}",
            String::from_utf8_lossy(&output)
        );
        let line = format!("{long}\r\n");
        assert!(
            contains(&output, line.as_bytes()),
            "{}",
            String::from_utf8_lossy(&output)
        );
    }

    #[test]
    fn the_default_shell_runs() {
        let running = start(None);
        let target = running.target();
        running.write(&target, b"exit 4\r");
        let (result, _) = running.finish();
        assert_eq!(result.unwrap()["exitCode"], 4);
    }

    #[test]
    fn an_abort_ends_the_program() {
        let argv: &[&str] = if cfg!(windows) { &["cmd.exe"] } else { &["sh"] };
        let running = start(Some(argv));
        running.target();
        running.control.cancel(false);
        let (result, _) = running.finish();
        assert_eq!(result.unwrap_err().code, "aborted");
    }

    #[test]
    fn the_foreground_is_the_program_at_its_prompt_and_unknown_on_windows() {
        let argv: &[&str] = if cfg!(windows) { &["cmd.exe"] } else { &["sh"] };
        let running = start(Some(argv));
        let target = running.target();
        let answer = foreground(&running.terminals, &target, 2).unwrap().unwrap();
        let expected = if cfg!(windows) {
            json!({ "kind": "unknown" })
        } else {
            json!({ "kind": "program" })
        };
        assert_eq!(answer, expected);
        running.write(&target, b"exit\r");
        running.finish().0.unwrap();
    }

    #[test]
    fn spawn_failure_defers_started_joins_reader_and_cleans_up() {
        static READER_EXITED: AtomicBool = AtomicBool::new(false);

        fn tracked_reader(task: IoTask) -> std::io::Result<thread::JoinHandle<()>> {
            READER_EXITED.store(false, Ordering::SeqCst);
            thread::Builder::new().spawn(move || {
                task();
                READER_EXITED.store(true, Ordering::SeqCst);
            })
        }

        fn fail_thread(_task: IoTask) -> std::io::Result<thread::JoinHandle<()>> {
            Err(std::io::Error::other("simulated thread spawn failure"))
        }

        fn fail_waiter(
            child: crate::sys::Child,
            _ending: Option<Ending>,
            _sender: Sender<Message>,
        ) -> Result<(), (crate::sys::Child, std::io::Error)> {
            Err((
                child,
                std::io::Error::other("simulated waiter spawn failure"),
            ))
        }

        let cases: [(&str, IoSpawns, bool); 3] = [
            (
                "reader",
                IoSpawns {
                    reader: fail_thread,
                    ..IoSpawns::REAL
                },
                false,
            ),
            (
                "writer",
                IoSpawns {
                    reader: tracked_reader,
                    writer: fail_thread,
                    ..IoSpawns::REAL
                },
                true,
            ),
            (
                "waiter",
                IoSpawns {
                    reader: tracked_reader,
                    waiter: fail_waiter,
                    ..IoSpawns::REAL
                },
                true,
            ),
        ];

        let argv: &[&str] = if cfg!(windows) { &["cmd.exe"] } else { &["sh"] };
        for (name, spawns, expect_reader_joined) in cases {
            let output = Arc::new(Output::default());
            let collector = {
                let output = output.clone();
                thread::spawn(move || {
                    let mut bytes = Vec::new();
                    output.run(&mut bytes);
                    bytes
                })
            };
            let request = PtyRequest::from_json(&json!({
                "cwd": crate::sys::tmpdir(),
                "cols": 80,
                "rows": 24,
                "argv": argv,
            }))
            .unwrap();
            let control = Control::default();
            let groups: Groups = Arc::new(Mutex::new(HashMap::new()));
            let terminals: Terminals = Arc::new(Mutex::new(HashMap::new()));
            let err =
                run_with(1, request, &output, &control, &groups, &terminals, spawns).unwrap_err();
            assert_eq!(err.code, "spawn_error", "{name}");
            assert!(terminals.lock().unwrap().is_empty(), "{name}");
            assert!(groups.lock().unwrap().is_empty(), "{name}");
            if expect_reader_joined {
                assert!(
                    READER_EXITED.load(Ordering::SeqCst),
                    "{name}: reader thread was not joined before returning"
                );
            }
            output.close();
            let bytes = collector.join().unwrap();
            let mut frames = bytes.as_slice();
            while let Some(frame) = read_frame(&mut frames).unwrap() {
                assert_ne!(
                    frame.json["kind"], "started",
                    "{name}: emitted started before all threads spawned"
                );
            }
        }

        // Pre-registration failure must not touch `terminals` or evict an existing entry.
        let existing = start(Some(argv));
        let target = existing.target();
        let sentinel = existing.terminals.lock().unwrap().get(&1).unwrap().clone();
        let request = PtyRequest::from_json(&json!({
            "cwd": crate::sys::tmpdir(),
            "cols": 80,
            "rows": 24,
            "argv": argv,
        }))
        .unwrap();
        let output = Arc::new(Output::default());
        let groups: Groups = Arc::new(Mutex::new(HashMap::new()));
        let err = run_with(
            1,
            request,
            &output,
            &Control::default(),
            &groups,
            &existing.terminals,
            IoSpawns {
                reader: fail_thread,
                ..IoSpawns::REAL
            },
        )
        .unwrap_err();
        assert_eq!(err.code, "spawn_error");
        assert!(groups.lock().unwrap().is_empty());
        assert!(
            existing
                .terminals
                .lock()
                .unwrap()
                .get(&1)
                .is_some_and(|current| Arc::ptr_eq(current, &sentinel)),
            "pre-registration failure removed an unowned terminal entry"
        );
        drop(sentinel);
        existing.write(&target, b"exit\r");
        existing.finish().0.unwrap();
    }
}
