//! Share the file workers with streams without making any request wait behind blocked streams.

use std::collections::VecDeque;
use std::io;
use std::sync::{Arc, Condvar, Mutex};
use std::thread;

pub const WORKERS: usize = 16;

pub type Job = Box<dyn FnOnce() + Send>;

#[derive(Clone, Copy)]
pub enum Kind {
    Regular,
    Stream,
}

#[derive(Default)]
pub struct Workers {
    state: Mutex<State>,
    changed: Condvar,
}

#[derive(Default)]
struct State {
    /// The regular lane retains its original concurrency and queue, independently of stream I/O.
    regular: VecDeque<Job>,
    active_regular: usize,
    /// Every ready job already has a worker committed to it. Only the regular lane queues for capacity.
    ready: VecDeque<Work>,
    idle: usize,
    closed: bool,
}

struct Work {
    kind: Kind,
    job: Job,
}

impl State {
    fn take_regular(&mut self) -> Option<Work> {
        if self.active_regular == WORKERS {
            return None;
        }
        let job = self.regular.pop_front()?;
        self.active_regular += 1;
        Some(Work {
            kind: Kind::Regular,
            job,
        })
    }
}

impl Workers {
    pub fn start() -> io::Result<Arc<Self>> {
        let workers = Arc::new(Self::default());
        let mut state = workers.state.lock().unwrap();
        workers.spawn()?;
        state.idle = 1;
        drop(state);
        Ok(workers)
    }

    pub fn submit(self: &Arc<Self>, kind: Kind, job: Job) -> io::Result<()> {
        self.submit_with(kind, job, || self.spawn())
    }

    fn submit_with(
        &self,
        kind: Kind,
        job: Job,
        mut spawn: impl FnMut() -> io::Result<()>,
    ) -> io::Result<()> {
        let mut state = self.state.lock().unwrap();
        if state.closed {
            return Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "file pool closed",
            ));
        }
        let regular = matches!(kind, Kind::Regular);
        if regular && state.active_regular == WORKERS {
            state.regular.push_back(job);
            return Ok(());
        }
        // A running regular operation may itself be slow. Stream admission must leave
        // an idle worker for the next regular request, even if the pool cannot grow again.
        let needed = if regular { 1 } else { 2 };
        while state.idle < needed {
            match spawn() {
                Ok(()) => state.idle += 1,
                Err(_) if regular && state.active_regular > 0 => {
                    state.regular.push_back(job);
                    return Ok(());
                }
                Err(error) => return Err(error),
            }
        }
        let job = if regular {
            state.active_regular += 1;
            if let Some(earlier) = state.regular.pop_front() {
                state.regular.push_back(job);
                earlier
            } else {
                job
            }
        } else {
            job
        };
        state.idle -= 1;
        state.ready.push_back(Work { kind, job });
        self.changed.notify_one();
        Ok(())
    }

    pub fn close(&self) {
        let mut state = self.state.lock().unwrap();
        state.closed = true;
        self.changed.notify_all();
    }

    fn spawn(self: &Arc<Self>) -> io::Result<()> {
        let workers = self.clone();
        thread::Builder::new()
            .spawn(move || workers.run())
            .map(drop)
    }

    fn run(&self) {
        let mut state = self.state.lock().unwrap();
        let mut next = None;
        loop {
            let Work { kind, job } = loop {
                if let Some(work) = next.take().or_else(|| state.ready.pop_front()) {
                    break work;
                }
                // A partial pool expansion may have supplied regular capacity even when
                // the stream that requested it failed to start.
                if state.idle > 0
                    && let Some(work) = state.take_regular()
                {
                    state.idle -= 1;
                    break work;
                }
                if state.closed {
                    return;
                }
                state = self.changed.wait(state).unwrap();
            };
            drop(state);
            job();

            state = self.state.lock().unwrap();
            if matches!(kind, Kind::Regular) {
                state.active_regular -= 1;
            }
            if let Some(work) = state.take_regular() {
                next = Some(work);
                continue;
            }
            // Retire overflow on demand: keep no more idle workers than the old fixed pool.
            // Which worker retires does not matter, so a freed stream worker can cover a stalled one.
            if state.closed || state.idle == WORKERS {
                return;
            }
            state.idle += 1;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;
    use std::sync::mpsc;
    use std::time::Duration;

    #[test]
    fn saturated_regular_and_stream_lanes_can_each_make_progress() {
        let workers = Workers::start().unwrap();
        let (started, entries) = mpsc::channel();
        // Keep each job active until its sender is dropped, even if an assertion unwinds.
        let mut release = Vec::new();
        let submit = |kind, release: &mut Vec<_>| {
            let (finish, wait) = mpsc::channel::<()>();
            release.push(finish);
            let started = started.clone();
            workers
                .submit(
                    kind,
                    Box::new(move || {
                        started.send(thread::current().id()).unwrap();
                        let _ = wait.recv();
                    }),
                )
                .unwrap();
        };
        let mut live = HashSet::new();
        let mut entered = || {
            let thread = entries.recv_timeout(Duration::from_secs(5)).unwrap();
            assert!(live.insert(thread), "this worker should still be occupied");
        };
        for _ in 0..WORKERS + 4 {
            submit(Kind::Stream, &mut release);
            entered();
            assert_eq!(workers.state.lock().unwrap().idle, 1);
        }
        let mut regular = Vec::new();
        for _ in 0..WORKERS {
            submit(Kind::Regular, &mut regular);
            entered();
        }
        let mut queued = Vec::new();
        submit(Kind::Regular, &mut queued);
        let state = workers.state.lock().unwrap();
        assert_eq!(state.regular.len(), 1);
        assert!(state.ready.is_empty());
        drop(state);
        // Even with all regular slots consumed, another stream gets a worker, not a queue slot.
        submit(Kind::Stream, &mut release);
        entered();
        let active_regular = regular.pop().unwrap();
        drop(active_regular);
        assert!(live.contains(&entries.recv_timeout(Duration::from_secs(5)).unwrap()));
        workers.close();
    }

    #[test]
    fn regular_work_queued_after_spawn_refusal_uses_the_next_available_worker() {
        let workers = Workers::start().unwrap();
        let refuse = || Err(io::Error::new(io::ErrorKind::WouldBlock, "no threads left"));
        let (finish, wait) = mpsc::channel::<()>();
        let (started, entries) = mpsc::channel();
        assert!(
            workers
                .submit_with(Kind::Stream, Box::new(|| unreachable!()), refuse)
                .is_err()
        );
        let (unblock_stream, stream) = mpsc::channel::<()>();
        workers
            .submit(
                Kind::Stream,
                Box::new(move || {
                    let _ = stream.recv();
                }),
            )
            .unwrap();
        let first = started.clone();
        workers
            .submit_with(
                Kind::Regular,
                Box::new(move || {
                    first.send(1).unwrap();
                    let _ = wait.recv();
                }),
                refuse,
            )
            .unwrap();
        assert_eq!(entries.recv_timeout(Duration::from_secs(5)).unwrap(), 1);
        for request in 2..=3 {
            let started = started.clone();
            workers
                .submit_with(
                    Kind::Regular,
                    Box::new(move || started.send(request).unwrap()),
                    refuse,
                )
                .unwrap();
        }
        drop(unblock_stream);
        for request in 2..=3 {
            assert_eq!(
                entries.recv_timeout(Duration::from_secs(5)).unwrap(),
                request
            );
        }
        workers.close();
        drop(finish);
    }

    #[test]
    fn a_running_regular_job_does_not_count_as_the_streams_idle_reserve() {
        let workers = Workers::start().unwrap();
        let (finish, wait) = mpsc::channel::<()>();
        workers
            .submit(
                Kind::Regular,
                Box::new(move || {
                    let _ = wait.recv();
                }),
            )
            .unwrap();

        let refuse = || Err(io::Error::new(io::ErrorKind::WouldBlock, "no threads left"));
        let mut can_spawn = true;
        let spawn_one = || {
            if std::mem::take(&mut can_spawn) {
                workers.spawn()
            } else {
                refuse()
            }
        };
        // A cold pool with one busy regular worker needs two new workers to admit a stream.
        // If the second spawn fails, the first is still available for regular work.
        assert!(
            workers
                .submit_with(Kind::Stream, Box::new(|| unreachable!()), spawn_one)
                .is_err()
        );
        assert!(
            workers
                .submit_with(Kind::Stream, Box::new(|| unreachable!()), refuse)
                .is_err()
        );
        let (done, result) = mpsc::channel();
        workers
            .submit_with(
                Kind::Regular,
                Box::new(move || done.send(()).unwrap()),
                refuse,
            )
            .unwrap();
        assert_eq!(result.recv_timeout(Duration::from_secs(5)), Ok(()));
        workers.close();
        drop(finish);
    }

    #[test]
    fn a_partial_stream_expansion_services_already_queued_regular_work() {
        let workers = Workers::start().unwrap();
        let (finish, wait) = mpsc::channel::<()>();
        workers
            .submit(
                Kind::Regular,
                Box::new(move || {
                    let _ = wait.recv();
                }),
            )
            .unwrap();
        let (done, result) = mpsc::channel();
        let refuse = || Err(io::Error::new(io::ErrorKind::WouldBlock, "no threads left"));
        workers
            .submit_with(
                Kind::Regular,
                Box::new(move || done.send(()).unwrap()),
                refuse,
            )
            .unwrap();
        let mut can_spawn = true;
        let spawn_one = || {
            if std::mem::take(&mut can_spawn) {
                workers.spawn()
            } else {
                refuse()
            }
        };
        assert!(
            workers
                .submit_with(Kind::Stream, Box::new(|| unreachable!()), spawn_one)
                .is_err()
        );
        assert_eq!(result.recv_timeout(Duration::from_secs(5)), Ok(()));
        workers.close();
        drop(finish);
    }
}
