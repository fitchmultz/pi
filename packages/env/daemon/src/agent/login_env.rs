//! The user's login environment for the agent: a service starts with a bare environment (launchd's PATH is
//! `/usr/bin:/bin:/usr/sbin:/sbin`), while commands of a session should see what an SSH login gives them. The agent
//! therefore runs the login shell once at startup, `$SHELL -l -c 'env -0'`, and takes its environment as its own.

use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, mpsc};
use std::time::{Duration, Instant};

/// How long the login shell may take; a slower one leaves the agent's environment as it is.
const TIMEOUT: Duration = Duration::from_secs(10);
/// How long output is still read after the shell exited.
const EXIT_GRACE: Duration = Duration::from_millis(200);
/// Printed before the environment, so whatever the login files print is skipped.
const MARKER: &str = "__PI_ENV_LOGIN_ENVIRONMENT__";

/// Replace this process's environment with the login shell's. Call before any other thread starts: changing the
/// environment is not thread-safe.
pub fn adopt() -> Result<usize, String> {
    let shell = login_shell();
    let variables = capture(&shell)?;
    let count = variables.len();
    let keep: std::collections::HashSet<&str> =
        variables.iter().map(|(key, _)| key.as_str()).collect();
    let stale: Vec<String> = std::env::vars_os()
        .filter_map(|(key, _)| key.into_string().ok())
        .filter(|key| !keep.contains(key.as_str()))
        .collect();
    for key in stale {
        // SAFETY: no other thread runs yet (the caller's contract).
        unsafe { std::env::remove_var(key) };
    }
    for (key, value) in &variables {
        // SAFETY: as above.
        unsafe { std::env::set_var(key, value) };
    }
    Ok(count)
}

/// `SHELL`, else the user's shell in the password database, else `/bin/sh`.
fn login_shell() -> String {
    if let Ok(shell) = std::env::var("SHELL")
        && !shell.is_empty()
    {
        return shell;
    }
    // SAFETY: getpwuid returns a pointer into static storage or null; it is read before any other call.
    unsafe {
        let entry = libc::getpwuid(libc::getuid());
        if !entry.is_null() && !(*entry).pw_shell.is_null() {
            let shell = std::ffi::CStr::from_ptr((*entry).pw_shell)
                .to_string_lossy()
                .into_owned();
            if !shell.is_empty() {
                return shell;
            }
        }
    }
    "/bin/sh".into()
}

/// The login shell's output, read until it ends, or until the shell exited and EXIT_GRACE passed, or TIMEOUT: a
/// background job the login files started may hold stdout open forever.
fn capture(shell: &str) -> Result<Vec<(String, String)>, String> {
    let child = {
        let _spawn = crate::sys::spawn_guard();
        Command::new(shell)
            .args(["-l", "-c", &format!("printf '%s' {MARKER}; env -0")])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|error| format!("{shell}: {error}"))?
    };
    let bytes = read_output(child).map_err(|error| format!("{shell}: {error}"))?;
    parse(&bytes).ok_or_else(|| {
        format!(
            "{shell} -l printed no environment within {} s",
            TIMEOUT.as_secs()
        )
    })
}

fn read_output(mut child: Child) -> Result<Vec<u8>, String> {
    let (chunks, received) = mpsc::channel();
    let stop = Arc::new(AtomicBool::new(false));
    let reader = child
        .stdout
        .take()
        .ok_or_else(|| std::io::Error::other("missing stdout pipe"))
        .and_then(|stdout| {
            let stop = Arc::clone(&stop);
            std::thread::Builder::new().spawn(move || {
                crate::sys::read_pipe(stdout, &stop, |bytes| chunks.send(bytes.to_vec()).is_ok());
            })
        })
        .map_err(|error| {
            drop(child.kill());
            drop(child.wait());
            format!("cannot start output reader: {error}")
        })?;
    let deadline = Instant::now() + TIMEOUT;
    let mut exited_at: Option<Instant> = None;
    let mut bytes = Vec::new();
    loop {
        let now = Instant::now();
        if exited_at.is_none() && child.try_wait().ok().flatten().is_some() {
            exited_at = Some(now);
        }
        let until = exited_at.map_or(deadline, |exited| (exited + EXIT_GRACE).min(deadline));
        if now >= until {
            break;
        }
        match received.recv_timeout((until - now).min(Duration::from_millis(20))) {
            Ok(chunk) => bytes.extend_from_slice(&chunk),
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
    // A background job may still hold stdout. Stop the polling reader and join it before
    // adopt() mutates the process environment, even when the pipe never reaches EOF.
    stop.store(true, Ordering::SeqCst);
    if exited_at.is_none() {
        let _ = child.kill();
    }
    let _ = child.wait();
    reader.join().map_err(|_panic| "output reader panicked")?;
    Ok(bytes)
}

/// The `KEY=VALUE` entries after the marker, NUL-separated.
fn parse(bytes: &[u8]) -> Option<Vec<(String, String)>> {
    let text = String::from_utf8_lossy(bytes);
    let (_, environment) = text.rsplit_once(MARKER)?;
    let variables: Vec<(String, String)> = environment
        .split('\0')
        .filter_map(|entry| entry.split_once('='))
        .filter(|(key, _)| !key.is_empty() && !key.contains('\n'))
        .map(|(key, value)| (key.to_string(), value.to_string()))
        .collect();
    (!variables.is_empty()).then_some(variables)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_the_environment_after_the_marker() {
        let output = format!("motd {MARKER} noise\n{MARKER}PATH=/a:/b\0MULTI=x\ny\0EMPTY=\0");
        assert_eq!(
            parse(output.as_bytes()).unwrap(),
            vec![
                ("PATH".to_string(), "/a:/b".to_string()),
                ("MULTI".to_string(), "x\ny".to_string()),
                ("EMPTY".to_string(), String::new()),
            ]
        );
        assert!(parse(b"PATH=/a\0").is_none());
    }

    #[test]
    fn captures_a_shell_environment() {
        let variables = capture("/bin/sh").unwrap();
        assert!(variables.iter().any(|(key, _)| key == "PATH"));
    }

    #[test]
    fn does_not_wait_for_a_background_job_holding_stdout() {
        // A login shell whose profile leaves a job with stdout open, as `.profile` may.
        let dir = std::env::temp_dir().join(format!("pi-env-login-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let shell = dir.join("shell");
        std::fs::write(
            &shell,
            "#!/bin/sh\nsleep 30 &\nshift\nexec /bin/sh \"$@\"\n",
        )
        .unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&shell, std::fs::Permissions::from_mode(0o755)).unwrap();
        let started = Instant::now();
        let variables = capture(shell.to_str().unwrap()).unwrap();
        assert!(variables.iter().any(|(key, _)| key == "PATH"));
        assert!(started.elapsed() < Duration::from_secs(5));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn closes_the_reader_even_when_a_background_job_holds_stdout()
    -> Result<(), Box<dyn std::error::Error>> {
        use std::io::{ErrorKind, Write};
        use std::os::fd::OwnedFd;

        // Hold a copy of the shell's stdout as a job started by `.profile` would.
        let (reader, mut writer) = crate::sys::pipe()?;
        let mut child = {
            let _spawn = crate::sys::spawn_guard();
            Command::new("/bin/sh")
                .args(["-c", "printf hello"])
                .stdout(writer.try_clone()?)
                .spawn()?
        };
        child.stdout = Some(OwnedFd::from(reader).into());
        let started = Instant::now();
        assert_eq!(read_output(child)?, b"hello");
        assert!(started.elapsed() < Duration::from_secs(5));
        // A concurrent fork can still hold the closed reader until exec, even with FD_CLOEXEC.
        // Wait for those spawns to finish before checking that no reader survived.
        drop(crate::sys::fd_guard());
        assert_eq!(
            writer.write(b"x").unwrap_err().kind(),
            ErrorKind::BrokenPipe
        );
        Ok(())
    }
}
