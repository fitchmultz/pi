//! Linux, macOS and Android.

use super::{CommandTransport, Input, Launch, OpenMode, ShellConfig, path_exists};
use crate::errors::Failure;
use serde_json::{Map, Value};
use std::ffi::{CString, OsStr};
use std::fs::{File, Metadata, OpenOptions};
use std::io;
use std::os::fd::FromRawFd;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{FileExt, MetadataExt, OpenOptionsExt};
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::Path;
pub use std::process::Child;
use std::process::{Command, ExitStatus, Stdio};
use std::sync::RwLock;
use std::sync::atomic::{AtomicBool, Ordering};

/// Keep children from inheriting descriptors between creation and setting `FD_CLOEXEC`.
static SPAWN_LOCK: RwLock<()> = RwLock::new(());

/// `Command::spawn` itself creates pipes for piped stdio and fork/exec errors. On macOS, even
/// two spawns must exclude each other because `pipe` cannot set `FD_CLOEXEC` atomically.
#[cfg(target_os = "macos")]
pub use fd_guard as spawn_guard;

/// Linux and Android create pipes atomically, so spawns can overlap each other but not `openpty`.
#[cfg(not(target_os = "macos"))]
pub fn spawn_guard() -> std::sync::RwLockReadGuard<'static, ()> {
    SPAWN_LOCK
        .read()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Hold while creating descriptors that cannot be opened with `O_CLOEXEC` atomically.
pub fn fd_guard() -> std::sync::RwLockWriteGuard<'static, ()> {
    SPAWN_LOCK
        .write()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Create both ends close-on-exec before another command can inherit either one.
pub fn pipe() -> io::Result<(io::PipeReader, io::PipeWriter)> {
    #[cfg(target_os = "macos")]
    let _fd = fd_guard();
    io::pipe()
}

fn spawn_command(command: &mut Command) -> io::Result<Child> {
    let _spawn = spawn_guard();
    command.spawn()
}

/// libuv's name for an OS error.
pub fn os_error_name(error: &io::Error) -> &'static str {
    let Some(errno) = error.raw_os_error() else {
        return "UNKNOWN";
    };
    match errno {
        libc::EPERM => "EPERM",
        libc::ENOENT => "ENOENT",
        libc::EIO => "EIO",
        libc::EBADF => "EBADF",
        libc::EAGAIN => "EAGAIN",
        libc::ENOMEM => "ENOMEM",
        libc::EACCES => "EACCES",
        libc::EBUSY => "EBUSY",
        libc::EEXIST => "EEXIST",
        libc::EXDEV => "EXDEV",
        libc::ENOTDIR => "ENOTDIR",
        libc::EISDIR => "EISDIR",
        libc::EINVAL => "EINVAL",
        libc::ENFILE => "ENFILE",
        libc::EMFILE => "EMFILE",
        libc::ETXTBSY => "ETXTBSY",
        libc::EFBIG => "EFBIG",
        libc::ENOSPC => "ENOSPC",
        libc::EROFS => "EROFS",
        libc::EMLINK => "EMLINK",
        libc::ENAMETOOLONG => "ENAMETOOLONG",
        libc::ENOTEMPTY => "ENOTEMPTY",
        libc::ELOOP => "ELOOP",
        libc::ENOSYS => "ENOSYS",
        libc::ENOTSUP => "ENOTSUP",
        _ => "UNKNOWN",
    }
}

pub const PATH_SEPARATOR: &str = "/";

pub fn read_at(file: &File, buffer: &mut [u8], offset: u64) -> io::Result<usize> {
    file.read_at(buffer, offset)
}

/// Modification time as seconds and nanoseconds since the epoch.
pub fn mtime(metadata: &Metadata) -> (i64, i64) {
    (metadata.mtime(), metadata.mtime_nsec())
}

/// Device and inode, which identify a file across renames.
pub fn identity(metadata: &Metadata) -> (u64, u64) {
    (metadata.dev(), metadata.ino())
}

/// Node's `os.tmpdir()`; Termux's Node falls back to `$PREFIX/tmp`.
pub fn tmpdir() -> String {
    let configured = ["TMPDIR", "TMP", "TEMP"]
        .iter()
        .find_map(|key| std::env::var(key).ok().filter(|value| !value.is_empty()));
    let mut path = configured.unwrap_or_else(|| {
        if cfg!(target_os = "android") {
            format!(
                "{}/tmp",
                std::env::var("PREFIX")
                    .unwrap_or_else(|_| "/data/data/com.termux/files/usr".into())
            )
        } else {
            "/tmp".into()
        }
    });
    if path.len() > 1 && path.ends_with('/') {
        path.pop();
    }
    path
}

/// macOS's per-user temporary folder (`confstr(_CS_DARWIN_USER_TEMP_DIR)`), private to the user and short whatever
/// `TMPDIR` says; `None` when the system can't say it.
#[cfg(target_os = "macos")]
pub fn user_temp() -> Option<String> {
    let mut buffer = vec![0u8; libc::PATH_MAX as usize];
    // SAFETY: `buffer` is writable for its length, which confstr gets; it writes at most that, NUL included.
    let length = unsafe {
        libc::confstr(
            libc::_CS_DARWIN_USER_TEMP_DIR,
            buffer.as_mut_ptr().cast(),
            buffer.len(),
        )
    };
    // 0: no value; more than the buffer: cut short (no such folder path fits PATH_MAX).
    if length == 0 || length > buffer.len() {
        return None;
    }
    buffer.truncate(length - 1);
    let mut path = String::from_utf8(buffer).ok()?;
    if path.len() > 1 && path.ends_with('/') {
        path.pop();
    }
    path.starts_with('/').then_some(path)
}

pub fn home() -> String {
    std::env::var("HOME").unwrap_or_default()
}

/// `mkdtemp(3)` of `prefix`, as libuv calls it: six random characters from `[A-Za-z0-9]`.
pub fn mkdtemp(prefix: &str) -> io::Result<String> {
    let mut template = prefix.as_bytes().to_vec();
    template.extend_from_slice(b"XXXXXX");
    let template =
        CString::new(template).map_err(|_| io::Error::from_raw_os_error(libc::EINVAL))?;
    let mut buffer = template.into_bytes_with_nul();
    // SAFETY: `buffer` is a NUL-terminated, writable template that mkdtemp fills in place.
    let created = unsafe { libc::mkdtemp(buffer.as_mut_ptr().cast()) };
    if created.is_null() {
        return Err(io::Error::last_os_error());
    }
    buffer.pop();
    Ok(OsStr::from_bytes(&buffer).to_string_lossy().into_owned())
}

/// Open a regular file for positional reads, without blocking on FIFOs and, with `no_follow`, without following a
/// final symbolic link.
pub fn open_reader(path: &str, no_follow: bool) -> Result<File, Failure> {
    let mut flags = libc::O_NONBLOCK;
    if no_follow {
        flags |= libc::O_NOFOLLOW;
    }
    OpenOptions::new()
        .read(true)
        .custom_flags(flags)
        .open(path)
        .map_err(|error| {
            if no_follow && matches!(error.raw_os_error(), Some(libc::ELOOP) | Some(libc::EMLINK)) {
                Failure::new("SYMLINK", "Refusing to follow a symbolic link").path(path)
            } else {
                Failure::io(&error, "open", path)
            }
        })
}

/// Open with Node's blocking semantics, including the reader/writer rendezvous of a FIFO.
pub fn open(path: &str, mode: OpenMode, stop: &AtomicBool) -> io::Result<File> {
    let flags = match mode {
        OpenMode::Read => libc::O_RDONLY,
        OpenMode::Write => libc::O_WRONLY | libc::O_CREAT | libc::O_TRUNC,
        OpenMode::Append => libc::O_WRONLY | libc::O_CREAT | libc::O_APPEND,
        OpenMode::ReadWrite => libc::O_RDWR,
    };
    open_interruptible(Path::new(path), flags, stop)
}

pub fn open_existing_for_write(path: &Path, stop: &AtomicBool) -> io::Result<File> {
    open_interruptible(path, libc::O_WRONLY, stop)
}

fn open_interruptible(path: &Path, flags: libc::c_int, stop: &AtomicBool) -> io::Result<File> {
    let path = CString::new(path.as_os_str().as_bytes()).map_err(|_| {
        io::Error::new(io::ErrorKind::InvalidInput, "file name contains a NUL byte")
    })?;
    // OpenOptions would silently retry EINTR, even when the request was cancelled.
    crate::file_wait::retry(stop, || {
        // SAFETY: `path` is null-terminated and `open` returns a fresh descriptor on success.
        let fd = unsafe { libc::open(path.as_ptr(), flags | libc::O_CLOEXEC, 0o666) };
        if fd < 0 {
            Err(io::Error::last_os_error())
        } else {
            // SAFETY: `fd` is the newly opened descriptor, owned by this File.
            Ok(unsafe { File::from_raw_fd(fd) })
        }
    })
}

/// A directory opened to flush its names: read-only, as POSIX opens one. `O_DIRECTORY` refuses anything else at the
/// open itself (`ENOTDIR`): without it a FIFO would block the open until a writer came.
pub fn open_directory(path: &str) -> io::Result<File> {
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY)
        .open(path)
}

pub fn realpath(path: &str) -> io::Result<String> {
    std::fs::canonicalize(path).map(|resolved| resolved.to_string_lossy().into_owned())
}

pub fn rename(from: &str, to: &str) -> io::Result<()> {
    std::fs::rename(from, to)
}

pub fn remove_file(path: &str) -> io::Result<()> {
    std::fs::remove_file(path)
}

/// A pipe a reader thread can poll, so that it stops when the command settles.
pub trait Pipe: io::Read + std::os::fd::AsRawFd {}
impl<T: io::Read + std::os::fd::AsRawFd> Pipe for T {}

/// Read `pipe` until it ends, `on_data` returns false, or `stop` is set (looked at every 100 ms, also while no output
/// arrives); the pipe closes when this returns.
pub(super) fn read_until(
    mut pipe: impl Pipe,
    stop: &AtomicBool,
    stop_if_idle: &AtomicBool,
    mut on_data: impl FnMut(&[u8]) -> bool,
) {
    let fd = pipe.as_raw_fd();
    // SAFETY: fcntl on a descriptor this thread owns.
    unsafe {
        let flags = libc::fcntl(fd, libc::F_GETFL);
        libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK);
    }
    let mut buffer = vec![0u8; 64 * 1024];
    while !stop.load(Ordering::SeqCst) {
        let mut poll = libc::pollfd {
            fd,
            events: libc::POLLIN,
            revents: 0,
        };
        // SAFETY: one valid pollfd.
        let ready = unsafe { libc::poll(&mut poll, 1, 100) };
        if ready == 0 && stop_if_idle.load(Ordering::SeqCst) {
            return;
        }
        if ready == 0
            || (ready < 0 && io::Error::last_os_error().kind() == io::ErrorKind::Interrupted)
        {
            continue;
        }
        if ready < 0 {
            return;
        }
        match pipe.read(&mut buffer) {
            Ok(0) => return,
            Ok(read) => {
                if !on_data(&buffer[..read]) {
                    return;
                }
            }
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
                ) => {}
            Err(_) => return,
        }
    }
}

/// The daemon's end of a pipe a writer thread writes, made nonblocking once, so a write can stop when the program
/// settles.
pub struct PipeWriter<P>(P);

impl<P: io::Write + std::os::fd::AsRawFd> PipeWriter<P> {
    /// Make `pipe` nonblocking; only the daemon's end of it, not the program's.
    pub fn new(pipe: P) -> io::Result<PipeWriter<P>> {
        let fd = pipe.as_raw_fd();
        // SAFETY: fcntl on a descriptor `pipe` owns.
        unsafe {
            let flags = libc::fcntl(fd, libc::F_GETFL);
            if flags < 0 || libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) < 0 {
                return Err(io::Error::last_os_error());
            }
        }
        Ok(PipeWriter(pipe))
    }

    /// Write all of `bytes`, waiting while the program does not read; false once the pipe is closed or `stop` is set
    /// (looked at every 100 ms, also while the write waits).
    pub fn write_all(&mut self, mut bytes: &[u8], stop: &AtomicBool) -> bool {
        let fd = self.0.as_raw_fd();
        while !bytes.is_empty() {
            if stop.load(Ordering::SeqCst) {
                return false;
            }
            match self.0.write(bytes) {
                Ok(0) => return false,
                Ok(written) => bytes = &bytes[written..],
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                    let mut poll = libc::pollfd {
                        fd,
                        events: libc::POLLOUT,
                        revents: 0,
                    };
                    // SAFETY: one valid pollfd.
                    let ready = unsafe { libc::poll(&mut poll, 1, 100) };
                    if ready < 0 && io::Error::last_os_error().kind() != io::ErrorKind::Interrupted
                    {
                        return false;
                    }
                }
                Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
                Err(_) => return false,
            }
        }
        true
    }
}

/// The program an argv command runs; `Command` searches `PATH` like `execvp`, as libuv does.
pub fn resolve_program(
    program: &str,
    _cwd: &str,
    _env: &Map<String, Value>,
) -> Result<String, Failure> {
    Ok(program.to_string())
}

fn which_bash() -> Option<String> {
    let child = spawn_command(
        Command::new("which")
            .arg("bash")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null()),
    )
    .ok()?;
    let output = child.wait_with_output().ok()?;
    if !output.status.success() {
        return None;
    }
    let first = String::from_utf8_lossy(&output.stdout)
        .trim()
        .lines()
        .next()?
        .to_string();
    path_exists(&first).then_some(first)
}

/// Node's shell resolution: a configured shell must exist; otherwise `/bin/bash`, `which bash`, then `sh`.
pub fn shell_config(shell_path: Option<&str>) -> Result<ShellConfig, Failure> {
    let shell = |program: &str| ShellConfig {
        program: program.into(),
        args: vec!["-c".into()],
        transport: CommandTransport::Argv,
    };
    if let Some(configured) = shell_path {
        if path_exists(configured) {
            return Ok(shell(configured));
        }
        return Err(Failure::new(
            "shell_unavailable",
            format!("Custom shell path not found: {configured}"),
        ));
    }
    if path_exists("/bin/bash") {
        return Ok(shell("/bin/bash"));
    }
    Ok(shell(&which_bash().unwrap_or_else(|| "sh".into())))
}

/// Arguments, environment and process setup as libuv applies them.
pub fn configure(
    command: &mut Command,
    args: &[String],
    env: &Map<String, Value>,
    inherit_env: bool,
) {
    command.args(args);
    if !inherit_env {
        command.env_clear();
    }
    for (key, value) in env {
        if let Some(value) = value.as_str() {
            command.env(key, value);
        }
    }
    // SAFETY: only async-signal-safe calls between fork and exec.
    unsafe {
        command.pre_exec(|| {
            // A new session, so a kill reaches every descendant; default signal handling and an empty mask, as libuv sets.
            libc::setsid();
            for signal in 1..32 {
                if signal != libc::SIGKILL && signal != libc::SIGSTOP {
                    libc::signal(signal, libc::SIG_DFL);
                }
            }
            let mut mask: libc::sigset_t = std::mem::zeroed();
            libc::sigemptyset(&mut mask);
            libc::sigprocmask(libc::SIG_SETMASK, &mask, std::ptr::null_mut());
            Ok(())
        });
    }
}

/// Start `program` with piped stdout and stderr, as libuv starts commands (`configure`), with its group (`Group`): a
/// session of its own. It inherits only its fd 0–2: the standard library opens every other descriptor close-on-exec.
pub fn spawn(
    program: &str,
    args: &[String],
    launch: &Launch,
    stdin: Input,
) -> io::Result<(Child, Group)> {
    let mut command = piped(program, args, launch, stdin, Stdio::piped(), Stdio::piped());
    let child = spawn_command(&mut command)?;
    let session = group(&child);
    Ok((child, session))
}

/// Both writers share a pipe so stderr and stdout retain their kernel write order.
pub fn spawn_merged(
    program: &str,
    args: &[String],
    launch: &Launch,
    stdin: Input,
    record: impl FnOnce(u32) -> io::Result<()> + Send,
) -> io::Result<(Child, Group, io::PipeReader)> {
    use std::io::{Read, Write};
    use std::os::fd::AsRawFd;
    use std::os::unix::net::UnixStream;

    let (read, write) = pipe()?;
    let mut command = piped(
        program,
        args,
        launch,
        stdin,
        write.try_clone()?.into(),
        write.into(),
    );
    // Command::spawn waits for exec. A separate thread acknowledges the pid only after it is on disk.
    // If the holder disappears before that, the child reads EOF and never runs user code.
    let (mut parent, child) = {
        #[cfg(target_os = "macos")]
        let _fd = fd_guard();
        UnixStream::pair()?
    };
    let parent_fd = parent.as_raw_fd();
    // SAFETY: after fork use only async-signal-safe calls on the private socket pair. The child closes its
    // inherited copy of the parent endpoint; Rust never drops that endpoint in this child (exec or _exit).
    unsafe {
        command.pre_exec(move || {
            libc::close(parent_fd);
            let fd = child.as_raw_fd();
            let pid = libc::getpid();
            let mut ack = 0u8;
            if libc::write(fd, (&raw const pid).cast(), size_of::<libc::pid_t>())
                != size_of::<libc::pid_t>() as isize
                || libc::read(fd, (&raw mut ack).cast(), 1) != 1
                || ack != b'G'
            {
                return Err(io::Error::from_raw_os_error(libc::ECANCELED));
            }
            Ok(())
        });
    }
    let child = std::thread::scope(|scope| {
        let recording = std::thread::Builder::new().spawn_scoped(scope, move || {
            let mut pid = [0; 4];
            if parent.read_exact(&mut pid).is_ok() {
                let pid = libc::pid_t::from_ne_bytes(pid);
                // SAFETY: query the child blocked in pre_exec. No user program may run in the holder's session.
                if unsafe { libc::getsid(pid) } != pid {
                    return Err(io::Error::other("job has no isolated session"));
                }
                record(pid as u32)?;
                parent.write_all(b"G")?;
            }
            Ok::<_, io::Error>(())
        })?;
        let result = spawn_command(&mut command);
        // An error before pre_exec still has to wake the receiving thread.
        drop(command);
        recording.join().unwrap()?;
        result
    })?;
    let session = group(&child);
    Ok((child, session, read))
}

fn piped(
    program: &str,
    args: &[String],
    launch: &Launch,
    stdin: Input,
    stdout: Stdio,
    stderr: Stdio,
) -> Command {
    let mut command = Command::new(program);
    command
        .current_dir(launch.cwd)
        .stdin(match stdin {
            Input::Null => Stdio::null(),
            Input::Pipe => Stdio::piped(),
        })
        .stdout(stdout)
        .stderr(stderr);
    configure(&mut command, args, launch.env, launch.inherit_env);
    command
}

/// Start `program` outside every group of the daemon's, for a process that outlives it (a kept terminal's holder): a
/// session of its own (`configure`), so neither the daemon's exit nor its killing of what it started reaches it. Its
/// stdin and stdout are pipes, its stderr the null device; it runs in `/`, which is never removed.
pub fn spawn_detached(program: &str, args: &[String]) -> io::Result<Child> {
    let mut command = Command::new(program);
    command
        .current_dir("/")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    configure(&mut command, args, &Map::new(), true);
    spawn_command(&mut command)
}

/// Run `on_signal` with the signal on its own thread when `SIGTERM`, `SIGINT` or `SIGHUP` arrives, instead of dying
/// at once. Call before starting any other thread: threads inherit the blocked signals, so only this one receives
/// them. Commands reset their signal mask before they run.
pub fn on_exit_signal(on_signal: impl FnOnce(i32) + Send + 'static) {
    // SAFETY: a zeroed sigset_t initialized by sigemptyset, and plain signal mask calls.
    let set = unsafe {
        let mut set: libc::sigset_t = std::mem::zeroed();
        libc::sigemptyset(&mut set);
        for signal in [libc::SIGTERM, libc::SIGINT, libc::SIGHUP] {
            libc::sigaddset(&mut set, signal);
        }
        libc::pthread_sigmask(libc::SIG_BLOCK, &set, std::ptr::null_mut());
        set
    };
    std::thread::spawn(move || {
        let mut signal = 0;
        // SAFETY: waits for one of the signals blocked above.
        if unsafe { libc::sigwait(&set, &mut signal) } == 0 {
            on_signal(signal);
        }
    });
}

/// Kill the command's session: its process group (or the process if the group is gone), then every other group in the
/// session. Commands start in a session of their own (`setsid`), and a shell with job control puts each background job
/// in a group of its own, so a terminal's `sleep 9 &` is reached too; only what left the session (`setsid`) is not.
/// Call it only while `pid` is not reaped: until then it names no other process, and no other session has its id.
pub fn kill_tree(pid: u32) {
    let pid = pid as i32;
    // SAFETY: plain signal delivery.
    unsafe {
        if cfg!(target_os = "macos") {
            // Stop waiting shells before killing their children so they cannot resume and run side effects.
            libc::kill(-pid, libc::SIGSTOP);
        }
        if libc::kill(-pid, libc::SIGKILL) != 0 {
            libc::kill(pid, libc::SIGKILL);
        }
    }
    // A member may fork while the others are killed: again until none is found, or only the same ones (killed, not
    // reaped yet).
    let mut last = Vec::new();
    for _ in 0..8 {
        let members = session_members(pid);
        if members.is_empty() || members == last {
            return;
        }
        for member in &members {
            kill_member(*member, pid);
        }
        last = members;
    }
}

/// Kills `member` if it is still of session `sid` when the signal goes: a pid found earlier may name another process
/// since. On Linux a pidfd (`pidfd_open`, Linux 5.3) holds the process while it is checked; without one (an older
/// kernel, Android, whose seccomp may forbid the call, macOS) the check is made right before the signal, a window of a
/// few instructions.
fn kill_member(member: i32, sid: i32) {
    #[cfg(target_os = "linux")]
    // SAFETY: plain system calls on a descriptor this function owns and closes.
    unsafe {
        let fd = libc::syscall(libc::SYS_pidfd_open, member, 0) as libc::c_int;
        if fd >= 0 {
            // The descriptor names the process `member` named when it was opened: if that one exited and the pid was
            // reused before the check, the signal goes to the gone process and does nothing.
            if libc::getsid(member) == sid {
                libc::syscall(
                    libc::SYS_pidfd_send_signal,
                    fd,
                    libc::SIGKILL,
                    std::ptr::null::<libc::siginfo_t>(),
                    0,
                );
            }
            libc::close(fd);
            return;
        }
    }
    // SAFETY: plain process queries and signal delivery.
    unsafe {
        if libc::getsid(member) == sid {
            libc::kill(member, libc::SIGKILL);
        }
    }
}

/// The processes of session `sid`, by their session id.
fn session_members(sid: i32) -> Vec<i32> {
    // SAFETY: `getsid` only reads; a process gone meanwhile answers -1.
    let mut members: Vec<i32> = all_pids()
        .into_iter()
        .filter(|&pid| pid > 0 && unsafe { libc::getsid(pid) } == sid)
        .collect();
    members.sort_unstable();
    members
}

/// Every process id this user may see: `/proc` on Linux and Android.
#[cfg(not(target_vendor = "apple"))]
fn all_pids() -> Vec<i32> {
    std::fs::read_dir("/proc")
        .map(|entries| {
            entries
                .filter_map(|entry| entry.ok()?.file_name().to_str()?.parse().ok())
                .collect()
        })
        .unwrap_or_default()
}

/// Every process id this user may see: the kernel's list on macOS.
#[cfg(target_vendor = "apple")]
fn all_pids() -> Vec<i32> {
    // SAFETY: a null buffer asks for the count; then a buffer of that many (and room for a few new ones) is filled.
    unsafe {
        let count = libc::proc_listallpids(std::ptr::null_mut(), 0);
        if count <= 0 {
            return Vec::new();
        }
        let mut pids = vec![0i32; count as usize + 64];
        let bytes = (pids.len() * std::mem::size_of::<i32>()) as libc::c_int;
        let filled = libc::proc_listallpids(pids.as_mut_ptr().cast(), bytes);
        pids.truncate(filled.max(0) as usize);
        pids
    }
}

/// Kill what is left in the process group of a command killed while it ran, once the command's process has exited
/// (macOS only). macOS skips a process that is still being forked when it signals a group, so a kill that lands while a
/// shell starts the next step of `a; b` misses that step, which then runs on. The exit is reported only after the fork
/// returned, so the step is an ordinary group member by then. Linux signals a group under the lock that fork takes to
/// add the child, so it misses none. Call before reaping: even an empty group's id cannot be reused yet.
pub fn kill_group_after_exit(pid: u32) {
    if cfg!(target_os = "macos")
        && let Some(pid @ 2..) = positive_pid(pid)
    {
        // SAFETY: negating a PID greater than 1 targets only that process group.
        unsafe {
            libc::kill(-pid, libc::SIGKILL);
        }
    }
}

/// The process group (and session) of an `exec` command, a `process` program or a terminal's program.
pub struct Group {
    pid: u32,
}

/// The group of a program just started in a session of its own (`configure`, or a terminal's start).
pub fn group(child: &Child) -> Group {
    Group { pid: child.id() }
}

impl Group {
    /// Kill what is left in the group, the program too if it still runs. Only while the program is not reaped: until
    /// then its pid names no other process.
    pub fn end(&self) {
        kill_tree(self.pid);
    }

    /// Let go of the group, leaving what is left in it running: nothing holds it here.
    pub fn release(self) {}
}

/// Wait until `child` has exited, leaving it unreaped: its pid, which is its group's id, names no other process until it
/// is reaped.
#[cfg(target_os = "macos")]
pub fn wait_for_exit(child: &mut Child) -> io::Result<()> {
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};

    let pid = child.id();
    // macOS `waitid(WEXITED | WNOWAIT)` reports a child stopped by `kill_tree`'s SIGSTOP as if it exited, so a watcher
    // returned while the command was alive and its next step could escape the kill. kqueue reports only the exit,
    // without reaping, and still works when the child is stopped. A child that exited before the filter was added is
    // checked with `waitid` below, which reports only its exit.
    loop {
        // SAFETY: kqueue takes no arguments and returns a new descriptor or -1.
        let queue = unsafe { libc::kqueue() };
        if queue < 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: `queue` is a fresh descriptor this function owns and closes when it returns.
        let queue = unsafe { OwnedFd::from_raw_fd(queue) };
        let change = libc::kevent {
            ident: pid as libc::uintptr_t,
            filter: libc::EVFILT_PROC,
            flags: libc::EV_ADD | libc::EV_ENABLE | libc::EV_ONESHOT,
            fflags: libc::NOTE_EXIT,
            data: 0,
            udata: std::ptr::null_mut(),
        };
        // SAFETY: one initialized kevent change for this queue and no event list to fill.
        let added = unsafe {
            libc::kevent(
                queue.as_raw_fd(),
                &change,
                1,
                std::ptr::null_mut(),
                0,
                std::ptr::null(),
            )
        };
        if added == 0 {
            // SAFETY: one zeroed event for kevent to fill.
            let mut event: libc::kevent = unsafe { std::mem::zeroed() };
            loop {
                // SAFETY: waiting for the one filter registered above; `event` is writable for one event.
                let received = unsafe {
                    libc::kevent(
                        queue.as_raw_fd(),
                        std::ptr::null(),
                        0,
                        &mut event,
                        1,
                        std::ptr::null(),
                    )
                };
                if received == 1 {
                    if event.flags & libc::EV_ERROR != 0 {
                        return Err(io::Error::from_raw_os_error(event.data as i32));
                    }
                    return Ok(());
                }
                if received == 0 {
                    continue;
                }
                let error = io::Error::last_os_error();
                if error.kind() != io::ErrorKind::Interrupted {
                    return Err(error);
                }
            }
        }
        let error = io::Error::last_os_error();
        if error.kind() == io::ErrorKind::Interrupted {
            continue;
        }
        if error.raw_os_error() != Some(libc::ESRCH) {
            return Err(error);
        }
        // The child exited before the filter was added; `waitid` returns that exit without reaping. A stopped child
        // would have accepted the filter, so another non-exit event means trying again (and can only be a stop).
        // SAFETY: a zeroed siginfo_t is valid storage for waitid to fill.
        let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
        // SAFETY: a zeroed siginfo_t for waitid to fill; WNOWAIT leaves the child unreaped.
        let waited = unsafe {
            libc::waitid(
                libc::P_PID,
                pid as libc::id_t,
                &mut info,
                libc::WEXITED | libc::WNOWAIT,
            )
        };
        if waited != 0 {
            let error = io::Error::last_os_error();
            if error.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            return Err(error);
        }
        let code = info.si_code;
        if matches!(code, libc::CLD_EXITED | libc::CLD_KILLED | libc::CLD_DUMPED) {
            return Ok(());
        }
    }
}

#[cfg(not(target_os = "macos"))]
pub fn wait_for_exit(child: &mut Child) -> io::Result<()> {
    loop {
        // SAFETY: a zeroed siginfo_t for waitid to fill; WNOWAIT leaves the program unreaped.
        let waited = unsafe {
            let mut info: libc::siginfo_t = std::mem::zeroed();
            libc::waitid(
                libc::P_PID,
                child.id() as libc::id_t,
                &mut info,
                libc::WEXITED | libc::WNOWAIT,
            )
        };
        if waited == 0 {
            return Ok(());
        }
        let error = io::Error::last_os_error();
        if error.kind() != io::ErrorKind::Interrupted {
            return Err(error);
        }
    }
}

pub fn exit_signal(status: ExitStatus) -> Option<u32> {
    status.signal().map(|signal| signal as u32)
}

fn positive_pid(pid: u32) -> Option<i32> {
    i32::try_from(pid).ok().filter(|&pid| pid > 0)
}

pub fn process_alive(pid: u32) -> bool {
    let Some(pid) = positive_pid(pid) else {
        return false;
    };
    // SAFETY: signal zero only checks process existence and permissions.
    unsafe {
        libc::kill(pid, 0) == 0 || io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
    }
}

/// The kernel's birth stamp, not wall time at the daemon: a pid may have been reused since a holder died.
#[cfg(target_vendor = "apple")]
pub fn process_stamp(pid: u32) -> Option<u64> {
    let pid = positive_pid(pid)?;
    let mut info = std::mem::MaybeUninit::<libc::proc_bsdinfo>::uninit();
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as i32;
    // SAFETY: the buffer is correctly aligned and sized for this flavor; use only a complete result.
    unsafe {
        if libc::proc_pidinfo(
            pid,
            libc::PROC_PIDTBSDINFO,
            0,
            info.as_mut_ptr().cast(),
            size,
        ) != size
        {
            return None;
        }
        let info = info.assume_init();
        Some(info.pbi_start_tvsec * 1_000_000 + info.pbi_start_tvusec)
    }
}

#[cfg(not(target_vendor = "apple"))]
pub fn process_stamp(pid: u32) -> Option<u64> {
    process_stat(pid).map(|stat| stat.stamp)
}

/// Whether this is still the same running process; an unreadable identity is not evidence of death.
pub fn same_running_process(pid: u32, expected: u64) -> Option<bool> {
    #[cfg(target_vendor = "apple")]
    {
        Some(process_stamp(pid)? == expected)
    }

    #[cfg(not(target_vendor = "apple"))]
    {
        let stat = process_stat(pid)?;
        Some(stat.stamp == expected && !stat.exited)
    }
}

#[cfg(not(target_vendor = "apple"))]
struct ProcessStat {
    stamp: u64,
    exited: bool,
}

#[cfg(not(target_vendor = "apple"))]
fn process_stat(pid: u32) -> Option<ProcessStat> {
    let pid = positive_pid(pid)?;
    // proc_pid_stat(5): state (3), num_threads (20), starttime (22), after comm, which may contain ')'.
    let stat = std::fs::read(format!("/proc/{pid}/stat")).ok()?;
    let fields = stat.rsplit(|&b| b == b')').next()?;
    let mut fields = std::str::from_utf8(fields).ok()?.split_ascii_whitespace();
    let state = fields.next()?;
    let threads = fields.nth(16)?;
    let stamp = fields.nth(1)?.parse().ok()?;
    // A zombie leader alone does not prove the thread group has released the claim and socket.
    let exited = matches!(state, "Z" | "X") && threads == "1";
    Some(ProcessStat { stamp, exited })
}

/// A stale record is not authority to signal a pid. Check the original leader, then each session member.
pub fn end_orphan(pid: u32, stamp: u64) {
    let Ok(sid) = i32::try_from(pid) else { return };
    if sid <= 1 {
        return;
    }
    // A surviving session still owns its id after its leader exited. If the id has a new leader, even a leader
    // with the same numeric pid, it is no longer our session. An inaccessible live leader is not proof of death.
    let original = || match process_stamp(pid) {
        Some(actual) => {
            // SAFETY: getsid only queries the session id.
            actual == stamp && unsafe { libc::getsid(sid) } == sid
        }
        None => !process_alive(pid),
    };
    let mut last = Vec::new();
    for _ in 0..8 {
        if !original() {
            return;
        }
        let members = session_members(sid);
        if members.is_empty() || members == last {
            return;
        }
        for &member in &members {
            if process_stamp(member as u32).is_some_and(|birth| birth >= stamp) && original() {
                kill_member(member, sid);
            }
        }
        last = members;
    }
}

/// A process killed by a signal has no exit code; report 128 + the signal, as the shell does.
pub fn exit_code(status: ExitStatus) -> i64 {
    i64::from(
        status
            .code()
            .unwrap_or_else(|| 128 + status.signal().unwrap_or(0)),
    )
}

/// The bytes of a file name, which libuv sorts directory listings by.
pub fn raw_name(name: &OsStr) -> Option<Vec<u8>> {
    Some(name.as_bytes().to_vec())
}

/// Windows only: the per-drive working directories of the `=C:` variables.
pub fn drive_cwds() -> Map<String, Value> {
    Map::new()
}

pub fn read_dir(path: &str) -> io::Result<std::fs::ReadDir> {
    std::fs::read_dir(path)
}

/// Device and inode of `path`; the metadata already has them.
pub fn path_identity(_path: &str, metadata: &Metadata, _follow: bool) -> (u64, u64) {
    identity(metadata)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;
    use std::os::unix::process::ExitStatusExt;
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    #[test]
    fn process_queries_reject_invalid_pids() {
        for pid in [0, u32::MAX] {
            assert!(!process_alive(pid), "invalid PID {pid} appeared alive");
            assert_eq!(process_stamp(pid), None);
        }
    }

    #[test]
    fn ending_a_group_kills_what_the_program_left_running() {
        // A wrapper that starts a background process in its group, prints its pid and exits, as `npx` can.
        let mut command = Command::new("/bin/sh");
        command.stdout(Stdio::piped());
        let script = "sleep 30 </dev/null >/dev/null 2>&1 & echo $!";
        configure(
            &mut command,
            &["-c".to_string(), script.to_string()],
            &Map::new(),
            true,
        );
        let mut child = spawn_command(&mut command).unwrap();
        let group = group(&child);
        let mut stdout = String::new();
        child
            .stdout
            .take()
            .unwrap()
            .read_to_string(&mut stdout)
            .unwrap();
        let sleeper: i32 = stdout.trim().parse().unwrap();
        wait_for_exit(&mut child).unwrap();
        group.end();
        assert!(child.wait().unwrap().success());
        // The killed sleeper is an orphan; it is gone once init has reaped it.
        let deadline = Instant::now() + Duration::from_secs(5);
        // SAFETY: signal 0 only checks that the process exists.
        while unsafe { libc::kill(sleeper, 0) } == 0 && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        // SAFETY: as above.
        assert_ne!(unsafe { libc::kill(sleeper, 0) }, 0);
    }

    #[test]
    fn killing_a_session_kills_its_jobs_in_groups_of_their_own() {
        // A shell with job control, as a terminal's is: its background job gets a process group of its own (bash: a
        // POSIX `sh` may not do job control without a terminal).
        let mut command = Command::new("bash");
        command.stdout(Stdio::piped());
        let script = "set -m; sleep 30 </dev/null >/dev/null 2>&1 & echo $!; wait";
        configure(
            &mut command,
            &["-c".to_string(), script.to_string()],
            &Map::new(),
            true,
        );
        let mut child = spawn_command(&mut command).unwrap();
        let mut line = Vec::new();
        let mut stdout = child.stdout.take().unwrap();
        let mut byte = [0u8; 1];
        while stdout.read(&mut byte).unwrap() == 1 && byte[0] != b'\n' {
            line.push(byte[0]);
        }
        let job: i32 = String::from_utf8(line).unwrap().trim().parse().unwrap();
        // SAFETY: plain process queries.
        assert_ne!(
            // SAFETY: plain process query on a live child pid.
            unsafe { libc::getpgid(job) },
            child.id() as i32,
            "the job has a group of its own"
        );
        kill_tree(child.id());
        let _ = child.wait();
        let deadline = Instant::now() + Duration::from_secs(5);
        // SAFETY: signal 0 only checks that the process exists.
        while unsafe { libc::kill(job, 0) } == 0 && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        // SAFETY: as above.
        assert_ne!(
            // SAFETY: signal 0 only checks that the process exists.
            unsafe { libc::kill(job, 0) },
            0,
            "the job ended with its session"
        );
    }

    #[test]
    fn a_stopped_child_is_not_an_exit() {
        struct KillOnDrop(Option<i32>);
        impl Drop for KillOnDrop {
            fn drop(&mut self) {
                if let Some(pid) = self.0 {
                    // SAFETY: signal only a child this test created, and reap it if the test has not.
                    unsafe {
                        libc::kill(pid, libc::SIGKILL);
                        let mut status = 0;
                        libc::waitpid(pid, &mut status, 0);
                    }
                }
            }
        }

        // SIGSTOP is how a kill stops a command's group on macOS. A waiter that reports the stop as an exit lets the
        // group cleanup run while the command is still alive and its forked step can escape.
        let mut child = spawn_command(
            Command::new("sleep")
                .arg("30")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null()),
        )
        .unwrap();
        let pid = child.id() as i32;
        let mut reap = KillOnDrop(Some(pid));
        // SAFETY: signal a child this test created.
        assert_eq!(unsafe { libc::kill(pid, libc::SIGSTOP) }, 0);
        // Wait until the stop is visible without consuming its wait event, so `wait_for_exit` is called while the
        // child is stopped with that event still unread.
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            #[cfg(target_vendor = "apple")]
            let stopped = {
                let mut info = std::mem::MaybeUninit::<libc::proc_bsdinfo>::uninit();
                let size = std::mem::size_of::<libc::proc_bsdinfo>() as i32;
                // SAFETY: a correctly sized buffer for this flavor; use only a complete result.
                unsafe {
                    libc::proc_pidinfo(
                        pid,
                        libc::PROC_PIDTBSDINFO,
                        0,
                        info.as_mut_ptr().cast(),
                        size,
                    ) == size
                        && info.assume_init().pbi_status == 4
                }
            };
            #[cfg(not(target_vendor = "apple"))]
            let stopped = std::fs::read_to_string(format!("/proc/{pid}/stat"))
                .ok()
                .and_then(|stat| stat.rsplit(')').next().map(str::to_string))
                .is_some_and(|rest| rest.trim_start().starts_with('T'));
            if stopped {
                break;
            }
            assert!(Instant::now() < deadline, "the child never stopped");
            std::thread::sleep(Duration::from_millis(5));
        }

        let (exited, wait) = mpsc::channel();
        let waiter = std::thread::spawn(move || {
            let result = wait_for_exit(&mut child);
            let _ = exited.send(result);
            child
        });
        assert!(
            wait.recv_timeout(Duration::from_millis(100)).is_err(),
            "wait_for_exit must not report a stopped child as exited"
        );
        // SAFETY: signal a child this test created.
        assert_eq!(unsafe { libc::kill(pid, libc::SIGKILL) }, 0);
        assert!(
            wait.recv_timeout(Duration::from_secs(5))
                .expect("the exited child is reported")
                .is_ok()
        );
        let mut child = waiter.join().unwrap();
        let status = child.wait().unwrap();
        reap.0 = None;
        assert_eq!(status.signal(), Some(libc::SIGKILL));
    }
}
