//! HTTP/1.1 messages as a client reads them: response heads, and bodies by length, chunked or until close. The agent's
//! gateway requests and forward proxy and `pi-env http` read responses through them.

use std::io::{self, BufRead, Read};

/// Largest response head accepted.
const MAX_HEAD: usize = 64 * 1024;
const MAX_HEADERS: usize = 256;
/// Longest line in a chunked body: a chunk size with its extensions, or one trailer.
const MAX_LINE: usize = 8 * 1024;

/// A response's status line and headers, as sent (names keep their case).
#[derive(Debug)]
pub struct Head {
    pub status: u16,
    /// The minor version: 1 for HTTP/1.1, 0 for HTTP/1.0.
    pub version: u8,
    pub headers: Vec<(String, String)>,
}

impl Head {
    /// The first header named `name`, compared without case.
    pub fn header(&self, name: &str) -> Option<&str> {
        header(&self.headers, name)
    }
}

/// The first of `headers` named `name`, compared without case.
pub fn header<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case(name))
        .map(|(_, value)| value.as_str())
}

/// Position in `window` right after the earliest `\r\n\r\n` formed by appending `window` to `raw`.
fn find_head_end(raw: &[u8], window: &[u8]) -> Option<usize> {
    let sep = b"\r\n\r\n";
    for k in 1..=3.min(window.len()) {
        if raw.len() >= 4 - k
            && raw[raw.len() - (4 - k)..] == sep[..4 - k]
            && window[..k] == sep[4 - k..]
        {
            return Some(k);
        }
    }
    window
        .windows(4)
        .position(|chunk| chunk == sep)
        .map(|pos| pos + 4)
}

/// Read one response head; interim (1xx) responses other than 101 are skipped.
pub fn read_head(reader: &mut impl BufRead) -> io::Result<Head> {
    loop {
        let mut raw = Vec::new();
        loop {
            let remaining = MAX_HEAD - raw.len();
            if remaining == 0 {
                return Err(invalid("response head too large"));
            }
            let buf = match reader.fill_buf() {
                Ok(buf) => buf,
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(error) => return Err(error),
            };
            if buf.is_empty() {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "connection closed before a response",
                ));
            }
            let window = &buf[..buf.len().min(remaining)];
            if let Some(take) = find_head_end(&raw, window) {
                raw.extend_from_slice(&window[..take]);
                reader.consume(take);
                break;
            }
            let take = window.len();
            raw.extend_from_slice(window);
            reader.consume(take);
        }
        let mut headers = [httparse::EMPTY_HEADER; MAX_HEADERS];
        let mut response = httparse::Response::new(&mut headers);
        match response.parse(&raw) {
            Ok(httparse::Status::Complete(_)) => {}
            _ => return Err(invalid("invalid response head")),
        }
        let status = response.code.unwrap_or(502);
        let version = response.version.unwrap_or(1);
        if (100..200).contains(&status) && status != 101 {
            continue;
        }
        let headers = response
            .headers
            .iter()
            .map(|header| {
                (
                    header.name.to_string(),
                    String::from_utf8_lossy(header.value).into_owned(),
                )
            })
            .collect();
        return Ok(Head {
            status,
            version,
            headers,
        });
    }
}

/// How a response body ends.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Framing {
    Empty,
    Length(u64),
    Chunked,
    UntilClose,
}

/// The framing of the response to a `method` request with `head` (RFC 9112, 6.3).
pub fn framing(method: &str, head: &Head) -> Framing {
    if method == "HEAD"
        || (method == "CONNECT" && (200..=299).contains(&head.status))
        || head.status == 204
        || head.status == 304
        || head.status < 200
    {
        return Framing::Empty;
    }
    let mut has_transfer_encoding = false;
    let mut last_coding = None;
    for (name, value) in &head.headers {
        if name.eq_ignore_ascii_case("transfer-encoding") {
            has_transfer_encoding = true;
            for coding in value
                .split(',')
                .map(str::trim)
                .filter(|coding| !coding.is_empty())
            {
                last_coding = Some(coding);
            }
        }
    }
    if has_transfer_encoding {
        return if last_coding.is_some_and(|coding| coding.eq_ignore_ascii_case("chunked")) {
            Framing::Chunked
        } else {
            Framing::UntilClose
        };
    }
    match head
        .header("content-length")
        .and_then(|value| value.trim().parse().ok())
    {
        Some(length) => Framing::Length(length),
        None => Framing::UntilClose,
    }
}

/// A response body without its framing: the bytes the server meant, then end of file.
pub struct Body<R> {
    reader: R,
    framing: Framing,
    /// Bytes left in the body (`Length`) or in the current chunk (`Chunked`).
    remaining: u64,
    done: bool,
}

impl<R: BufRead> Body<R> {
    pub fn new(reader: R, framing: Framing) -> Body<R> {
        Body {
            reader,
            framing,
            remaining: match framing {
                Framing::Length(length) => length,
                _ => 0,
            },
            done: matches!(framing, Framing::Empty | Framing::Length(0)),
        }
    }

    /// Whether the body is known to be complete without reading further (by length: all of it was read).
    pub fn finished(&self) -> bool {
        self.done
    }

    /// The next line of the chunked framing, at most MAX_LINE long.
    fn line(&mut self) -> io::Result<String> {
        let mut line = Vec::new();
        (&mut self.reader)
            .take(MAX_LINE as u64 + 1)
            .read_until(b'\n', &mut line)?;
        if !line.ends_with(b"\n") {
            return Err(match line.len() > MAX_LINE {
                true => invalid("chunk framing line too long"),
                false => truncated(),
            });
        }
        Ok(String::from_utf8_lossy(&line).trim_end().to_string())
    }

    /// Consume the exact CRLF that terminates a chunk's data (RFC 9112, 7.1).
    fn read_crlf(&mut self) -> io::Result<()> {
        let mut byte = [0u8; 1];
        for expected in *b"\r\n" {
            self.reader.read_exact(&mut byte).map_err(|error| {
                if error.kind() == io::ErrorKind::UnexpectedEof {
                    truncated()
                } else {
                    error
                }
            })?;
            if byte[0] != expected {
                return Err(invalid("invalid chunk terminator"));
            }
        }
        Ok(())
    }
}

impl<R: BufRead> Read for Body<R> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        if self.done || buffer.is_empty() {
            return Ok(0);
        }
        if self.framing == Framing::Chunked && self.remaining == 0 {
            let line = self.line()?;
            let size = line.split(';').next().unwrap_or("").trim();
            self.remaining =
                u64::from_str_radix(size, 16).map_err(|_| invalid("invalid chunk size"))?;
            if self.remaining == 0 {
                // Trailers, up to the empty line, at most as long as a head.
                let mut trailers = 0;
                loop {
                    let line = self.line()?;
                    if line.is_empty() {
                        break;
                    }
                    trailers += line.len() + 2;
                    if trailers > MAX_HEAD {
                        return Err(invalid("trailers too large"));
                    }
                }
                self.done = true;
                return Ok(0);
            }
        }
        let limit = match self.framing {
            Framing::UntilClose => buffer.len(),
            _ => buffer.len().min(self.remaining as usize),
        };
        let read = self.reader.read(&mut buffer[..limit])?;
        if read == 0 {
            if self.framing == Framing::UntilClose {
                self.done = true;
                return Ok(0);
            }
            return Err(truncated());
        }
        if self.framing != Framing::UntilClose {
            self.remaining -= read as u64;
            if self.remaining == 0 {
                match self.framing {
                    Framing::Length(_) => self.done = true,
                    _ => self.read_crlf()?,
                }
            }
        }
        Ok(read)
    }
}

fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message.to_string())
}

fn truncated() -> io::Error {
    io::Error::new(io::ErrorKind::UnexpectedEof, "response body ended early")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::BufReader;

    fn body(raw: &[u8], method: &str) -> (Head, Vec<u8>) {
        let mut reader = BufReader::new(raw);
        let head = read_head(&mut reader).unwrap();
        let mut bytes = Vec::new();
        Body::new(reader, framing(method, &head))
            .read_to_end(&mut bytes)
            .unwrap();
        (head, bytes)
    }

    #[test]
    fn bounds_chunk_lines_and_trailers() {
        let long_line = format!(
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3;{}\r\nabc\r\n0\r\n\r\n",
            "x".repeat(100 * 1024)
        );
        let many_trailers = format!(
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n{}\r\n",
            "T: v\r\n".repeat(20 * 1024)
        );
        for raw in [long_line, many_trailers] {
            let mut reader = BufReader::new(raw.as_bytes());
            let head = read_head(&mut reader).unwrap();
            let mut bytes = Vec::new();
            let error = Body::new(reader, framing("GET", &head))
                .read_to_end(&mut bytes)
                .unwrap_err();
            assert_eq!(error.kind(), io::ErrorKind::InvalidData);
        }
    }

    #[test]
    fn reads_bodies_by_length_chunks_and_close() {
        let (head, bytes) = body(b"HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\nabcdef", "GET");
        assert_eq!((head.status, bytes.as_slice()), (200, &b"abc"[..]));
        let chunked =
            b"HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 201 Created\r\nTransfer-Encoding: chunked\r\nX-A: b\r\n\r\n3;x=y\r\nabc\r\n2\r\nde\r\n0\r\nT: v\r\n\r\n";
        let (head, bytes) = body(chunked, "POST");
        assert_eq!((head.status, bytes.as_slice()), (201, &b"abcde"[..]));
        assert_eq!(head.header("x-a"), Some("b"));
        let (_, bytes) = body(b"HTTP/1.0 200 OK\r\n\r\nuntil close", "GET");
        assert_eq!(bytes, b"until close");
        let (_, bytes) = body(b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\n", "HEAD");
        assert!(bytes.is_empty());
        let mut reader = BufReader::new(&b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nab"[..]);
        let head = read_head(&mut reader).unwrap();
        let mut bytes = Vec::new();
        assert!(
            Body::new(reader, framing("GET", &head))
                .read_to_end(&mut bytes)
                .is_err()
        );
    }

    #[test]
    fn frames_transfer_encoding_per_rfc9112_section_6_3() {
        let head = |headers: &[(&str, &str)]| Head {
            status: 200,
            version: 1,
            headers: headers
                .iter()
                .map(|(name, value)| (name.to_string(), value.to_string()))
                .collect(),
        };
        assert_eq!(
            framing(
                "GET",
                &head(&[("Transfer-Encoding", "chunked"), ("Content-Length", "5")])
            ),
            Framing::Chunked
        );
        assert_eq!(
            framing(
                "GET",
                &head(&[("Transfer-Encoding", "gzip"), ("Content-Length", "5")])
            ),
            Framing::UntilClose
        );
        assert_eq!(
            framing("GET", &head(&[("Transfer-Encoding", "gzip, chunked")])),
            Framing::Chunked
        );
        assert_eq!(
            framing("GET", &head(&[("Transfer-Encoding", "chunked, gzip")])),
            Framing::UntilClose
        );
        assert_eq!(
            framing(
                "GET",
                &head(&[
                    ("Transfer-Encoding", "gzip"),
                    ("transfer-encoding", "CHUNKED"),
                ])
            ),
            Framing::Chunked
        );
        assert_eq!(
            framing(
                "GET",
                &head(&[
                    ("Transfer-Encoding", "chunked"),
                    ("Transfer-Encoding", "gzip"),
                    ("Content-Length", "5"),
                ])
            ),
            Framing::UntilClose
        );
        assert_eq!(
            framing(
                "GET",
                &head(&[
                    ("Transfer-Encoding", "chunked"),
                    ("Transfer-Encoding", " , "),
                ])
            ),
            Framing::Chunked
        );
        assert_eq!(
            framing(
                "GET",
                &head(&[("Transfer-Encoding", " "), ("Content-Length", "5")])
            ),
            Framing::UntilClose
        );
        assert_eq!(
            framing(
                "GET",
                &head(&[("Transfer-Encoding", "xchunked"), ("Content-Length", "5")])
            ),
            Framing::UntilClose
        );
        assert_eq!(
            framing("GET", &head(&[("Content-Length", "5")])),
            Framing::Length(5)
        );
        assert_eq!(
            framing(
                "CONNECT",
                &head(&[("Transfer-Encoding", "chunked"), ("Content-Length", "5")])
            ),
            Framing::Empty
        );
    }

    #[test]
    fn requires_exact_crlf_chunk_terminator() {
        for malformed in [
            &b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabcjunk\r\n0\r\n\r\n"[..],
            &b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc \r\n0\r\n\r\n"[..],
            &b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\n0\r\n\r\n"[..],
            &b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\n"[..],
            &b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\rx0\r\n\r\n"[..],
        ] {
            let mut reader = BufReader::new(malformed);
            let head = read_head(&mut reader).unwrap();
            let mut bytes = Vec::new();
            let error = Body::new(reader, framing("GET", &head))
                .read_to_end(&mut bytes)
                .unwrap_err();
            assert_eq!(
                error.kind(),
                io::ErrorKind::InvalidData,
                "{}",
                String::from_utf8_lossy(malformed)
            );
        }
        for truncated_body in [
            &b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc"[..],
            &b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r"[..],
        ] {
            let mut reader = BufReader::new(truncated_body);
            let head = read_head(&mut reader).unwrap();
            let mut bytes = Vec::new();
            let error = Body::new(reader, framing("GET", &head))
                .read_to_end(&mut bytes)
                .unwrap_err();
            assert_eq!(
                error.kind(),
                io::ErrorKind::UnexpectedEof,
                "{}",
                String::from_utf8_lossy(truncated_body)
            );
        }
    }

    #[test]
    fn read_head_handles_split_terminators_exact_max_head_and_preserves_body() {
        struct ChunkedReader<'a> {
            chunks: Vec<&'a [u8]>,
            index: usize,
            offset: usize,
            inject_eintr: bool,
        }

        impl Read for ChunkedReader<'_> {
            fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
                let avail = self.fill_buf()?;
                let n = avail.len().min(buf.len());
                buf[..n].copy_from_slice(&avail[..n]);
                self.consume(n);
                Ok(n)
            }
        }

        impl BufRead for ChunkedReader<'_> {
            fn fill_buf(&mut self) -> io::Result<&[u8]> {
                if self.inject_eintr {
                    self.inject_eintr = false;
                    return Err(io::Error::new(io::ErrorKind::Interrupted, "eintr"));
                }
                while self.index < self.chunks.len() && self.offset >= self.chunks[self.index].len()
                {
                    self.index += 1;
                    self.offset = 0;
                }
                if self.index >= self.chunks.len() {
                    return Ok(&[]);
                }
                Ok(&self.chunks[self.index][self.offset..])
            }

            fn consume(&mut self, amt: usize) {
                self.offset += amt;
            }
        }

        // Split `\r\n\r\n` at every boundary across chunks, including interim 100 Continue + leftover body.
        let full =
            b"HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\nX-Test: ok\r\n\r\nleftover-body";
        for split in 1..full.len() {
            let mut reader = ChunkedReader {
                chunks: vec![&full[..split], &full[split..]],
                index: 0,
                offset: 0,
                inject_eintr: split % 5 == 0,
            };
            let head = read_head(&mut reader).unwrap();
            assert_eq!(head.status, 200, "split={split}");
            assert_eq!(head.header("x-test"), Some("ok"), "split={split}");
            let mut rest = Vec::new();
            reader.read_to_end(&mut rest).unwrap();
            assert_eq!(rest, b"leftover-body", "split={split}");
        }

        // 1-byte chunks across everything.
        let byte_chunks: Vec<&[u8]> = full.chunks(1).collect();
        let mut reader = ChunkedReader {
            chunks: byte_chunks,
            index: 0,
            offset: 0,
            inject_eintr: true,
        };
        let head = read_head(&mut reader).unwrap();
        assert_eq!(head.status, 200);
        let mut rest = Vec::new();
        reader.read_to_end(&mut rest).unwrap();
        assert_eq!(rest, b"leftover-body");

        // Exact MAX_HEAD (64 KiB) succeeds and preserves following body bytes.
        let prefix = b"HTTP/1.1 200 OK\r\nX-Pad: ";
        let suffix = b"\r\n\r\n";
        let pad_len = MAX_HEAD - prefix.len() - suffix.len();
        let mut exact = Vec::with_capacity(MAX_HEAD + 4);
        exact.extend_from_slice(prefix);
        exact.resize(prefix.len() + pad_len, b'a');
        exact.extend_from_slice(suffix);
        assert_eq!(exact.len(), MAX_HEAD);
        exact.extend_from_slice(b"tail");
        let mut reader = BufReader::with_capacity(4096, exact.as_slice());
        let head = read_head(&mut reader).unwrap();
        assert_eq!(head.status, 200);
        assert_eq!(head.header("x-pad").unwrap().len(), pad_len);
        let mut rest = Vec::new();
        reader.read_to_end(&mut rest).unwrap();
        assert_eq!(rest, b"tail");

        // MAX_HEAD + 1 bytes fails with InvalidData.
        let mut too_big = Vec::with_capacity(MAX_HEAD + 1);
        too_big.extend_from_slice(prefix);
        too_big.resize(prefix.len() + pad_len + 1, b'a');
        too_big.extend_from_slice(suffix);
        assert_eq!(too_big.len(), MAX_HEAD + 1);
        let mut reader = BufReader::with_capacity(4096, too_big.as_slice());
        let err = read_head(&mut reader).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);

        // EOF before terminator fails with UnexpectedEof.
        let mut reader = BufReader::new(&b"HTTP/1.1 200 OK\r\nX-Cut: yes\r\n\r"[..]);
        let err = read_head(&mut reader).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::UnexpectedEof);
    }
}
