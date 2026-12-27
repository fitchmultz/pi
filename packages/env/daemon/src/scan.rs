//! Port of Durable's `LineScanner` (`env/line-scan.ts`): locates lines `[start_line, end_line)` of a file fed in order
//! and measures their decoded UTF-8 size as `new TextDecoder().decode(file)` would produce it.

use crate::decode::{decode_len, range_decoder, starts_with_bom};
use encoding_rs::Decoder;
use serde_json::{Value, json};

const NEWLINE: u8 = 0x0a;
const BLOCK: usize = 64;

fn count_newlines(bytes: &[u8]) -> u64 {
    let mut count = 0u64;
    let (chunks, remainder) = bytes.as_chunks::<BLOCK>();
    for block in chunks {
        let mut sub = 0u64;
        for &b in block {
            sub += u64::from(b == NEWLINE);
        }
        count += sub;
    }
    for &b in remainder {
        count += u64::from(b == NEWLINE);
    }
    count
}

fn find_newline(bytes: &[u8]) -> Option<usize> {
    bytes.iter().position(|&b| b == NEWLINE)
}

fn rfind_newline(bytes: &[u8]) -> Option<usize> {
    bytes.iter().rposition(|&b| b == NEWLINE)
}

/// Returns `Ok(offset)` of the 1-based `nth` newline in `bytes`, or `Err(count)` if fewer exist.
fn find_nth_newline_or_count(bytes: &[u8], nth: u64) -> Result<usize, u64> {
    debug_assert!(nth >= 1);
    let mut seen = 0u64;
    let mut offset = 0usize;
    let (chunks, remainder) = bytes.as_chunks::<BLOCK>();
    for block in chunks {
        let block_count = count_newlines(block);
        if seen + block_count >= nth {
            for (i, &b) in block.iter().enumerate() {
                if b == NEWLINE {
                    seen += 1;
                    if seen == nth {
                        return Ok(offset + i);
                    }
                }
            }
        }
        seen += block_count;
        offset += BLOCK;
    }
    for (i, &b) in remainder.iter().enumerate() {
        if b == NEWLINE {
            seen += 1;
            if seen == nth {
                return Ok(offset + i);
            }
        }
    }
    Err(seen)
}

struct ChunkView<'a> {
    chunk: &'a [u8],
    base: u64,
    bom: bool,
}

impl ChunkView<'_> {
    fn feed(
        &self,
        decoder: &mut Decoder,
        mut from: usize,
        to: usize,
        total: &mut u64,
        scratch: &mut [u8; 4096],
    ) {
        // Decoding the whole file drops a leading byte-order mark.
        if self.bom && self.base + (from as u64) < 3 {
            from = to.min((3 - self.base) as usize);
        }
        if to <= from {
            return;
        }
        *total += decode_len(decoder, &self.chunk[from..to], false, scratch);
    }
}

pub struct LineScanner {
    start_line: u64,
    end_line: Option<u64>,
    position: u64,
    newlines: u64,
    line_start: u64,
    start: Option<u64>,
    end: Option<u64>,
    first_line_end: Option<u64>,
    last_line_start: Option<u64>,
    selected_bytes: u64,
    first_line_bytes: u64,
    selection: Option<Decoder>,
    first_line: Option<Decoder>,
    scratch: [u8; 4096],
    head: Option<Vec<u8>>,
    bom: bool,
}

impl LineScanner {
    /// `end_line`, when given, must be greater than `start_line`.
    pub fn new(start_line: u64, end_line: Option<u64>) -> LineScanner {
        let mut scanner = LineScanner {
            start_line,
            end_line,
            position: 0,
            newlines: 0,
            line_start: 0,
            start: None,
            end: None,
            first_line_end: None,
            last_line_start: None,
            selected_bytes: 0,
            first_line_bytes: 0,
            selection: None,
            first_line: None,
            scratch: [0; 4096],
            head: Some(Vec::with_capacity(3)),
            bom: false,
        };
        if start_line == 0 {
            scanner.begin(0);
        }
        scanner
    }

    fn is_last_line(&self, line: u64) -> bool {
        self.end_line.is_some_and(|end| line + 1 == end)
    }

    pub fn push(&mut self, mut chunk: &[u8]) {
        if let Some(head) = &mut self.head {
            let take = (3 - head.len()).min(chunk.len());
            head.extend_from_slice(&chunk[..take]);
            if head.len() < 3 {
                return;
            }
            chunk = &chunk[take..];
            self.release_head();
        }
        self.process(chunk);
    }

    fn release_head(&mut self) {
        let head = self.head.take().unwrap_or_default();
        self.bom = starts_with_bom(&head);
        self.process(&head);
    }

    fn process(&mut self, chunk: &[u8]) {
        let base = self.position;
        let len = chunk.len();
        let view = ChunkView {
            chunk,
            base,
            bom: self.bom,
        };
        let mut pos = 0usize;
        while pos < len {
            let rem = &chunk[pos..];
            if self.start.is_none() {
                let need = self.start_line - self.newlines;
                match find_nth_newline_or_count(rem, need) {
                    Ok(rel) => {
                        let nl = pos + rel;
                        self.newlines = self.start_line;
                        self.line_start = base + nl as u64 + 1;
                        self.begin(self.line_start);
                        pos = nl + 1;
                        continue;
                    }
                    Err(found) => {
                        self.newlines += found;
                        if found > 0
                            && let Some(last) = rfind_newline(rem)
                        {
                            self.line_start = base + (pos + last) as u64 + 1;
                        }
                        break;
                    }
                }
            }
            if self.end.is_some() && self.first_line_end.is_some() {
                self.newlines += count_newlines(rem);
                if let Some(last) = rfind_newline(rem) {
                    self.line_start = base + (pos + last) as u64 + 1;
                }
                break;
            }
            if let Some(first_line) = self.first_line.as_mut() {
                if let Some(rel) = find_newline(rem) {
                    let nl = pos + rel;
                    view.feed(
                        first_line,
                        pos,
                        nl,
                        &mut self.first_line_bytes,
                        &mut self.scratch,
                    );
                    let last = self.is_last_line(self.newlines);
                    if let Some(selection) = self.selection.as_mut() {
                        view.feed(
                            selection,
                            pos,
                            if last { nl } else { nl + 1 },
                            &mut self.selected_bytes,
                            &mut self.scratch,
                        );
                    }
                    let nl_pos = base + nl as u64;
                    self.end_first_line(nl_pos);
                    if last {
                        self.end_selection(nl_pos);
                    }
                    self.newlines += 1;
                    self.line_start = nl_pos + 1;
                    if !last && self.is_last_line(self.newlines) {
                        self.last_line_start = Some(self.line_start);
                    }
                    pos = nl + 1;
                    continue;
                }
                view.feed(
                    first_line,
                    pos,
                    len,
                    &mut self.first_line_bytes,
                    &mut self.scratch,
                );
                if let Some(selection) = self.selection.as_mut() {
                    view.feed(
                        selection,
                        pos,
                        len,
                        &mut self.selected_bytes,
                        &mut self.scratch,
                    );
                }
                break;
            }
            if let Some(end_line) = self.end_line {
                let need = end_line - self.newlines;
                if need > 1 {
                    match find_nth_newline_or_count(rem, need - 1) {
                        Ok(rel) => {
                            let nl = pos + rel;
                            if let Some(selection) = self.selection.as_mut() {
                                view.feed(
                                    selection,
                                    pos,
                                    nl + 1,
                                    &mut self.selected_bytes,
                                    &mut self.scratch,
                                );
                            }
                            self.newlines = end_line - 1;
                            self.line_start = base + nl as u64 + 1;
                            self.last_line_start = Some(self.line_start);
                            pos = nl + 1;
                            continue;
                        }
                        Err(found) => {
                            if let Some(selection) = self.selection.as_mut() {
                                view.feed(
                                    selection,
                                    pos,
                                    len,
                                    &mut self.selected_bytes,
                                    &mut self.scratch,
                                );
                            }
                            self.newlines += found;
                            if found > 0
                                && let Some(last) = rfind_newline(rem)
                            {
                                self.line_start = base + (pos + last) as u64 + 1;
                            }
                            break;
                        }
                    }
                }
                if let Some(rel) = find_newline(rem) {
                    let nl = pos + rel;
                    if let Some(selection) = self.selection.as_mut() {
                        view.feed(
                            selection,
                            pos,
                            nl,
                            &mut self.selected_bytes,
                            &mut self.scratch,
                        );
                    }
                    let nl_pos = base + nl as u64;
                    self.end_selection(nl_pos);
                    self.newlines += 1;
                    self.line_start = nl_pos + 1;
                    pos = nl + 1;
                    continue;
                }
                if let Some(selection) = self.selection.as_mut() {
                    view.feed(
                        selection,
                        pos,
                        len,
                        &mut self.selected_bytes,
                        &mut self.scratch,
                    );
                }
                break;
            }
            // Selection extends to EOF and first_line is already complete.
            if let Some(selection) = self.selection.as_mut() {
                view.feed(
                    selection,
                    pos,
                    len,
                    &mut self.selected_bytes,
                    &mut self.scratch,
                );
            }
            self.newlines += count_newlines(rem);
            if let Some(last) = rfind_newline(rem) {
                self.line_start = base + (pos + last) as u64 + 1;
            }
            break;
        }
        self.position += len as u64;
    }

    pub fn finish(mut self) -> Value {
        if self.head.is_some() {
            self.release_head();
        }
        let size = self.position;
        let Some(start) = self.start else {
            return json!({
                "newlines": self.newlines, "start": size, "end": size, "firstLineEnd": size,
                "lastLineStart": size, "selectedBytes": 0, "firstLineBytes": 0,
            });
        };
        if self.first_line_end.is_none() {
            self.end_first_line(size);
        }
        if self.end.is_none() {
            self.end_selection(size);
        }
        json!({
            "newlines": self.newlines,
            "start": start,
            "end": self.end.unwrap_or(size),
            "firstLineEnd": self.first_line_end.unwrap_or(size),
            // A selection that reaches past the last line ends with the last line.
            "lastLineStart": self.last_line_start.unwrap_or(self.line_start),
            "selectedBytes": self.selected_bytes,
            "firstLineBytes": self.first_line_bytes,
        })
    }

    fn begin(&mut self, start: u64) {
        self.start = Some(start);
        if self.is_last_line(self.start_line) {
            self.last_line_start = Some(start);
        }
        self.selection = Some(range_decoder());
        self.first_line = Some(range_decoder());
    }

    fn end_first_line(&mut self, position: u64) {
        self.first_line_end = Some(position);
        if let Some(mut decoder) = self.first_line.take() {
            self.first_line_bytes += decode_len(&mut decoder, &[], true, &mut self.scratch);
        }
    }

    fn end_selection(&mut self, position: u64) {
        self.end = Some(position);
        if let Some(mut decoder) = self.selection.take() {
            self.selected_bytes += decode_len(&mut decoder, &[], true, &mut self.scratch);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scan(file: &[u8], start: u64, end: Option<u64>, chunk: usize) -> Value {
        let mut scanner = LineScanner::new(start, end);
        for piece in file.chunks(chunk.max(1)) {
            scanner.push(piece);
        }
        scanner.finish()
    }

    #[test]
    fn locates_and_measures_lines_like_whole_file_decoding() {
        // BOM, "a", invalid sequence, empty line, a later U+FEFF, and no final newline.
        let file = [
            0xef, 0xbb, 0xbf, 0x61, 0x0a, 0xe2, 0x82, 0x0a, 0x0a, 0xef, 0xbb, 0xbf, 0x62, 0x0a,
            0xc3, 0xa9,
        ];
        for chunk in 1..6 {
            let all = scan(&file, 0, None, chunk);
            assert_eq!(all["newlines"], 4);
            // "a\n\u{fffd}\n\n\u{feff}b\né" is 1+1+3+1+1+3+1+1+2 = 14 bytes.
            assert_eq!(all["selectedBytes"], 14);
            assert_eq!(all["firstLineBytes"], 1);
            let middle = scan(&file, 1, Some(3), chunk);
            assert_eq!(
                (middle["start"].as_u64(), middle["end"].as_u64()),
                (Some(5), Some(8))
            );
            assert_eq!(middle["selectedBytes"], 4);
            assert_eq!(middle["lastLineStart"], 8);
            let past = scan(&file, 9, None, chunk);
            assert_eq!(past["start"], 16);
        }
    }

    #[test]
    fn measures_long_valid_and_invalid_lines_across_output_buffers() {
        let mut file = vec![0xef, 0xbb, 0xbf];
        file.extend_from_slice(&vec![b'a'; 4095]);
        file.extend_from_slice("é".repeat(2049).as_bytes());
        file.extend_from_slice(&[0xe2, 0x82, b'\n']);
        file.extend_from_slice(&vec![0xff; 4097]);
        file.extend_from_slice("😀".repeat(2049).as_bytes());
        file.extend_from_slice(&[0xe2, 0x82]);
        // Each incomplete sequence is one U+FFFD; each invalid FF is its own U+FFFD.
        let first = 4095 + 2049 * 2 + 3;
        let second = 4097 * 3 + 2049 * 4 + 3;
        for chunk in [1, 3, 4096, 65536] {
            let all = scan(&file, 0, None, chunk);
            assert_eq!(all["newlines"], 1);
            assert_eq!(all["selectedBytes"], first + 1 + second);
            assert_eq!(all["firstLineBytes"], first);
            let last = scan(&file, 1, Some(2), chunk);
            assert_eq!(last["selectedBytes"], second);
            assert_eq!(last["firstLineBytes"], second);
            assert_eq!(last["end"], file.len());
        }
    }

    #[test]
    fn updates_line_start_after_bounded_selection_for_trailing_lines() {
        let with_nl = b"l0\nl1\nl2\nl3\n";
        let without_nl = b"l0\nl1\nl2\nl3";
        for chunk in [1, 3, 64, 4096] {
            let mut s1 = LineScanner::new(0, Some(1));
            for piece in with_nl.chunks(chunk) {
                s1.push(piece);
            }
            assert_eq!(s1.line_start, with_nl.len() as u64);
            let out1 = s1.finish();
            assert_eq!(out1["newlines"], 4);
            assert_eq!(out1["start"], 0);
            assert_eq!(out1["end"], 2);
            assert_eq!(out1["lastLineStart"], 0);

            let mut s2 = LineScanner::new(0, Some(1));
            for piece in without_nl.chunks(chunk) {
                s2.push(piece);
            }
            assert_eq!(s2.line_start, 9);
            let out2 = s2.finish();
            assert_eq!(out2["newlines"], 3);
            assert_eq!(out2["start"], 0);
            assert_eq!(out2["end"], 2);
            assert_eq!(out2["lastLineStart"], 0);
        }
    }

    #[test]
    fn updates_line_start_when_selection_starts_or_ends_beyond_eof() {
        let file = b"a\nb\nc\n";
        for chunk in [1, 2, 4, 64] {
            // (a) Selection starting beyond EOF on a newline-terminated file.
            let mut beyond = LineScanner::new(10, Some(15));
            for piece in file.chunks(chunk) {
                beyond.push(piece);
            }
            assert_eq!(beyond.line_start, file.len() as u64);
            let out = beyond.finish();
            assert_eq!(out["newlines"], 3);
            assert_eq!(out["start"], file.len());
            assert_eq!(out["end"], file.len());
            assert_eq!(out["lastLineStart"], file.len());

            // (b) Bounded selection extending beyond EOF on a newline-terminated file.
            let mut spanning = LineScanner::new(0, Some(10));
            for piece in file.chunks(chunk) {
                spanning.push(piece);
            }
            assert_eq!(spanning.line_start, file.len() as u64);
            let out = spanning.finish();
            assert_eq!(out["newlines"], 3);
            assert_eq!(out["start"], 0);
            assert_eq!(out["end"], file.len());
            assert_eq!(out["lastLineStart"], file.len());
        }
    }
}
