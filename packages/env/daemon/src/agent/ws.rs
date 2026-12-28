//! WebSocket clients (tungstenite) that one thread reads while others write, without an async runtime.
//!
//! tungstenite's `WebSocket` is one state machine for both directions, so it sits behind a mutex. A reader must not
//! hold that mutex while it waits for data, or every writer would wait with it: the reader therefore waits on a clone
//! of the TCP socket with `peek`, which consumes nothing, and takes the mutex only to read what arrived, with the
//! socket switched to nonblocking mode for that moment. Writers write in blocking mode, so a slow uplink blocks them:
//! that is the backpressure toward the sources they relay.

use crate::net::Stream;
use rustls::{ClientConnection, StreamOwned};
use std::io::{self, Read, Write};
use std::net::{Shutdown, TcpStream};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tungstenite::client::ClientRequestBuilder;
use tungstenite::handshake::HandshakeError;
use tungstenite::protocol::WebSocketConfig;
use tungstenite::protocol::frame::CloseFrame;
use tungstenite::{Error, Message, WebSocket};

pub use tungstenite::Message as WsMessage;

/// Largest message either side carries; the relay's own limit is 32 MiB.
const MAX_MESSAGE: usize = 64 * 1024 * 1024;
/// How long a closed socket waits for the peer's close before it is cut.
const CLOSE_WAIT: Duration = Duration::from_secs(5);
/// Total bound on a blocking send/flush under the mutex so a stalled or trickle-reading peer cannot starve heartbeats.
const WRITE_TIMEOUT: Duration = Duration::from_secs(20);
/// Cap each write call while a deadline is active so TLS/plain writes re-check remaining time per record.
const WRITE_SLICE: usize = 16 * 1024;

/// Sets the per-call write timeout on the stream wrapped by `DeadlineStream`.
trait WriteTimeout {
    fn set_write_timeout(&self, timeout: Option<Duration>) -> io::Result<()>;
}

impl WriteTimeout for TcpStream {
    fn set_write_timeout(&self, timeout: Option<Duration>) -> io::Result<()> {
        TcpStream::set_write_timeout(self, timeout)
    }
}

#[derive(Clone, Copy)]
struct DeadlineState {
    deadline: Option<Instant>,
    write_timeout: Option<Duration>,
    timed_out: bool,
    #[cfg(test)]
    raw_write_timeout: bool,
}

/// Wraps the raw socket below TLS so every TCP write/flush inside plain or TLS writes shares one total deadline.
struct DeadlineStream<S> {
    inner: S,
    state: DeadlineState,
}

fn timed_out_error() -> io::Error {
    io::Error::new(io::ErrorKind::TimedOut, "WebSocket write timed out")
}

impl<S: WriteTimeout> DeadlineStream<S> {
    fn new(inner: S, state: DeadlineState) -> Self {
        Self { inner, state }
    }

    fn begin_write(&mut self) {
        self.state.deadline = self
            .state
            .write_timeout
            .and_then(|timeout| Instant::now().checked_add(timeout));
        #[cfg(test)]
        {
            self.state.raw_write_timeout = false;
        }
    }

    fn end_write(&mut self) -> io::Result<()> {
        self.state.deadline = None;
        self.inner.set_write_timeout(self.state.write_timeout)
    }

    fn apply_remaining(&mut self) -> io::Result<bool> {
        if self.state.timed_out {
            return Err(timed_out_error());
        }
        let Some(deadline) = self.state.deadline else {
            return Ok(false);
        };
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            self.state.timed_out = true;
            return Err(timed_out_error());
        }
        self.inner.set_write_timeout(Some(remaining))?;
        Ok(true)
    }

    fn map_write_error(&mut self, active: bool, error: io::Error) -> io::Error {
        if active
            && matches!(
                error.kind(),
                io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
            )
        {
            // Translate SO_SNDTIMEO's WouldBlock to TimedOut so rustls does not fall back to a blocking read_tls().
            self.state.timed_out = true;
            #[cfg(test)]
            {
                self.state.raw_write_timeout = true;
            }
            return timed_out_error();
        }
        error
    }
}

impl<S: Read> Read for DeadlineStream<S> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        if self.state.timed_out {
            return Err(timed_out_error());
        }
        self.inner.read(buffer)
    }
}

impl<S: Write + WriteTimeout> Write for DeadlineStream<S> {
    fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
        let active = self.apply_remaining()?;
        let slice = if active {
            &buffer[..buffer.len().min(WRITE_SLICE)]
        } else {
            buffer
        };
        // Never discard an already-committed write count: check the deadline only before the next call.
        self.inner
            .write(slice)
            .map_err(|error| self.map_write_error(active, error))
    }

    fn flush(&mut self) -> io::Result<()> {
        let active = self.apply_remaining()?;
        self.inner
            .flush()
            .map_err(|error| self.map_write_error(active, error))
    }
}

/// Plain TCP or TLS over a deadline-bounded `TcpStream`, so TLS multi-record writes check remaining time per syscall.
enum WsStream {
    Plain(DeadlineStream<TcpStream>),
    Tls(Box<StreamOwned<ClientConnection, DeadlineStream<TcpStream>>>),
}

impl WsStream {
    fn wrap(stream: Stream, state: DeadlineState) -> Self {
        match stream {
            Stream::Plain(tcp) => WsStream::Plain(DeadlineStream::new(tcp, state)),
            Stream::Tls(tls) => {
                let StreamOwned { conn, sock } = *tls;
                WsStream::Tls(Box::new(StreamOwned::new(
                    conn,
                    DeadlineStream::new(sock, state),
                )))
            }
        }
    }

    fn tcp(&self) -> &TcpStream {
        match self {
            WsStream::Plain(stream) => &stream.inner,
            WsStream::Tls(tls) => &tls.sock.inner,
        }
    }

    #[cfg(test)]
    fn state(&self) -> &DeadlineState {
        match self {
            WsStream::Plain(stream) => &stream.state,
            WsStream::Tls(tls) => &tls.sock.state,
        }
    }

    #[cfg(test)]
    fn state_mut(&mut self) -> &mut DeadlineState {
        match self {
            WsStream::Plain(stream) => &mut stream.state,
            WsStream::Tls(tls) => &mut tls.sock.state,
        }
    }

    fn begin_write(&mut self) {
        match self {
            WsStream::Plain(stream) => stream.begin_write(),
            WsStream::Tls(tls) => tls.sock.begin_write(),
        }
    }

    fn end_write(&mut self, result: Result<(), Error>) -> Result<(), Error> {
        let restored = match self {
            WsStream::Plain(stream) => stream.end_write(),
            WsStream::Tls(tls) => tls.sock.end_write(),
        };
        result.and(restored.map_err(Error::Io))
    }
}

impl Read for WsStream {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        match self {
            WsStream::Plain(stream) => stream.read(buffer),
            WsStream::Tls(tls) => tls.read(buffer),
        }
    }
}

impl Write for WsStream {
    fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
        match self {
            WsStream::Plain(stream) => stream.write(buffer),
            WsStream::Tls(tls) => tls.write(buffer),
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        match self {
            WsStream::Plain(stream) => stream.flush(),
            WsStream::Tls(tls) => tls.flush(),
        }
    }
}

/// One WebSocket connection.
pub struct Socket {
    ws: Mutex<WebSocket<WsStream>>,
    /// The same TCP socket, for waiting without the mutex and for cutting the connection.
    probe: TcpStream,
    #[cfg(test)]
    raw_write_timeouts: std::sync::atomic::AtomicUsize,
}

/// Why a WebSocket handshake failed.
#[derive(Debug)]
pub enum ConnectError {
    /// The server answered with an HTTP status instead of switching protocols.
    Refused {
        status: u16,
        body: String,
    },
    Failed(String),
}

impl std::fmt::Display for ConnectError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ConnectError::Refused { status, body } => write!(formatter, "{status}: {body}"),
            ConnectError::Failed(message) => formatter.write_str(message),
        }
    }
}

/// Complete a client handshake for `url` over `stream`, offering `protocols` (none: no `Sec-WebSocket-Protocol`)
/// with extra `headers`. The stream's timeouts bound the handshake; afterwards reads have none and writes share a
/// total `WRITE_TIMEOUT` deadline. Returns the socket and the protocol the server chose.
pub fn connect(
    stream: Stream,
    url: &str,
    protocols: &[&str],
    headers: &[(String, String)],
) -> Result<(Socket, Option<String>), ConnectError> {
    let probe = stream
        .tcp()
        .try_clone()
        .map_err(|error| ConnectError::Failed(error.to_string()))?;
    let uri = url
        .parse()
        .map_err(|_| ConnectError::Failed(format!("invalid WebSocket URL {url}")))?;
    let mut request = ClientRequestBuilder::new(uri);
    for (name, value) in headers {
        request = request.with_header(name.as_str(), value.as_str());
    }
    for protocol in protocols {
        request = request.with_sub_protocol(*protocol);
    }
    let write_timeout = super::scaled(WRITE_TIMEOUT);
    let state = DeadlineState {
        deadline: None,
        write_timeout: Some(write_timeout),
        timed_out: false,
        #[cfg(test)]
        raw_write_timeout: false,
    };
    let stream = WsStream::wrap(stream, state);
    let config = WebSocketConfig::default()
        .max_message_size(Some(MAX_MESSAGE))
        .max_frame_size(Some(MAX_MESSAGE));
    let (ws, response) =
        match tungstenite::client::client_with_config(request, stream, Some(config)) {
            Ok(done) => done,
            Err(HandshakeError::Failure(Error::Http(response))) => {
                let body = response
                    .body()
                    .as_deref()
                    .map(|body| String::from_utf8_lossy(&body[..body.len().min(200)]).into_owned())
                    .unwrap_or_default();
                return Err(ConnectError::Refused {
                    status: response.status().as_u16(),
                    body,
                });
            }
            Err(HandshakeError::Failure(error)) => {
                return Err(ConnectError::Failed(error.to_string()));
            }
            Err(HandshakeError::Interrupted(_)) => {
                return Err(ConnectError::Failed("WebSocket handshake timed out".into()));
            }
        };
    let tcp = ws.get_ref().tcp();
    let _ = tcp.set_read_timeout(None);
    tcp.set_write_timeout(Some(write_timeout))
        .map_err(|error| ConnectError::Failed(error.to_string()))?;
    let protocol = response
        .headers()
        .get("sec-websocket-protocol")
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    Ok((
        Socket {
            ws: Mutex::new(ws),
            probe,
            #[cfg(test)]
            raw_write_timeouts: std::sync::atomic::AtomicUsize::new(0),
        },
        protocol,
    ))
}

impl Socket {
    /// The next message: data, a ping or pong (answered already), or the peer's close. Only one thread may read.
    pub fn recv(&self) -> Result<Message, Error> {
        loop {
            {
                let mut ws = self.ws.lock().unwrap();
                ws.get_ref().tcp().set_nonblocking(true)?;
                let result = ws.read();
                let restored = ws.get_ref().tcp().set_nonblocking(false);
                match result {
                    Ok(message) => {
                        restored?;
                        if matches!(message, Message::Close(_)) {
                            // tungstenite queued the reply to the close; cut the socket if flushing it fails.
                            ws.get_mut().begin_write();
                            let flushed = ws.flush();
                            if ws.get_mut().end_write(flushed).is_err() {
                                self.terminate();
                            }
                        }
                        return Ok(message);
                    }
                    Err(Error::Io(error)) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        restored?;
                        // Replies to pings queue while the socket would block.
                        ws.get_mut().begin_write();
                        let flushed = ws.flush();
                        if let Err(flush_error) = ws.get_mut().end_write(flushed) {
                            self.terminate();
                            return Err(flush_error);
                        }
                    }
                    Err(error) => return Err(error),
                }
            }
            let mut byte = [0u8; 1];
            match self.probe.peek(&mut byte) {
                Ok(_) => {}
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {}
                Err(error) => return Err(Error::Io(error)),
            }
        }
    }

    /// Send one message, bounded by the total write timeout across partial writes.
    pub fn send(&self, message: Message) -> Result<(), Error> {
        let mut ws = self.ws.lock().unwrap();
        ws.get_mut().begin_write();
        let result = ws.send(message);
        #[cfg(test)]
        if ws.get_ref().state().raw_write_timeout {
            self.raw_write_timeouts
                .fetch_add(1, std::sync::atomic::Ordering::Release);
        }
        let result = ws.get_mut().end_write(result);
        if result.is_err() {
            // Terminate while holding `ws` so a waiting heartbeat/sender fails immediately instead of retrying.
            self.terminate();
        }
        result
    }

    /// Start the closing handshake with `code`; the connection is cut if writing the close fails or the peer does not
    /// answer within 5 seconds.
    pub fn close(self: &Arc<Self>, code: u16, reason: &str) {
        let failed = {
            let mut ws = self.ws.lock().unwrap();
            ws.get_mut().begin_write();
            let queued = ws.close(Some(CloseFrame {
                code: code.into(),
                reason: reason.into(),
            }));
            let flushed = if queued.is_ok() { ws.flush() } else { queued };
            if ws.get_mut().end_write(flushed).is_err() {
                self.terminate();
                true
            } else {
                false
            }
        };
        if failed {
            return;
        }
        let socket = Arc::downgrade(self);
        std::thread::spawn(move || {
            std::thread::sleep(super::scaled(CLOSE_WAIT));
            if let Some(socket) = socket.upgrade() {
                socket.terminate();
            }
        });
    }

    /// Cut the connection at once: a waiting reader and blocked writers fail.
    pub fn terminate(&self) {
        let _ = self.probe.shutdown(Shutdown::Both);
    }

    /// Bound the wait of the next reads (`None`: wait forever); a read that waits longer fails.
    pub fn set_read_timeout(&self, timeout: Option<Duration>) {
        let _ = self.probe.set_read_timeout(timeout);
    }

    /// Bound the total wait of blocking writes and flushes (`None`: wait forever).
    #[cfg(test)]
    pub fn set_write_timeout(&self, timeout: Option<Duration>) {
        self.ws.lock().unwrap().get_mut().state_mut().write_timeout = timeout;
        let _ = self.probe.set_write_timeout(timeout);
    }
}

/// A close code one side reported, as one the other side may send (1005 and 1006 are never sent).
pub fn sendable_code(code: u16) -> u16 {
    if code == 1005 {
        return 1000;
    }
    let valid = ((1000..=1014).contains(&code) && code != 1004 && code != 1006)
        || (3000..=4999).contains(&code);
    if valid { code } else { 1011 }
}

/// The close code and reason of a received close message (1005 when it had none).
pub fn close_of(frame: &Option<CloseFrame>) -> (u16, String) {
    match frame {
        Some(frame) => (frame.code.into(), frame.reason.to_string()),
        None => (1005, String::new()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::sync::mpsc;

    #[test]
    fn stalled_write_times_out_and_unblocks_waiting_ping() {
        struct Teardown {
            socket: Option<Arc<Socket>>,
            done_tx: Option<mpsc::Sender<()>>,
            writer: Option<std::thread::JoinHandle<bool>>,
            pinger: Option<std::thread::JoinHandle<()>>,
            server: Option<std::thread::JoinHandle<()>>,
        }
        impl Drop for Teardown {
            fn drop(&mut self) {
                if let Some(socket) = self.socket.take() {
                    socket.terminate();
                }
                drop(self.done_tx.take());
                for handle in [self.pinger.take(), self.server.take()]
                    .into_iter()
                    .flatten()
                {
                    let _ = handle.join();
                }
                if let Some(writer) = self.writer.take() {
                    let _ = writer.join();
                }
            }
        }

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let (done_tx, done_rx) = mpsc::channel();
        let mut teardown = Teardown {
            socket: None,
            done_tx: Some(done_tx),
            writer: None,
            pinger: None,
            server: Some(std::thread::spawn(move || {
                let (stream, _) = listener.accept().unwrap();
                let _ws = tungstenite::accept(stream).unwrap();
                // Stop reading so the client's send buffer fills and blocks.
                let _ = done_rx.recv();
            })),
        };
        let tcp = TcpStream::connect(address).unwrap();
        let url = format!("ws://{address}/");
        let (socket, _) = connect(Stream::Plain(tcp), &url, &[], &[]).unwrap();
        assert!(
            socket.probe.write_timeout().unwrap().is_some(),
            "connect must set a bounded write timeout"
        );
        socket.set_write_timeout(Some(Duration::from_millis(150)));
        let socket = Arc::new(socket);
        teardown.socket = Some(socket.clone());
        let (started_tx, started_rx) = mpsc::channel();
        let (ping_tx, ping_rx) = mpsc::channel();
        let writer_done = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let sender = socket.clone();
        let sender_done = writer_done.clone();
        teardown.writer = Some(std::thread::spawn(move || {
            let payload = vec![0x42u8; 16 * 1024 * 1024];
            let _ = started_tx.send(());
            let failed = sender.send(WsMessage::Binary(payload.into())).is_err();
            sender_done.store(true, std::sync::atomic::Ordering::Release);
            failed
        }));
        teardown.pinger = Some(std::thread::spawn(move || {
            started_rx.recv().unwrap();
            // Wait until the writer actually holds `ws` (or already finished and terminated the socket).
            while !writer_done.load(std::sync::atomic::Ordering::Acquire)
                && socket.ws.try_lock().is_ok()
            {
                std::thread::yield_now();
            }
            let result = socket.send(WsMessage::Ping(Vec::new().into()));
            let _ = ping_tx.send(result.is_err());
        }));
        assert!(
            ping_rx
                .recv_timeout(Duration::from_secs(3))
                .expect("ping stayed blocked behind stalled write"),
            "ping should fail once the stalled socket is terminated"
        );
        assert!(
            teardown.writer.take().unwrap().join().unwrap(),
            "stalled write should time out"
        );
        teardown.pinger.take().unwrap().join().unwrap();
        drop(teardown);
    }

    #[test]
    fn trickle_reading_peer_still_hits_total_write_deadline() {
        use std::sync::atomic::{AtomicBool, Ordering};

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        struct ServerGuard {
            stop: Arc<AtomicBool>,
            handle: Option<std::thread::JoinHandle<()>>,
        }
        impl Drop for ServerGuard {
            fn drop(&mut self) {
                self.stop.store(true, Ordering::Relaxed);
                if let Some(handle) = self.handle.take() {
                    let _ = handle.join();
                }
            }
        }
        let stop = Arc::new(AtomicBool::new(false));
        let server_stop = stop.clone();
        let server = ServerGuard {
            stop,
            handle: Some(std::thread::spawn(move || {
                let (stream, _) = listener.accept().unwrap();
                let mut raw = tungstenite::accept(stream).unwrap().into_inner();
                let _ = raw.set_read_timeout(Some(Duration::from_millis(50)));
                let mut buf = [0u8; 1024];
                // Drain 1 KiB every 30 ms so each individual write keeps making partial progress.
                while !server_stop.load(Ordering::Relaxed) {
                    match raw.read(&mut buf) {
                        Ok(0) => break,
                        Ok(_) => std::thread::sleep(Duration::from_millis(30)),
                        Err(error)
                            if matches!(
                                error.kind(),
                                io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                            ) => {}
                        Err(_) => break,
                    }
                }
            })),
        };
        let tcp = TcpStream::connect(address).unwrap();
        let url = format!("ws://{address}/");
        let (socket, _) = connect(Stream::Plain(tcp), &url, &[], &[]).unwrap();
        socket.set_write_timeout(Some(Duration::from_millis(150)));
        let socket = Arc::new(socket);
        let payload = vec![0x55u8; 4 * 1024 * 1024];
        let (started_tx, started_rx) = mpsc::channel();
        let (ping_tx, ping_rx) = mpsc::channel();
        let writer_done = Arc::new(AtomicBool::new(false));
        let pinger = {
            let socket = socket.clone();
            let writer_done = writer_done.clone();
            std::thread::spawn(move || {
                started_rx.recv().unwrap();
                // Wait until the writer actually holds `ws` (or already finished and terminated the socket).
                while !writer_done.load(Ordering::Acquire) && socket.ws.try_lock().is_ok() {
                    std::thread::yield_now();
                }
                let _ = ping_tx.send(socket.send(WsMessage::Ping(Vec::new().into())).is_err());
            })
        };
        let started = Instant::now();
        let _ = started_tx.send(());
        let result = socket.send(WsMessage::Binary(payload.into()));
        writer_done.store(true, Ordering::Release);
        let elapsed = started.elapsed();
        assert!(result.is_err(), "trickle write must hit total deadline");
        assert!(
            elapsed < Duration::from_secs(2),
            "trickle write exceeded total deadline: {elapsed:?}"
        );
        assert!(
            ping_rx
                .recv_timeout(Duration::from_secs(2))
                .expect("ping stayed blocked behind trickle write"),
            "ping should fail once trickle write terminates the socket"
        );
        pinger.join().unwrap();
        drop(server);
    }

    #[test]
    fn deadline_stream_aborts_partial_writes_and_shrinks_timeout() {
        use std::cell::RefCell;
        use std::rc::Rc;

        struct TrickleWriter {
            timeouts: Rc<RefCell<Vec<Option<Duration>>>>,
            written: usize,
        }

        impl WriteTimeout for TrickleWriter {
            fn set_write_timeout(&self, timeout: Option<Duration>) -> io::Result<()> {
                self.timeouts.borrow_mut().push(timeout);
                Ok(())
            }
        }

        impl Write for TrickleWriter {
            fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
                assert!(!buffer.is_empty());
                self.written += 1;
                Ok(1)
            }

            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }

        let timeouts = Rc::new(RefCell::new(Vec::new()));
        let state = DeadlineState {
            deadline: None,
            write_timeout: Some(Duration::from_secs(3600)),
            timed_out: false,
            raw_write_timeout: false,
        };
        let mut stream = DeadlineStream::new(
            TrickleWriter {
                timeouts: timeouts.clone(),
                written: 0,
            },
            state,
        );
        stream.begin_write();
        let data = [0u8; 32];
        let mut consumed = 0;
        let error = loop {
            match stream.write(&data[consumed..]) {
                Ok(written) => {
                    consumed += written;
                    // Backdate a huge initial deadline by 1200 s per step so scheduler jitter cannot flake it.
                    stream.state.deadline = stream
                        .state
                        .deadline
                        .map(|deadline| deadline - Duration::from_secs(1200));
                    assert!(consumed < data.len(), "partial writes should never finish");
                }
                Err(error) => break error,
            }
        };
        stream.end_write().unwrap();
        assert_eq!(error.kind(), io::ErrorKind::TimedOut);
        assert!(stream.inner.written > 0 && stream.inner.written <= 4);
        let recorded = timeouts.borrow();
        let active: Vec<Duration> = recorded
            .iter()
            .take(recorded.len().saturating_sub(1))
            .filter_map(|timeout| *timeout)
            .collect();
        assert!(
            active.len() >= 2,
            "expected shrinking timeouts: {recorded:?}"
        );
        assert!(
            active.windows(2).all(|pair| pair[1] < pair[0]),
            "{active:?}"
        );
        assert_eq!(
            recorded.last().copied(),
            Some(Some(Duration::from_secs(3600)))
        );
    }

    #[test]
    fn would_block_during_active_write_translates_to_timed_out_and_poisons_reads() {
        struct BlockWriter {
            read_called: bool,
        }

        impl WriteTimeout for BlockWriter {
            fn set_write_timeout(&self, _timeout: Option<Duration>) -> io::Result<()> {
                Ok(())
            }
        }

        impl Read for BlockWriter {
            fn read(&mut self, _buffer: &mut [u8]) -> io::Result<usize> {
                self.read_called = true;
                Ok(0)
            }
        }

        impl Write for BlockWriter {
            fn write(&mut self, _buffer: &[u8]) -> io::Result<usize> {
                Err(io::Error::from(io::ErrorKind::WouldBlock))
            }

            fn flush(&mut self) -> io::Result<()> {
                Err(io::Error::from(io::ErrorKind::WouldBlock))
            }
        }

        let state = DeadlineState {
            deadline: None,
            write_timeout: Some(Duration::from_millis(100)),
            timed_out: false,
            raw_write_timeout: false,
        };
        let mut stream = DeadlineStream::new(BlockWriter { read_called: false }, state);
        stream.begin_write();
        assert_eq!(
            stream.write(b"x").unwrap_err().kind(),
            io::ErrorKind::TimedOut
        );
        let mut buf = [0u8; 4];
        assert_eq!(
            stream.read(&mut buf).unwrap_err().kind(),
            io::ErrorKind::TimedOut
        );
        assert!(
            !stream.inner.read_called,
            "read must short-circuit after write timeout"
        );
        stream.end_write().unwrap();
    }

    #[test]
    fn stalled_tls_write_times_out_without_blocking_in_read_tls() {
        use rustls::pki_types::{CertificateDer, PrivateKeyDer};
        use rustls::{ClientConfig, RootCertStore, ServerConfig, ServerConnection};
        use std::sync::atomic::{AtomicBool, Ordering};

        const CA: &[u8] = include_bytes!("../http/testdata/ca.der");
        const LEAF: &[u8] = include_bytes!("../http/testdata/leaf.der");
        const LEAF_KEY: &[u8] = include_bytes!("../http/testdata/leaf.key.der");

        struct Teardown {
            socket: Option<Arc<Socket>>,
            done_tx: Option<mpsc::Sender<()>>,
            writer: Option<std::thread::JoinHandle<Result<(), Error>>>,
            pinger: Option<std::thread::JoinHandle<()>>,
            server: Option<std::thread::JoinHandle<()>>,
        }
        impl Drop for Teardown {
            fn drop(&mut self) {
                if let Some(socket) = self.socket.take() {
                    socket.terminate();
                }
                drop(self.done_tx.take());
                for handle in [self.pinger.take(), self.server.take()]
                    .into_iter()
                    .flatten()
                {
                    let _ = handle.join();
                }
                if let Some(writer) = self.writer.take() {
                    let _ = writer.join();
                }
            }
        }

        let server_config = Arc::new(
            ServerConfig::builder_with_provider(crate::net::provider())
                .with_safe_default_protocol_versions()
                .unwrap()
                .with_no_client_auth()
                .with_single_cert(
                    vec![CertificateDer::from(LEAF.to_vec())],
                    PrivateKeyDer::try_from(LEAF_KEY.to_vec()).unwrap(),
                )
                .unwrap(),
        );
        let mut roots = RootCertStore::empty();
        roots.add(CertificateDer::from(CA.to_vec())).unwrap();
        let client_config = Arc::new(
            ClientConfig::builder_with_provider(crate::net::provider())
                .with_safe_default_protocol_versions()
                .unwrap()
                .with_root_certificates(roots)
                .with_no_client_auth(),
        );

        #[cfg(unix)]
        fn shrink_socket_buf(stream: &TcpStream, opt: libc::c_int, bytes: libc::c_int) {
            use std::os::fd::AsRawFd;
            // SAFETY: setsockopt passes a valid c_int pointer for our open TCP socket.
            unsafe {
                libc::setsockopt(
                    stream.as_raw_fd(),
                    libc::SOL_SOCKET,
                    opt,
                    (&raw const bytes).cast(),
                    std::mem::size_of::<libc::c_int>() as libc::socklen_t,
                );
            }
        }

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let (done_tx, done_rx) = mpsc::channel();
        let peer_accepted = Arc::new(AtomicBool::new(false));
        let peer_alive = Arc::new(AtomicBool::new(false));
        let server_accepted = peer_accepted.clone();
        let server_alive = peer_alive.clone();
        let mut teardown = Teardown {
            socket: None,
            done_tx: Some(done_tx),
            writer: None,
            pinger: None,
            server: Some(std::thread::spawn(move || {
                let Ok((tcp, _)) = listener.accept() else {
                    return;
                };
                let _ = tcp.set_nodelay(true);
                #[cfg(unix)]
                shrink_socket_buf(&tcp, libc::SO_RCVBUF, 32 * 1024);
                let mut tls = StreamOwned::new(ServerConnection::new(server_config).unwrap(), tcp);
                while tls.conn.is_handshaking() {
                    if tls.conn.complete_io(&mut tls.sock).is_err() {
                        return;
                    }
                }
                let Ok(_ws) = tungstenite::accept(tls) else {
                    return;
                };
                server_accepted.store(true, Ordering::Release);
                server_alive.store(true, Ordering::Release);
                // Stop reading so TLS writes hit SO_SNDTIMEO while rustls still wants_read().
                let _ = done_rx.recv();
                server_alive.store(false, Ordering::Release);
            })),
        };

        let tcp = TcpStream::connect(address).unwrap();
        let _ = tcp.set_nodelay(true);
        #[cfg(unix)]
        shrink_socket_buf(&tcp, libc::SO_SNDBUF, 32 * 1024);
        let tls = crate::net::handshake(tcp, "localhost", client_config).unwrap();
        let url = format!("wss://localhost:{}/", address.port());
        let (socket, _) = connect(tls, &url, &[], &[]).unwrap();
        // Wait until the server finishes accept() and stops reading, then fill the kernel send+recv
        // buffers in nonblocking mode until they stay full past Linux's delayed-ACK maximum: ACKs for
        // already-received data free send-buffer space after the first WouldBlock, so the timed TLS
        // write must start with that space filled too to hit SO_SNDTIMEO instead of the deadline check.
        let accept_deadline = Instant::now() + Duration::from_secs(3);
        while !peer_accepted.load(Ordering::Acquire) {
            assert!(
                Instant::now() < accept_deadline,
                "TLS peer never completed WebSocket accept"
            );
            std::thread::yield_now();
        }
        socket.probe.set_nonblocking(true).unwrap();
        let mut filled = false;
        let fill_deadline = Instant::now() + Duration::from_secs(5);
        let fill_settle = Duration::from_millis(500);
        let mut last_progress = Instant::now();
        while Instant::now() < fill_deadline {
            match socket
                .ws
                .lock()
                .unwrap()
                .send(WsMessage::Binary(vec![0x42u8; 16 * 1024].into()))
            {
                Ok(()) => last_progress = Instant::now(),
                Err(Error::Io(error)) if error.kind() == io::ErrorKind::WouldBlock => {
                    if last_progress.elapsed() >= fill_settle {
                        filled = true;
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(error) => panic!("unexpected error while filling TLS send buffer: {error:?}"),
            }
        }
        assert!(filled, "failed to fill TLS kernel send buffer");
        socket.probe.set_nonblocking(false).unwrap();
        socket.set_write_timeout(Some(Duration::from_millis(150)));
        let socket = Arc::new(socket);
        teardown.socket = Some(socket.clone());

        let (started_tx, started_rx) = mpsc::channel();
        let (ping_tx, ping_rx) = mpsc::channel();
        let writer_done = Arc::new(AtomicBool::new(false));
        let sender = socket.clone();
        let sender_done = writer_done.clone();
        teardown.writer = Some(std::thread::spawn(move || {
            let payload = vec![0x42u8; 1024 * 1024];
            let _ = started_tx.send(());
            let result = sender.send(WsMessage::Binary(payload.into()));
            sender_done.store(true, Ordering::Release);
            result
        }));
        teardown.pinger = Some(std::thread::spawn(move || {
            started_rx.recv().unwrap();
            while !writer_done.load(Ordering::Acquire) && socket.ws.try_lock().is_ok() {
                std::thread::yield_now();
            }
            let _ = ping_tx.send(socket.send(WsMessage::Ping(Vec::new().into())));
        }));

        let ping_result = ping_rx
            .recv_timeout(Duration::from_secs(3))
            .expect("TLS stalled write wedged rustls in blocking read_tls");
        let writer_err = teardown.writer.take().unwrap().join().unwrap().unwrap_err();
        assert!(
            matches!(writer_err, Error::Io(ref error) if error.kind() == io::ErrorKind::TimedOut),
            "expected TimedOut from stalled TLS write, got {writer_err:?}"
        );
        assert_eq!(
            teardown
                .socket
                .as_ref()
                .unwrap()
                .raw_write_timeouts
                .load(Ordering::Acquire),
            1,
            "expected an underlying SO_SNDTIMEO write error inside TLS, not only a pre-check expiry"
        );
        let ping_err = ping_result.unwrap_err();
        assert!(
            matches!(ping_err, Error::Io(ref error) if error.kind() == io::ErrorKind::TimedOut),
            "expected TimedOut for waiting ping after TLS write timeout, got {ping_err:?}"
        );
        assert!(
            peer_accepted.load(Ordering::Acquire),
            "TLS peer never completed WebSocket accept"
        );
        assert!(
            peer_alive.load(Ordering::Acquire),
            "TLS peer closed before timeout elapsed"
        );
        teardown.pinger.take().unwrap().join().unwrap();
        drop(teardown);
    }
}
