//! Interrupt native blocking file syscalls without interrupting another request on a reused worker.

use crate::exec::Control;
use crate::sys;
use std::io;
use std::sync::atomic::{AtomicBool, Ordering};

pub fn check(stop: &AtomicBool) -> io::Result<()> {
    if stop.load(Ordering::SeqCst) {
        Err(sys::synthetic("aborted"))
    } else {
        Ok(())
    }
}

pub fn retry<T>(stop: &AtomicBool, mut syscall: impl FnMut() -> io::Result<T>) -> io::Result<T> {
    loop {
        check(stop)?;
        match syscall() {
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
            result => return result,
        }
    }
}

#[cfg(unix)]
pub use unix::Waits;

#[cfg(unix)]
mod unix {
    use super::{Control, io};
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicPtr, Ordering};
    use std::sync::{Arc, Condvar, Mutex, OnceLock};
    use std::thread;
    use std::time::Duration;

    // Ignored by default and unused by the daemon. A no-op handler without SA_RESTART turns a wait into EINTR.
    const SIGNAL: libc::c_int = libc::SIGURG;
    static SIGNAL_SETUP: OnceLock<Result<(), libc::c_int>> = OnceLock::new();

    #[derive(Default)]
    pub struct Waits {
        state: Mutex<State>,
        changed: Condvar,
    }

    #[derive(Default)]
    struct State {
        active: HashMap<usize, ActiveWait>,
        closed: bool,
    }

    struct ActiveWait {
        // pthread_t is a pointer on musl. Keep its provenance in shareable storage; only its address
        // is used as a key. Integer pthread_t values on the other targets round-trip as opaque tokens.
        thread: AtomicPtr<()>,
        control: Arc<Control>,
    }

    struct Registered<'a> {
        waits: &'a Waits,
        thread_key: usize,
        old_mask: libc::sigset_t,
    }

    impl Waits {
        pub fn start(self: &Arc<Self>) -> io::Result<()> {
            SIGNAL_SETUP
                .get_or_init(install_interrupt)
                .map_err(io::Error::from_raw_os_error)?;
            let waits = self.clone();
            thread::Builder::new().spawn(move || waits.interrupt_cancelled())?;
            Ok(())
        }

        pub fn run<T>(
            &self,
            control: &Arc<Control>,
            operation: impl FnOnce() -> T,
        ) -> io::Result<T> {
            // The operation checks cancellation at its syscall boundary. Let it unwind its own state
            // even when cancellation arrived first (e.g. poison a write handle whose chunk failed).
            let _registered = self.register(control)?;
            Ok(operation())
        }

        fn register(&self, control: &Arc<Control>) -> io::Result<Registered<'_>> {
            let mut state = self.state.lock().unwrap();
            if state.closed {
                return Err(crate::sys::synthetic("aborted"));
            }
            // SAFETY: this affects only the calling worker's mask and saves its previous mask.
            let (thread, old_mask) = unsafe {
                let mut set = std::mem::zeroed();
                libc::sigemptyset(&mut set);
                libc::sigaddset(&mut set, SIGNAL);
                let mut old_mask = std::mem::zeroed();
                let error = libc::pthread_sigmask(libc::SIG_UNBLOCK, &set, &mut old_mask);
                if error != 0 {
                    return Err(io::Error::from_raw_os_error(error));
                }
                (libc::pthread_self() as *mut (), old_mask)
            };
            let thread_key = thread.addr();
            state.active.insert(
                thread_key,
                ActiveWait {
                    thread: AtomicPtr::new(thread),
                    control: control.clone(),
                },
            );
            Ok(Registered {
                waits: self,
                thread_key,
                old_mask,
            })
        }

        pub fn notify_cancel(&self) {
            // Pair the notification with the pump's predicate check before it goes to sleep.
            let _state = self.state.lock().unwrap();
            self.changed.notify_one();
        }

        pub fn close(&self) {
            let mut state = self.state.lock().unwrap();
            state.closed = true;
            for wait in state.active.values() {
                wait.control.aborted.store(true, Ordering::SeqCst);
            }
            self.changed.notify_one();
        }

        fn interrupt_cancelled(&self) {
            let mut state = self.state.lock().unwrap();
            loop {
                if state.closed && state.active.is_empty() {
                    return;
                }
                let mut pending = false;
                for wait in state.active.values_mut() {
                    if wait.control.aborted.load(Ordering::SeqCst) {
                        pending = true;
                        let thread = *wait.thread.get_mut() as libc::pthread_t;
                        // SAFETY: registration cannot be dropped (nor the registered thread exit) while we hold
                        // its mutex. The signal handler does not touch shared memory.
                        unsafe { libc::pthread_kill(thread, SIGNAL) };
                    }
                }
                state = if pending {
                    // A signal can land between a worker's cancellation check and its syscall. Retry only while
                    // a cancelled worker is still registered, without polling during ordinary file I/O.
                    self.changed
                        .wait_timeout(state, Duration::from_millis(20))
                        .unwrap()
                        .0
                } else {
                    self.changed.wait(state).unwrap()
                };
            }
        }
    }

    impl Drop for Registered<'_> {
        fn drop(&mut self) {
            let mut state = self.waits.state.lock().unwrap();
            let cancelled = state
                .active
                .remove(&self.thread_key)
                .is_some_and(|wait| wait.control.aborted.load(Ordering::SeqCst));
            // SAFETY: restore the mask on the same thread that installed it, after excluding further signals to
            // this operation. pthread_sigmask delivers any pending unblocked signal before returning.
            unsafe {
                libc::pthread_sigmask(libc::SIG_SETMASK, &self.old_mask, std::ptr::null_mut());
            }
            if state.closed || cancelled {
                self.waits.changed.notify_one();
            }
        }
    }

    extern "C" fn interrupt(_: libc::c_int) {}

    fn install_interrupt() -> Result<(), libc::c_int> {
        // SAFETY: initialize a sigaction for a plain no-op signal handler.
        unsafe {
            let mut action: libc::sigaction = std::mem::zeroed();
            action.sa_sigaction = interrupt as *const () as libc::sighandler_t;
            libc::sigemptyset(&mut action.sa_mask);
            if libc::sigaction(SIGNAL, &action, std::ptr::null_mut()) == 0 {
                Ok(())
            } else {
                Err(io::Error::last_os_error()
                    .raw_os_error()
                    .unwrap_or(libc::EINVAL))
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::io::Read;
        use std::sync::mpsc;

        #[test]
        fn cancelling_reaches_a_syscall_entered_after_the_first_interrupt() {
            let waits = Arc::<Waits>::default();
            waits.start().unwrap();
            let control = Arc::<Control>::default();
            let (mut read, write) = crate::sys::pipe().unwrap();
            let (ready, entered) = mpsc::channel();
            let (done, result) = mpsc::channel();
            let worker = {
                let (waits, control) = (waits.clone(), control.clone());
                thread::spawn(move || {
                    let reads = waits
                        .run(&control, || {
                            ready.send(()).unwrap();
                            // The first signal was already delivered before the second syscall began.
                            // It must not be the only signal, even if the second call ignores the flag.
                            let first = read.read(&mut [0u8; 1]);
                            let second = read.read(&mut [0u8; 1]);
                            (first, second)
                        })
                        .unwrap();
                    done.send(reads).unwrap();
                })
            };
            entered.recv_timeout(Duration::from_secs(5)).unwrap();
            control.cancel(false);
            waits.notify_cancel();
            let reads = result.recv_timeout(Duration::from_secs(5));
            // If interrupted reads are broken, close the writer before joining so the test cannot strand them.
            drop(write);
            worker.join().unwrap();
            waits.close();
            let (first, second) = reads.expect("a later syscall stayed blocked after cancellation");
            assert_eq!(first.unwrap_err().kind(), io::ErrorKind::Interrupted);
            assert_eq!(second.unwrap_err().kind(), io::ErrorKind::Interrupted);
        }
    }
}

#[cfg(not(unix))]
#[derive(Default)]
pub struct Waits;

#[cfg(not(unix))]
impl Waits {
    pub fn run<T>(&self, _control: &Control, operation: impl FnOnce() -> T) -> io::Result<T> {
        Ok(operation())
    }
}
