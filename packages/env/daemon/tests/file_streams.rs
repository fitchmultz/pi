//! #1035: real Unix daemon RPCs must keep file workers available while FIFOs wait.

#![cfg(unix)]

use serde_json::{Value, json};
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::os::unix::fs::{OpenOptionsExt, symlink};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

const TIMEOUT: Duration = Duration::from_secs(5);
const STALLS: u32 = 20;

struct Daemon {
    root: PathBuf,
    child: Child,
    input: ChildStdin,
    reader: Option<JoinHandle<()>>,
    replies: Receiver<Reply>,
    next: u32,
}

struct Reply {
    kind: u8,
    id: u32,
    json: Value,
    bytes: Vec<u8>,
}

impl Daemon {
    fn start(case: &str) -> Self {
        let root =
            std::env::temp_dir().join(format!("pi-env-pif490-{}-{case}", std::process::id()));
        fs::create_dir(&root).unwrap();
        let mut child = Command::new(env!("CARGO_BIN_EXE_pi-env"))
            .args(["serve", "--token", "pif490"])
            .env("TMPDIR", &root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let input = child.stdin.take().unwrap();
        let mut out = BufReader::new(child.stdout.take().unwrap());
        let (send, replies) = mpsc::channel();
        let reader = thread::spawn(move || {
            let mut line = String::new();
            out.read_line(&mut line).unwrap();
            assert_eq!(line, "PI-ENV pif490\n");
            let mut len = [0; 4];
            while out.read_exact(&mut len).is_ok() {
                let mut body = vec![0; u32::from_be_bytes(len) as usize];
                out.read_exact(&mut body).unwrap();
                let kind = body[0];
                let id = u32::from_be_bytes(body[1..5].try_into().unwrap());
                let end = 9 + u32::from_be_bytes(body[5..9].try_into().unwrap()) as usize;
                if kind != 6
                    && send
                        .send(Reply {
                            kind,
                            id,
                            json: serde_json::from_slice(&body[9..end]).unwrap(),
                            bytes: body.split_off(end),
                        })
                        .is_err()
                {
                    return;
                }
            }
        });
        Self {
            root,
            child,
            input,
            reader: Some(reader),
            replies,
            next: 1,
        }
    }

    fn frame(&mut self, kind: u8, id: u32, json: Value, bytes: &[u8]) {
        let json = serde_json::to_vec(&json).unwrap();
        let mut frame = Vec::with_capacity(13 + json.len() + bytes.len());
        frame.extend(((9 + json.len() + bytes.len()) as u32).to_be_bytes());
        frame.push(kind);
        frame.extend(id.to_be_bytes());
        frame.extend((json.len() as u32).to_be_bytes());
        frame.extend(json);
        frame.extend(bytes);
        self.input.write_all(&frame).unwrap();
    }

    fn request(&mut self, json: Value, bytes: &[u8]) -> u32 {
        let id = self.next;
        self.next += 1;
        self.frame(1, id, json, bytes);
        id
    }

    fn receive(&self) -> Reply {
        self.replies
            .recv_timeout(TIMEOUT)
            .expect("daemon did not answer; only FIFO requests should be waiting")
    }

    fn call(&mut self, json: Value, bytes: &[u8]) -> Reply {
        let id = self.request(json, bytes);
        let reply = self.receive();
        assert_eq!(reply.id, id);
        assert_eq!(reply.kind, 2, "{}", reply.json);
        reply
    }

    fn cancel_all(&mut self, mut ids: Vec<u32>) {
        for &id in &ids {
            self.frame(5, id, json!({}), &[]);
        }
        while !ids.is_empty() {
            let reply = self.receive();
            let index = ids.iter().position(|&id| id == reply.id).unwrap();
            ids.swap_remove(index);
            assert_eq!(reply.kind, 3);
            assert_eq!(reply.json["code"], "aborted");
        }
    }

    fn fifo(&self) -> PathBuf {
        let path = self.root.join("pipe");
        assert!(
            Command::new("mkfifo")
                .arg(&path)
                .status()
                .unwrap()
                .success()
        );
        path
    }
}

impl Drop for Daemon {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        if let Some(reader) = self.reader.take() {
            let _ = reader.join();
        }
        let _ = fs::remove_dir_all(&self.root);
    }
}

fn writer(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .write(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(path)
}

fn await_writer(path: &Path) -> File {
    let deadline = Instant::now() + TIMEOUT;
    loop {
        match writer(path) {
            Ok(file) => return file,
            Err(error)
                if error.raw_os_error() == Some(libc::ENXIO) && Instant::now() < deadline =>
            {
                thread::sleep(Duration::from_millis(5));
            }
            Err(error) => panic!("daemon did not advertise its FIFO reader: {error}"),
        }
    }
}

#[test]
fn fifo_opens_do_not_starve_regular_requests_and_abort_without_a_writer() {
    let mut daemon = Daemon::start("open");
    let fifo = daemon.fifo();
    let link = daemon.root.join("link");
    symlink("pipe", &link).unwrap();
    let file = daemon.root.join("sample");
    fs::write(&file, b"abcdef").unwrap();

    let ids = (0..STALLS)
        .map(|i| {
            let path = if i % 2 == 0 { &fifo } else { &link };
            daemon.request(json!({ "op": "open", "mode": "read", "path": path }), &[])
        })
        .collect();
    assert_eq!(
        daemon
            .call(json!({ "op": "lstat", "path": link }), &[])
            .json["kind"],
        "symlink"
    );
    let handle = daemon
        .call(json!({ "op": "open", "mode": "read", "path": file }), &[])
        .json["handle"]
        .as_u64()
        .unwrap();
    for (offset, expected) in [(Some(2), b"cd"), (None, b"ab"), (None, b"cd")] {
        let reply = daemon.call(
            json!({ "op": "pread", "handle": handle, "offset": offset, "length": 2 }),
            &[],
        );
        assert_eq!(reply.bytes, expected);
    }
    daemon.call(json!({ "op": "close", "handle": handle }), &[]);
    daemon.cancel_all(ids);
    assert_eq!(writer(&fifo).unwrap_err().raw_os_error(), Some(libc::ENXIO));

    // A writer that connects and closes without a byte still completes the blocking read open.
    let opened = daemon.request(json!({ "op": "open", "mode": "read", "path": link }), &[]);
    drop(await_writer(&fifo));
    let reply = daemon.receive();
    assert_eq!((reply.id, reply.kind), (opened, 2));
    let handle = &reply.json["handle"];
    assert!(
        daemon
            .call(json!({ "op": "pread", "handle": handle, "length": 1 }), &[])
            .bytes
            .is_empty()
    );
}

#[test]
fn fifo_reads_wait_for_data_and_abort_without_consuming_a_later_write() {
    let mut daemon = Daemon::start("read");
    let fifo = daemon.fifo();
    let opened = daemon.request(json!({ "op": "open", "mode": "read", "path": fifo }), &[]);
    let mut writer = await_writer(&fifo);
    let reply = daemon.receive();
    assert_eq!((reply.id, reply.kind), (opened, 2));
    let handle = &reply.json["handle"];
    assert_eq!(reply.json["stat"]["kind"], "other");
    let read = json!({ "op": "pread", "handle": handle, "length": 5 });
    let ids = (0..STALLS)
        .map(|_| daemon.request(read.clone(), &[]))
        .collect();
    daemon.call(json!({ "op": "lstat", "path": fifo }), &[]);
    daemon.cancel_all(ids);
    writer.write_all(b"hello").unwrap();
    assert_eq!(daemon.call(read.clone(), &[]).bytes, b"hello");
    drop(writer);
    assert!(daemon.call(read, &[]).bytes.is_empty());
}

#[test]
fn fifo_writes_and_staged_commits_wait_outside_the_pool_and_abort() {
    let mut daemon = Daemon::start("write");
    let fifo = daemon.fifo();
    let link = daemon.root.join("link");
    symlink("pipe", &link).unwrap();
    let commits: Vec<_> = (0..STALLS / 2)
        .map(|_| {
            daemon
                .call(
                    json!({ "op": "write", "path": link, "stage": true, "size": 1 }),
                    b"x",
                )
                .json["handle"]
                .as_u64()
                .unwrap()
        })
        .collect();
    let mut ids: Vec<_> = commits
        .into_iter()
        .map(|handle| daemon.request(json!({ "op": "commit", "handle": handle }), &[]))
        .collect();
    ids.extend(
        (0..STALLS / 2).map(|_| daemon.request(json!({ "op": "write", "path": link }), b"x")),
    );
    assert_eq!(
        daemon
            .call(json!({ "op": "lstat", "path": fifo }), &[])
            .json["kind"],
        "other"
    );
    daemon.cancel_all(ids);
    assert_eq!(fs::read_link(link).unwrap(), Path::new("pipe"));
}

#[test]
fn a_cancelled_fifo_chunk_does_not_let_later_chunks_leave_a_gap() {
    let mut daemon = Daemon::start("chunks");
    let fifo = daemon.fifo();
    let _reader = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(&fifo)
        .unwrap();
    let handle = daemon
        .call(json!({ "op": "write", "path": fifo, "keep": true }), b"x")
        .json["handle"]
        .as_u64()
        .unwrap();
    let write = json!({ "op": "writeChunk", "handle": handle });
    // More than the pipe can hold, while its reader is open but never drains it.
    let blocked = daemon.request(write.clone(), &vec![0; 2 * 1024 * 1024]);
    let later = daemon.request(write, b"y");
    daemon.call(json!({ "op": "lstat", "path": fifo }), &[]);
    daemon.cancel_all(vec![blocked]);
    let reply = daemon.receive();
    assert_eq!((reply.id, reply.kind), (later, 3));
    assert_eq!(reply.json["code"], "EBADF");
}

#[test]
fn pipelined_fifo_chunks_keep_byte_order_and_close_delivers_eof() {
    use std::os::fd::AsRawFd;

    let mut daemon = Daemon::start("pipeline");
    let fifo = daemon.fifo();
    let mut reader = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(&fifo)
        .unwrap();
    let handle = daemon
        .call(json!({ "op": "write", "path": fifo, "keep": true }), &[])
        .json["handle"]
        .as_u64()
        .unwrap();
    // SAFETY: this is the test's FIFO reader; it has no flags other than O_RDONLY and O_NONBLOCK.
    let result = unsafe { libc::fcntl(reader.as_raw_fd(), libc::F_SETFL, 0) };
    assert_eq!(result, 0);
    let (finished, bytes) = mpsc::channel();
    let peer = thread::spawn(move || {
        let mut bytes = Vec::new();
        reader.read_to_end(&mut bytes).unwrap();
        finished.send(bytes).unwrap();
    });
    let expected: Vec<_> = (0..32).flat_map(|byte| vec![byte; 64 * 1024]).collect();
    let ids: Vec<_> = expected
        .as_chunks::<{ 64 * 1024 }>()
        .0
        .iter()
        .map(|chunk| daemon.request(json!({ "op": "writeChunk", "handle": handle }), chunk))
        .collect();
    for id in ids {
        let reply = daemon.receive();
        assert_eq!((reply.id, reply.kind), (id, 2), "{}", reply.json);
    }
    daemon.call(json!({ "op": "close", "handle": handle }), &[]);
    assert_eq!(bytes.recv_timeout(TIMEOUT).unwrap(), expected);
    peer.join().unwrap();
}
