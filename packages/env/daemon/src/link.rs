//! One client's link, as every mode speaking the wire protocol runs it (docs/protocol.md): the sync line, the frame
//! writer on a thread of its own, a ping every 5 seconds, and the end of the link when nothing arrived for 30 seconds.
//! `serve`, the agent's env channels and `pi-env http` differ only in the operations they answer.

use crate::frame::{Frame, PING};
use crate::output::Output;
use serde_json::json;
use std::io::{self, BufReader, BufWriter, Read, Write};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

const PING_INTERVAL: Duration = Duration::from_secs(5);
const SILENCE_LIMIT: Duration = Duration::from_secs(30);

/// Run a link over stdin and stdout: the sync line `PI-ENV <token>\n`, then `serve`'s frames until stdin ends.
/// `silent` runs once when no byte arrived for 30 seconds.
pub fn stdio(
    token: &str,
    silent: impl FnOnce() + Send + 'static,
    serve: impl FnOnce(&Arc<Output>, &mut dyn Read) -> io::Result<()>,
) -> io::Result<()> {
    {
        let mut stdout = io::stdout().lock();
        writeln!(stdout, "PI-ENV {token}")?;
        stdout.flush()?;
    }
    run(
        io::stdin().lock(),
        || BufWriter::with_capacity(1 << 20, io::stdout().lock()),
        silent,
        serve,
    )
}

/// Run `serve` on frames from `input`, its replies going to the writer `writer` makes (on the writer's own thread),
/// with pings and the silence limit; `silent` runs once when no byte arrived for 30 seconds. Once `serve` returned
/// (input ended), the frames it queued are written before this returns.
pub fn run<W: Write>(
    input: impl Read,
    writer: impl FnOnce() -> W + Send + 'static,
    silent: impl FnOnce() + Send + 'static,
    serve: impl FnOnce(&Arc<Output>, &mut dyn Read) -> io::Result<()>,
) -> io::Result<()> {
    run_with(input, writer, silent, serve, PING_INTERVAL, SILENCE_LIMIT)
}

fn run_with<W: Write>(
    input: impl Read,
    writer: impl FnOnce() -> W + Send + 'static,
    silent: impl FnOnce() + Send + 'static,
    serve: impl FnOnce(&Arc<Output>, &mut dyn Read) -> io::Result<()>,
    ping_interval: Duration,
    silence_limit: Duration,
) -> io::Result<()> {
    let output = Arc::new(Output::default());
    let writer = {
        let output = output.clone();
        thread::spawn(move || output.run(&mut writer()))
    };
    let started = Instant::now();
    let last_seen = Arc::new(AtomicU64::new(0));
    let ended = Arc::new((Mutex::new(false), Condvar::new()));
    let ping = {
        let output = output.clone();
        let last_seen = last_seen.clone();
        let ended = ended.clone();
        thread::spawn(move || {
            let mut guard = ended.0.lock().unwrap();
            while !*guard {
                let (next, _) = ended
                    .1
                    .wait_timeout_while(guard, ping_interval, |done| !*done)
                    .unwrap();
                guard = next;
                if *guard {
                    return;
                }
                output.control(Frame::new(PING, 0, json!({})));
                let silent_for = started
                    .elapsed()
                    .saturating_sub(Duration::from_millis(last_seen.load(Ordering::Acquire)));
                if silent_for > silence_limit {
                    silent();
                    return;
                }
            }
        })
    };
    let mut input = BufReader::with_capacity(
        1 << 20,
        Seen {
            inner: input,
            started,
            last_seen,
        },
    );
    let result = serve(&output, &mut input);
    {
        let mut done = ended.0.lock().unwrap();
        *done = true;
        ended.1.notify_all();
    }
    let _ = ping.join();
    output.close();
    let _ = writer.join();
    result
}

/// Input that records when bytes last arrived, so a large frame arriving slowly counts as a live client.
struct Seen<R> {
    inner: R,
    started: Instant,
    last_seen: Arc<AtomicU64>,
}

impl<R: Read> Read for Seen<R> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let read = self.inner.read(buffer)?;
        if read > 0 {
            let elapsed = self.started.elapsed().as_millis().min(u128::from(u64::MAX)) as u64;
            self.last_seen.store(elapsed, Ordering::Release);
        }
        Ok(read)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::frame::{PING, read_frame};
    use std::sync::atomic::AtomicBool;
    use std::sync::mpsc;

    #[test]
    fn closes_promptly_and_joins_ping_thread_without_firing_silent() {
        let silent_called = Arc::new(AtomicBool::new(false));
        let flag = silent_called.clone();
        let started = Instant::now();
        run_with(
            io::empty(),
            Vec::<u8>::new,
            move || {
                flag.store(true, Ordering::SeqCst);
            },
            |_output, _input| Ok(()),
            Duration::from_secs(60),
            Duration::from_secs(60),
        )
        .unwrap();
        assert!(started.elapsed() < Duration::from_secs(1));
        assert!(!silent_called.load(Ordering::SeqCst));
    }

    fn test_pipe() -> (io::PipeReader, io::PipeWriter) {
        #[cfg(unix)]
        {
            crate::sys::pipe().unwrap()
        }
        #[cfg(not(unix))]
        {
            io::pipe().unwrap()
        }
    }

    #[test]
    fn fires_silent_after_monotonic_inactivity_and_resets_on_reads() {
        // 1. Idle input triggers PING frames and `silent` once silence exceeds the limit.
        let (input_read, input_write) = test_pipe();
        let writer_cell = Arc::new(Mutex::new(Some(input_write)));
        let silent_called = Arc::new(AtomicBool::new(false));
        let out_bytes = Arc::new(Mutex::new(Vec::new()));

        struct Capture(Arc<Mutex<Vec<u8>>>);
        impl Write for Capture {
            fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
                self.0.lock().unwrap().extend_from_slice(buf);
                Ok(buf.len())
            }
            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }

        let out_clone = out_bytes.clone();
        let silent_flag = silent_called.clone();
        let close_write = writer_cell.clone();
        run_with(
            input_read,
            move || Capture(out_clone),
            move || {
                silent_flag.store(true, Ordering::SeqCst);
                close_write.lock().unwrap().take();
            },
            |_output, input| {
                let mut buf = [0u8; 16];
                let _ = input.read(&mut buf)?;
                Ok(())
            },
            Duration::from_millis(15),
            Duration::from_millis(50),
        )
        .unwrap();
        assert!(silent_called.load(Ordering::SeqCst));
        let captured = out_bytes.lock().unwrap().clone();
        let mut cursor = captured.as_slice();
        let mut saw_ping = false;
        while let Some(frame) = read_frame(&mut cursor).unwrap() {
            if frame.kind == PING {
                saw_ping = true;
            }
        }
        assert!(saw_ping, "expected at least one PING frame");

        // 2. Periodic reads update monotonic `last_seen` so `silent` does not fire even past `silence_limit`.
        let (input_read, mut input_write) = test_pipe();
        let (done_tx, done_rx) = mpsc::channel();
        let feeder = thread::spawn(move || {
            let _ = input_write.write_all(b"x");
            for _ in 0..14 {
                thread::sleep(Duration::from_millis(25));
                if input_write.write_all(b"x").is_err() {
                    break;
                }
            }
            drop(input_write);
            let _ = done_tx.send(());
        });
        let silent_called = Arc::new(AtomicBool::new(false));
        let flag = silent_called.clone();
        run_with(
            input_read,
            Vec::<u8>::new,
            move || {
                flag.store(true, Ordering::SeqCst);
            },
            |_output, input| {
                let mut buf = [0u8; 1];
                while input.read(&mut buf)? > 0 {}
                Ok(())
            },
            Duration::from_millis(25),
            Duration::from_millis(250),
        )
        .unwrap();
        feeder.join().unwrap();
        assert!(done_rx.try_recv().is_ok());
        assert!(!silent_called.load(Ordering::SeqCst));
    }
}
