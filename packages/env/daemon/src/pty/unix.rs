//! The pseudo-terminal on Unix: `openpty`, the program leading a new session with the terminal as its controlling
//! terminal, and its master side read and written as a pipe (`sys::read_pipe`, `sys::PipeWriter`).

use super::{Foreground, PtyRequest, Started};
use crate::errors::Failure;
use crate::sys::PipeWriter;
use serde_json::Value;
use std::ffi::{CStr, OsStr};
use std::fs::{File, OpenOptions};
use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::OpenOptionsExt;
use std::os::unix::process::CommandExt;
use std::process::{Command, Stdio};

/// The terminal: its master side and the program leading its session.
pub struct Pty {
    master: File,
    /// The program's process id, which is also its process group's (it leads the terminal's session).
    pid: u32,
}

/// Start the request's program in a new terminal of its size.
pub fn spawn(request: &PtyRequest) -> Result<Started, Failure> {
    let failed = |error: io::Error| Failure::new("spawn_error", error.to_string());
    let (master, reader, writer, child) = open(request).map_err(failed)?;
    let group = crate::sys::group(&child);
    Ok(Started {
        pty: Pty {
            master,
            pid: child.id(),
        },
        reader,
        writer,
        child,
        group,
    })
}

impl Pty {
    /// Change the terminal's size; the program receives `SIGWINCH`.
    pub fn resize(&self, cols: u16, rows: u16) -> Result<(), Failure> {
        let size = winsize(cols, rows);
        // SAFETY: TIOCSWINSZ reads one winsize from a valid pointer.
        check(unsafe { libc::ioctl(self.master.as_raw_fd(), libc::TIOCSWINSZ as _, &size) })
            .map_err(|error| Failure::io(&error, "ioctl", "pty"))?;
        Ok(())
    }

    /// The terminal's foreground process group: the program's own, or a job's.
    pub fn foreground(&self) -> Result<Foreground, Failure> {
        // SAFETY: tcgetpgrp on a descriptor the terminal owns.
        let group = unsafe { libc::tcgetpgrp(self.master.as_raw_fd()) };
        if group < 0 {
            return Err(Failure::io(&io::Error::last_os_error(), "tcgetpgrp", "pty"));
        }
        if group == 0 || group as u32 == self.pid {
            return Ok(Foreground::Program);
        }
        Ok(Foreground::Job {
            pid: group as u32,
            name: process_name(group),
        })
    }
}

fn check(result: libc::c_int) -> io::Result<libc::c_int> {
    if result < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(result)
    }
}

fn winsize(cols: u16, rows: u16) -> libc::winsize {
    libc::winsize {
        ws_row: rows,
        ws_col: cols,
        ws_xpixel: 0,
        ws_ypixel: 0,
    }
}

/// A process's name, if it still runs and the system tells.
#[cfg(target_vendor = "apple")]
fn process_name(pid: libc::pid_t) -> Option<String> {
    let mut buffer = [0u8; 256];
    // SAFETY: proc_name writes at most `buffer.len()` bytes and returns how many.
    let length = unsafe { libc::proc_name(pid, buffer.as_mut_ptr().cast(), buffer.len() as u32) };
    (length > 0).then(|| String::from_utf8_lossy(&buffer[..length as usize]).into_owned())
}

#[cfg(any(target_os = "linux", target_os = "android"))]
fn process_name(pid: libc::pid_t) -> Option<String> {
    let name = std::fs::read_to_string(format!("/proc/{pid}/comm")).ok()?;
    Some(name.trim_end().to_string()).filter(|name| !name.is_empty())
}

#[cfg(not(any(target_vendor = "apple", target_os = "linux", target_os = "android")))]
fn process_name(_pid: libc::pid_t) -> Option<String> {
    None
}

fn cloexec(fd: libc::c_int) -> io::Result<()> {
    // SAFETY: fcntl on a descriptor this function's caller owns.
    unsafe {
        let flags = check(libc::fcntl(fd, libc::F_GETFD))?;
        check(libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC))?;
    }
    Ok(())
}

/// The program to run: `argv`, or the user's shell as a login shell (`-` before its name, as `login` does).
fn command(request: &PtyRequest) -> Command {
    match &request.argv {
        Some(argv) => {
            let mut command = Command::new(&argv[0]);
            command.args(&argv[1..]);
            command
        }
        None => {
            let shell = request
                .env
                .get("SHELL")
                .and_then(Value::as_str)
                .map(str::to_string)
                .or_else(|| std::env::var("SHELL").ok())
                .filter(|shell| !shell.is_empty() && crate::sys::path_exists(shell))
                .unwrap_or_else(|| "/bin/sh".into());
            let name = shell.rsplit('/').next().unwrap_or("sh").to_string();
            let mut command = Command::new(&shell);
            command.arg0(format!("-{name}"));
            command
        }
    }
}

/// Open a PTY pair with `FD_CLOEXEC` set atomically at open time where supported, falling back to `openpty` +
/// `fcntl(FD_CLOEXEC)` only when `O_CLOEXEC` is rejected (`EINVAL`) or unavailable on the platform.
fn open_pty_pair(cols: u16, rows: u16) -> io::Result<(OwnedFd, File)> {
    let size = winsize(cols, rows);
    #[cfg(any(target_os = "linux", target_os = "android", target_vendor = "apple"))]
    {
        match open_pty_cloexec(&size) {
            Ok(pair) => return Ok(pair),
            Err(error) if error.raw_os_error() == Some(libc::EINVAL) => {}
            Err(error) => return Err(error),
        }
    }
    open_pty_fallback(&size)
}

#[cfg(any(target_os = "linux", target_os = "android"))]
use libc::ptsname_r;

#[cfg(target_vendor = "apple")]
unsafe extern "C" {
    /// Available since macOS 10.13.4; libc 0.2.191 does not re-export it on Apple targets.
    ///
    /// # Safety
    /// `fd` must remain an open primary PTY descriptor and `buf` must be exclusively writable
    /// for `buflen` bytes throughout the call.
    fn ptsname_r(fd: libc::c_int, buf: *mut libc::c_char, buflen: libc::size_t) -> libc::c_int;
}

#[cfg(any(target_os = "linux", target_os = "android", target_vendor = "apple"))]
fn open_pty_cloexec(size: &libc::winsize) -> io::Result<(OwnedFd, File)> {
    // SAFETY: posix_openpt returns a new descriptor or -1 with errno.
    let master_fd = unsafe { libc::posix_openpt(libc::O_RDWR | libc::O_NOCTTY | libc::O_CLOEXEC) };
    check(master_fd)?;
    // SAFETY: master_fd is a newly opened descriptor owned by this function.
    let master = unsafe { OwnedFd::from_raw_fd(master_fd) };
    // SAFETY: grantpt/unlockpt act on the PTY primary descriptor owned above.
    unsafe {
        check(libc::grantpt(master.as_raw_fd()))?;
        check(libc::unlockpt(master.as_raw_fd()))?;
    }
    let mut name = [0u8; 128];
    // SAFETY: `master` owns the valid primary PTY fd and `name` is our exclusive, writable
    // 128-byte buffer. Both remain live while ptsname_r writes at most name.len() bytes.
    let result = unsafe { ptsname_r(master.as_raw_fd(), name.as_mut_ptr().cast(), name.len()) };
    if result != 0 {
        return Err(if result > 0 {
            io::Error::from_raw_os_error(result)
        } else {
            io::Error::last_os_error()
        });
    }
    let path = CStr::from_bytes_until_nul(&name)
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "ptsname_r missing NUL"))?;
    let slave = OpenOptions::new()
        .read(true)
        .write(true)
        .custom_flags(libc::O_NOCTTY | libc::O_CLOEXEC)
        .open(OsStr::from_bytes(path.to_bytes()))?;
    // SAFETY: TIOCSWINSZ reads one winsize from a valid pointer.
    check(unsafe { libc::ioctl(slave.as_raw_fd(), libc::TIOCSWINSZ as _, size) })?;
    Ok((master, slave))
}

fn open_pty_fallback(size: &libc::winsize) -> io::Result<(OwnedFd, File)> {
    // Serialize non-atomic openpty + cloexec against concurrent child spawns.
    let _fd = crate::sys::fd_guard();
    let mut master: libc::c_int = -1;
    let mut slave: libc::c_int = -1;
    let mut size = *size;
    // SAFETY: openpty writes two descriptors; the name and termios are not requested.
    check(unsafe {
        libc::openpty(
            &mut master,
            &mut slave,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &raw mut size,
        )
    })?;
    // SAFETY: openpty returned two new descriptors this function now owns.
    let (master, slave) = unsafe { (OwnedFd::from_raw_fd(master), OwnedFd::from_raw_fd(slave)) };
    cloexec(master.as_raw_fd())?;
    cloexec(slave.as_raw_fd())?;
    Ok((master, File::from(slave)))
}

/// Open the terminal and start the program in it: its master side three times (for resizing, reading and writing,
/// duplicated before the program starts, so no failure after it leaves it running unregistered) and the program.
fn open(request: &PtyRequest) -> io::Result<(File, File, PipeWriter<File>, std::process::Child)> {
    let (master, slave) = open_pty_pair(request.cols, request.rows)?;
    let mut command = command(request);
    command
        .current_dir(&request.cwd)
        .stdin(Stdio::from(slave.try_clone()?))
        .stdout(Stdio::from(slave.try_clone()?))
        .stderr(Stdio::from(slave.try_clone()?));
    if !request.inherit_env {
        command.env_clear();
    }
    for (key, value) in &request.env {
        if let Some(value) = value.as_str() {
            command.env(key, value);
        }
    }
    // SAFETY: only async-signal-safe calls between fork and exec.
    unsafe {
        command.pre_exec(|| {
            // A new session whose controlling terminal is the pty (stdin), so job control and SIGHUP work; default
            // signal handling and an empty mask, as for `exec`.
            if libc::setsid() < 0 {
                return Err(io::Error::last_os_error());
            }
            if libc::ioctl(0, libc::TIOCSCTTY as _, 0) < 0 {
                return Err(io::Error::last_os_error());
            }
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
    let master = File::from(master);
    let (reader, writer) = (master.try_clone()?, PipeWriter::new(master.try_clone()?)?);
    let child = {
        let _spawn = crate::sys::spawn_guard();
        command.spawn()?
    };
    // Only the program holds the terminal now, so reads end once it and its descendants close it.
    drop(slave);
    Ok((master, reader, writer, child))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};

    fn assert_cloexec_and_size(master: &OwnedFd, slave: &File, cols: u16, rows: u16) {
        for fd in [master.as_raw_fd(), slave.as_raw_fd()] {
            // SAFETY: fcntl F_GETFD on open descriptors owned by this test.
            let flags = check(unsafe { libc::fcntl(fd, libc::F_GETFD) }).unwrap();
            assert_ne!(flags & libc::FD_CLOEXEC, 0, "fd {fd} missing FD_CLOEXEC");
        }
        let mut actual = winsize(0, 0);
        // SAFETY: TIOCGWINSZ writes one winsize into `actual`.
        check(unsafe { libc::ioctl(master.as_raw_fd(), libc::TIOCGWINSZ as _, &mut actual) })
            .unwrap();
        assert_eq!((actual.ws_col, actual.ws_row), (cols, rows));
    }

    #[cfg(any(target_os = "linux", target_os = "android", target_vendor = "apple"))]
    #[test]
    fn atomic_pty_open_sets_cloexec_and_window_size() {
        let (master, slave) = match open_pty_cloexec(&winsize(132, 43)) {
            Ok(pair) => pair,
            Err(error) if error.raw_os_error() == Some(libc::EINVAL) => return,
            Err(error) => panic!("open_pty_cloexec failed: {error}"),
        };
        assert_cloexec_and_size(&master, &slave, 132, 43);
    }

    #[test]
    #[ignore = "started by concurrent_pty_open_and_spawn_never_leak_pty_fds"]
    fn check_no_inherited_pty_fd() {
        // Enumerate every open descriptor above stderr directly so transient PTY leaks are caught at any FD number.
        let fd_dir = if cfg!(any(target_os = "linux", target_os = "android")) {
            "/proc/self/fd"
        } else {
            "/dev/fd"
        };
        let open_fds: Vec<libc::c_int> = std::fs::read_dir(fd_dir)
            .unwrap()
            .filter_map(|entry| entry.ok()?.file_name().to_str()?.parse().ok())
            .filter(|&fd| fd >= 3)
            .collect();
        // `ReadDir` is dropped before probing, so its own directory descriptor is already closed.
        for fd in open_fds {
            // SAFETY: F_GETFD probes whether `fd` is still open without mutating it.
            if unsafe { libc::fcntl(fd, libc::F_GETFD) } < 0 {
                continue;
            }
            let mut ws = winsize(0, 0);
            // SAFETY: isatty and TIOCGWINSZ only inspect an open descriptor we just confirmed exists.
            let is_pty = unsafe {
                libc::isatty(fd) == 1 || libc::ioctl(fd, libc::TIOCGWINSZ as _, &mut ws) == 0
            };
            if is_pty {
                std::process::exit(99);
            }
        }
    }

    #[test]
    fn concurrent_pty_open_and_spawn_never_leak_pty_fds() {
        struct StopOnDrop<'a>(&'a AtomicBool);
        impl Drop for StopOnDrop<'_> {
            fn drop(&mut self) {
                self.0.store(true, Ordering::Relaxed);
            }
        }

        let (pair_master, pair_slave) = open_pty_pair(80, 24).unwrap();
        assert_cloexec_and_size(&pair_master, &pair_slave, 80, 24);
        let done = AtomicBool::new(false);
        let helper = std::env::current_exe()
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let args = vec![
            "--ignored".to_string(),
            "--exact".to_string(),
            "pty::unix::tests::check_no_inherited_pty_fd".to_string(),
        ];
        let tmpdir = crate::sys::tmpdir();
        let env = serde_json::Map::new();
        let launch = crate::sys::Launch {
            cwd: &tmpdir,
            env: &env,
            inherit_env: true,
        };
        std::thread::scope(|scope| {
            let _stop = StopOnDrop(&done);
            for _ in 0..2 {
                let done = &done;
                scope.spawn(move || {
                    while !done.load(Ordering::Relaxed) {
                        let pair = open_pty_fallback(&winsize(80, 24)).unwrap();
                        assert_cloexec_and_size(&pair.0, &pair.1, 80, 24);
                        drop(pair);
                    }
                });
            }
            for _ in 0..64 {
                let (mut child, _group) =
                    crate::sys::spawn(&helper, &args, &launch, crate::sys::Input::Null).unwrap();
                let status = child.wait().unwrap();
                assert!(status.success(), "child inherited PTY fd: {status}");
            }
        });
    }
}
