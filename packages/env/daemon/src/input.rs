//! Confirm one bounded input chunk at a time, after the sink writes it. The frame reader never waits for the sink.

use crate::errors::Failure;
use crate::frame::{ERROR, Frame, RESULT};
use crate::output::Output;
use serde_json::{Value, json};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::Sender;

/// The input chunk size already used by the SDK. Limit bytes as well as the number of pending frames.
const MAX_CHUNK: usize = 1024 * 1024;

type Respond = Box<dyn FnOnce(Result<Value, Failure>) + Send>;

#[derive(Default)]
pub struct Flow(Option<Arc<AtomicBool>>);

impl Flow {
    pub fn new(confirmed: bool) -> Self {
        Self(confirmed.then(|| Arc::new(AtomicBool::new(false))))
    }

    pub fn accept(
        &self,
        len: usize,
        respond: impl FnOnce(Result<Value, Failure>) + Send + 'static,
    ) -> Result<Option<Ack>, Failure> {
        let Some(busy) = &self.0 else {
            // Older clients pipeline writes and expect admission replies.
            return Ok(None);
        };
        if len > MAX_CHUNK {
            return Err(Failure::new("EINVAL", "input chunk exceeds 1 MiB"));
        }
        if busy.swap(true, Ordering::AcqRel) {
            return Err(Failure::new("EAGAIN", "wait for the previous input reply"));
        }
        Ok(Some(Ack {
            busy: busy.clone(),
            respond: Some(Box::new(respond)),
        }))
    }
}

/// Owns the reply, including when teardown drops the queued input before its writer reaches it.
pub struct Ack {
    busy: Arc<AtomicBool>,
    respond: Option<Respond>,
}

impl Ack {
    pub fn finish(mut self, result: Result<Value, Failure>) {
        self.reply(result);
    }

    fn reply(&mut self, result: Result<Value, Failure>) {
        if let Some(respond) = self.respond.take() {
            self.busy.store(false, Ordering::Release);
            respond(result);
        }
    }
}

impl Drop for Ack {
    fn drop(&mut self) {
        self.reply(Err(closed()));
    }
}

pub fn closed() -> Failure {
    Failure::new("EBADF", "the input stream is closed")
}

pub fn reply(id: u32, result: Result<Value, Failure>) -> Frame {
    match result {
        Ok(json) => Frame::new(RESULT, id, json),
        Err(failure) => Frame::new(ERROR, id, failure.to_json()),
    }
}

pub fn confirmed(
    flow: &Flow,
    len: usize,
    id: u32,
    output: &Arc<Output>,
) -> Result<Option<Ack>, Failure> {
    let output = output.clone();
    flow.accept(len, move |result| output.control(reply(id, result)))
}

/// Try sending to the target's writer. A confirmed command owns its reply even if its writer has just stopped.
pub fn send<T>(sender: &Sender<T>, command: T, confirmed: bool) -> Result<Option<Value>, Failure> {
    let sent = sender.send(command);
    if confirmed {
        Ok(None)
    } else {
        sent.map(|()| Some(json!({}))).map_err(|_| closed())
    }
}

pub struct Write {
    pub bytes: Vec<u8>,
    pub ack: Option<Ack>,
}

impl Write {
    pub fn succeeded(self) {
        if let Some(ack) = self.ack {
            ack.finish(Ok(json!({})));
        }
    }
}
