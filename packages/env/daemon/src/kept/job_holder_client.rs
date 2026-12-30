//! The kept job's request, reply, and log streaming protocol.

use super::super::{PROTOCOL, Stream, jobs};
use super::{Holder, failed};
use crate::errors::Failure;
use crate::exec::Message;
use crate::frame::{self, ERROR, EVENT, Frame, REQUEST, RESULT};
use serde_json::{Value, json};
use std::io::{self, Read};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::Duration;

const CHUNK: u64 = 256 * 1024;

pub(super) fn connection(holder: &Arc<Holder>, mut stream: Stream) {
    let Ok(Some(request)) = frame::read_frame(&mut stream) else {
        return;
    };
    let attachment = request.json["op"] == "attach";
    if attachment {
        holder.state.lock().unwrap().sending += 1;
    }
    let mut watcher = None;
    let result = respond(holder, &request, &mut stream, &mut watcher);
    let remove = request.json["op"] == "remove" && result.is_ok();
    let reply = result.unwrap_or_else(|e| Frame::new(ERROR, request.id, e.to_json()));
    let _ = frame::write_frame(&mut stream, &reply);
    stream.finish_writing();
    if let Some(watcher) = watcher {
        // A full shutdown can wake the reverse read without waiting for its timeout, but only after the reply.
        stream.shutdown();
        drop(watcher);
    }
    // Removal must not cut an attachment off between its last output and the terminal result.
    if attachment {
        holder.state.lock().unwrap().sending -= 1;
        holder.changed.notify_all();
    }
    if remove {
        std::process::exit(0);
    }
}

fn offset(json: &Value, key: &str, default: u64) -> Result<u64, Failure> {
    if json[key].is_null() {
        Ok(default)
    } else {
        crate::number(json, key)
    }
}

fn respond(
    holder: &Arc<Holder>,
    request: &Frame,
    stream: &mut Stream,
    watcher: &mut Option<DisconnectWatcher>,
) -> Result<Frame, Failure> {
    let json = &request.json;
    if request.kind != REQUEST || json["protocol"] != PROTOCOL {
        return Err(Failure::new("EPROTO", "unsupported job holder protocol"));
    }
    let mut state = holder.state.lock().unwrap();
    if json["scope"] != holder.scope
        || json["id"] != state.job["id"]
        || (state.closing && json["op"] != "remove")
    {
        return Err(jobs::unknown());
    }
    match json["op"].as_str() {
        Some("info") => (),
        Some("log") => {
            let from = offset(json, "offset", 0)?;
            let length = offset(json, "length", CHUNK)?;
            let end = state.end()?;
            drop(state);
            let data = holder.read(from, end, length)?;
            return Ok(Frame::with_payload(
                RESULT,
                request.id,
                json!({"offset":from,"end":end,"eof":from+data.len() as u64==end}),
                data,
            ));
        }
        Some("cancel") => {
            if !state.ended() {
                let _ = holder.events.send(Message::Cancel);
                state = holder.changed.wait_while(state, |s| !s.ended()).unwrap();
            }
        }
        Some("remove") => {
            if !state.ended() {
                return Err(Failure::new("EBUSY", "cancel the running job first"));
            }
            drop(state);
            holder.remove()?;
            return Ok(Frame::new(RESULT, request.id, json!({})));
        }
        Some("attach") => {
            let from = offset(json, "from", 0)?;
            let end = state.end()?;
            if from > end {
                return Err(Failure::new("ERANGE", "offset past the job log"));
            }
            let attached = json!({"kind":"attached","job":state.job,"from":from,"end":end});
            drop(state);
            let watcher = watcher.insert(DisconnectWatcher::start(holder, stream).map_err(failed)?);
            let result = follow(
                holder,
                stream,
                attached,
                from,
                json["output"] != false,
                watcher,
            );
            return result.map(|job| Frame::new(RESULT, request.id, json!({"job":job})));
        }
        _ => return Err(Failure::new("EINVAL", "unknown job holder operation")),
    }
    Ok(Frame::new(RESULT, request.id, json!({"job":state.job})))
}

/// Wake an idle follower on disconnect, even for an output-free attachment.
struct DisconnectWatcher {
    detached: Arc<AtomicBool>,
    reader: Option<thread::JoinHandle<()>>,
}

impl DisconnectWatcher {
    fn start(holder: &Arc<Holder>, stream: &Stream) -> io::Result<Self> {
        let mut read = stream.try_clone()?;
        // On macOS, shutdown can miss a read blocked in another thread. A bounded read makes the join independent
        // of both shutdown's wakeup and the client closing its writing end.
        read.set_read_timeout(Some(Duration::from_millis(100)))?;
        let detached = Arc::new(AtomicBool::new(false));
        let stop = detached.clone();
        let holder = holder.clone();
        let reader = thread::Builder::new().spawn(move || {
            // There are no client messages after an attach request. EOF or any further input ends the attachment.
            while !stop.load(Ordering::SeqCst) {
                if matches!(read.read(&mut [0]), Err(error) if matches!(
                    error.kind(),
                    io::ErrorKind::Interrupted | io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock
                )) {
                    continue;
                }
                let _state = holder
                    .state
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                stop.store(true, Ordering::SeqCst);
                holder.changed.notify_all();
                break;
            }
        })?;
        Ok(Self {
            detached,
            reader: Some(reader),
        })
    }

    fn detached(&self) -> bool {
        self.detached.load(Ordering::SeqCst)
    }
}

impl Drop for DisconnectWatcher {
    fn drop(&mut self) {
        self.detached.store(true, Ordering::SeqCst);
        if let Some(reader) = self.reader.take() {
            // The watcher has no result to report once the reply has been sent.
            let _ = reader.join();
        }
    }
}

fn follow(
    holder: &Holder,
    stream: &mut Stream,
    attached: Value,
    mut from: u64,
    output: bool,
    watcher: &DisconnectWatcher,
) -> Result<Value, Failure> {
    frame::write_frame(stream, &Frame::new(EVENT, 1, attached)).map_err(failed)?;
    loop {
        let state = holder.state.lock().unwrap();
        let state = holder
            .changed
            .wait_while(state, |s| {
                !watcher.detached() && !s.ended() && (!output || s.end().ok() == Some(from))
            })
            .unwrap();
        if watcher.detached() {
            return Err(Failure::new("aborted", "detached"));
        }
        let end = state.end()?;
        // An attachment may already have seen bytes the final flush could not commit.
        if !output || from >= end {
            return Ok(state.job.clone());
        }
        drop(state);
        let bytes = holder.read(from, end, CHUNK)?;
        let count = bytes.len() as u64;
        frame::write_frame(
            stream,
            &Frame::with_payload(EVENT, 1, json!({"kind":"output","offset":from}), bytes),
        )
        .map_err(failed)?;
        from += count;
    }
}
