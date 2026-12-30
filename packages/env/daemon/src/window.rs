//! Durable's output window (`ShellExecOptions.window`, `ShellOutputInfo.skipped`): undelivered command output is held
//! and coalesced; text followed by more than the window (by a byte or a line) can never be in the caller's tail and is
//! replaced by counts. Delivery follows the caller's commit pace, and waits while an earlier frame is still unsent.

use crate::errors::Failure;
use serde_json::{Value, json};
use std::time::{Duration, Instant};

/// Parse a finite, non-negative millisecond value into a `Duration` that fits in `Instant::now() + duration`.
pub fn non_negative_duration_ms(ms: f64, field: &str) -> Result<Duration, Failure> {
    let invalid = || {
        Failure::new(
            "EINVAL",
            format!("{field} must be a non-negative number in range"),
        )
    };
    if !ms.is_finite() || ms < 0.0 {
        return Err(invalid());
    }
    let duration = Duration::try_from_secs_f64(ms / 1000.0).map_err(|_| invalid())?;
    Instant::now().checked_add(duration).ok_or_else(invalid)?;
    Ok(duration)
}

/// Parse a JSON field holding a finite, non-negative millisecond duration.
pub fn non_negative_ms(value: &Value, field: &str) -> Result<Duration, Failure> {
    let ms = value.as_f64().ok_or_else(|| {
        Failure::new(
            "EINVAL",
            format!("{field} must be a non-negative number in range"),
        )
    })?;
    non_negative_duration_ms(ms, field)
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Window {
    pub max_bytes: usize,
    pub max_lines: usize,
    pub min_interval: Duration,
    pub bytes_per_second: f64,
}

impl Window {
    pub fn from_json(json: &Value) -> Result<Option<Window>, Failure> {
        let Some(object) = json.as_object() else {
            return if json.is_null() {
                Ok(None)
            } else {
                Err(Failure::new("EINVAL", "window must be an object"))
            };
        };
        let invalid =
            |field: &str| Failure::new("EINVAL", format!("window.{field} must be a valid number"));
        let max_bytes = match object.get("maxBytes") {
            Some(value) => Some(
                value
                    .as_u64()
                    .and_then(|n| usize::try_from(n).ok())
                    .ok_or_else(|| invalid("maxBytes"))?,
            ),
            None => None,
        };
        let max_lines = match object.get("maxLines") {
            Some(value) => Some(
                value
                    .as_u64()
                    .and_then(|n| usize::try_from(n).ok())
                    .ok_or_else(|| invalid("maxLines"))?,
            ),
            None => None,
        };
        let min_interval = match object.get("minIntervalMs") {
            Some(value) => Some(non_negative_ms(value, "window.minIntervalMs")?),
            None => None,
        };
        let bytes_per_second = match object.get("bytesPerSecond") {
            Some(value) => {
                let bps = value
                    .as_f64()
                    .filter(|bps| bps.is_finite())
                    .ok_or_else(|| invalid("bytesPerSecond"))?;
                Some(bps.max(1.0))
            }
            None => None,
        };
        let (Some(max_bytes), Some(max_lines), Some(min_interval), Some(bytes_per_second)) =
            (max_bytes, max_lines, min_interval, bytes_per_second)
        else {
            return Ok(None);
        };
        Ok(Some(Window {
            max_bytes,
            max_lines,
            min_interval,
            bytes_per_second,
        }))
    }
}

#[derive(Default)]
struct Skipped {
    bytes: u64,
    newlines: u64,
    ends_with_newline: bool,
    trailing_line_bytes: u64,
}

impl Skipped {
    fn record(&mut self, text: &str, newlines: usize) {
        if text.is_empty() {
            return;
        }
        self.bytes += text.len() as u64;
        self.newlines += newlines as u64;
        self.ends_with_newline = text.ends_with('\n');
        self.trailing_line_bytes = match text.rfind('\n') {
            Some(last_nl) => (text.len() - last_nl - 1) as u64,
            None => self.trailing_line_bytes + text.len() as u64,
        };
    }
}

/// One output event: its stream, text, and the output omitted right before it.
pub struct Event {
    pub stream: &'static str,
    pub text: String,
    pub skipped: Option<Value>,
}

pub struct Pending {
    window: Window,
    /// Undelivered text in arrival order, by stream.
    segments: Vec<(&'static str, String)>,
    bytes: usize,
    newlines: usize,
    skipped: Option<Skipped>,
    next_send: Instant,
}

fn newline_count(text: &str) -> usize {
    text.bytes().filter(|byte| *byte == b'\n').count()
}

impl Pending {
    pub fn new(window: Window) -> Pending {
        Pending {
            window,
            segments: Vec::new(),
            bytes: 0,
            newlines: 0,
            skipped: None,
            next_send: Instant::now(),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.segments.is_empty()
    }

    /// When the next delivery may happen.
    pub fn next_send(&self) -> Instant {
        self.next_send
    }

    pub fn push(&mut self, stream: &'static str, text: String) {
        if text.is_empty() {
            return;
        }
        self.bytes += text.len();
        self.newlines += newline_count(&text);
        match self.segments.last_mut() {
            Some((last, existing)) if *last == stream => existing.push_str(&text),
            _ => self.segments.push((stream, text)),
        }
        // Trimming costs a pass over the held text; do it once a few windows have accumulated.
        if self.bytes > self.window.max_bytes.saturating_add(1).saturating_mul(4)
            || self.newlines > self.window.max_lines.saturating_add(1).saturating_mul(4)
        {
            self.trim();
        }
    }

    /// Whether the text after a cut still proves the cut text is outside the window.
    fn proves(&self, bytes: usize, newlines: usize) -> bool {
        bytes > self.window.max_bytes || newlines > self.window.max_lines
    }

    /// Replace the longest prefix whose remainder still proves exclusion by counts.
    fn trim(&mut self) {
        // Whole segments first.
        while self.segments.len() > 1 {
            let (bytes, newlines) = {
                let first = &self.segments[0].1;
                (first.len(), newline_count(first))
            };
            if !self.proves(self.bytes - bytes, self.newlines - newlines) {
                break;
            }
            let (_, text) = self.segments.remove(0);
            self.bytes -= bytes;
            self.newlines -= newlines;
            self.skipped
                .get_or_insert_with(Skipped::default)
                .record(&text, newlines);
        }
        // Then a prefix of the first remaining segment, at a character boundary.
        let rest_bytes = self.bytes - self.segments[0].1.len();
        let rest_newlines = self.newlines - newline_count(&self.segments[0].1);
        let first = &self.segments[0].1;
        let mut cut = 0;
        // By bytes: keep more than `max_bytes` overall.
        let keep_bytes = self
            .window
            .max_bytes
            .saturating_add(1)
            .saturating_sub(rest_bytes);
        if first.len() > keep_bytes {
            let mut index = first.len() - keep_bytes;
            while index > 0 && !first.is_char_boundary(index) {
                index -= 1;
            }
            cut = cut.max(index);
        }
        // By lines: keep more than `max_lines` newlines overall, starting at a newline of this segment.
        let keep_newlines = self
            .window
            .max_lines
            .saturating_add(1)
            .saturating_sub(rest_newlines);
        if keep_newlines > 0 {
            if let Some((index, _)) = first
                .bytes()
                .enumerate()
                .rev()
                .filter(|(_, byte)| *byte == b'\n')
                .nth(keep_newlines - 1)
            {
                cut = cut.max(index);
            }
        } else {
            cut = first.len();
        }
        if cut > 0 {
            let first = &mut self.segments[0].1;
            let prefix = &first[..cut];
            let newlines = newline_count(prefix);
            self.bytes -= prefix.len();
            self.newlines -= newlines;
            self.skipped
                .get_or_insert_with(Skipped::default)
                .record(prefix, newlines);
            first.drain(..cut);
            if first.is_empty() {
                self.segments.remove(0);
            }
        }
    }

    /// Deliver everything held: one event carrying the skip and all text after it, or one event per segment.
    pub fn take(&mut self) -> Vec<Event> {
        let segments = std::mem::take(&mut self.segments);
        let delivered = self.bytes;
        self.bytes = 0;
        self.newlines = 0;
        // The caller writes at most the window per sample, and paces itself by what it wrote.
        let pace = Duration::try_from_secs_f64(
            delivered.min(self.window.max_bytes) as f64 / self.window.bytes_per_second,
        )
        .unwrap_or(Duration::ZERO);
        self.next_send = Instant::now()
            .checked_add(self.window.min_interval.max(pace))
            .unwrap_or_else(Instant::now);
        match self.skipped.take() {
            Some(skipped) => {
                let stream = segments
                    .last()
                    .map(|(stream, _)| *stream)
                    .unwrap_or("stdout");
                let text: String = segments.into_iter().map(|(_, text)| text).collect();
                vec![Event {
                    stream,
                    text,
                    skipped: Some(json!({
                        "bytes": skipped.bytes,
                        "newlines": skipped.newlines,
                        "endsWithNewline": skipped.ends_with_newline,
                        "trailingLineBytes": skipped.trailing_line_bytes,
                    })),
                }]
            }
            None => segments
                .into_iter()
                .map(|(stream, text)| Event {
                    stream,
                    text,
                    skipped: None,
                })
                .collect(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn window(max_bytes: usize, max_lines: usize) -> Window {
        Window {
            max_bytes,
            max_lines,
            min_interval: Duration::ZERO,
            bytes_per_second: 1e12,
        }
    }

    /// Bytes and newlines delivered or skipped, and the text after the last skip.
    fn total(events: &[Event]) -> (u64, u64, String) {
        let mut bytes = 0;
        let mut newlines = 0;
        let mut after = String::new();
        for event in events {
            if let Some(skipped) = &event.skipped {
                bytes += skipped["bytes"].as_u64().unwrap();
                newlines += skipped["newlines"].as_u64().unwrap();
                after.clear();
            }
            bytes += event.text.len() as u64;
            newlines += newline_count(&event.text) as u64;
            after.push_str(&event.text);
        }
        (bytes, newlines, after)
    }

    #[test]
    fn counts_everything_and_keeps_more_than_the_window_after_a_skip() {
        let mut pending = Pending::new(window(10, 2));
        let mut full = String::new();
        let mut events = Vec::new();
        for index in 0..500 {
            let text = format!("line {index} é😀\n");
            full.push_str(&text);
            pending.push(if index % 7 == 0 { "stderr" } else { "stdout" }, text);
            if index % 50 == 49 {
                events.extend(pending.take());
            }
        }
        events.extend(pending.take());
        let (bytes, newlines, after) = total(&events);
        assert_eq!(bytes, full.len() as u64);
        assert_eq!(newlines, newline_count(&full) as u64);
        assert!(full.ends_with(&after));
        assert!(after.len() > 10 || newline_count(&after) > 2);
        assert!(events.iter().any(|event| event.skipped.is_some()));
    }

    #[test]
    fn delivers_streams_apart_without_skips() {
        let mut pending = Pending::new(window(1000, 1000));
        pending.push("stdout", "a".into());
        pending.push("stderr", "b".into());
        pending.push("stdout", "c".into());
        let events = pending.take();
        let streams: Vec<_> = events.iter().map(|event| event.stream).collect();
        assert_eq!(streams, ["stdout", "stderr", "stdout"]);
    }

    #[test]
    fn rejects_invalid_min_interval_and_non_finite_durations() {
        assert_eq!(Window::from_json(&Value::Null).unwrap(), None);
        assert_eq!(Window::from_json(&json!("bad")).unwrap_err().code, "EINVAL");
        // 1e22 ms is past Unix's Instant range (i64 seconds), not Windows' (u64 seconds).
        let huge: &[f64] = if cfg!(unix) { &[1e30, 1e22] } else { &[1e30] };
        for bad in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY, -1.0]
            .into_iter()
            .chain(huge.iter().copied())
        {
            assert_eq!(
                non_negative_duration_ms(bad, "test").unwrap_err().code,
                "EINVAL",
                "{bad}"
            );
        }
        assert_eq!(
            non_negative_duration_ms(0.0, "test").unwrap(),
            Duration::ZERO
        );
        assert_eq!(
            non_negative_duration_ms(250.5, "test").unwrap(),
            Duration::from_secs_f64(0.2505)
        );
        let mut bad_values = vec![json!(-1), json!("fast")];
        for &value in huge {
            bad_values.push(json!(value));
        }
        for bad in bad_values {
            let partial = json!({ "minIntervalMs": bad });
            assert_eq!(
                Window::from_json(&partial).unwrap_err().code,
                "EINVAL",
                "partial {bad}"
            );
            let value = json!({
                "maxBytes": 1000,
                "maxLines": 20,
                "minIntervalMs": bad,
                "bytesPerSecond": 1000.0
            });
            assert_eq!(
                Window::from_json(&value).unwrap_err().code,
                "EINVAL",
                "{bad}"
            );
        }
        for bad in [
            json!({ "maxBytes": -1 }),
            json!({ "maxLines": -1 }),
            json!({ "maxBytes": "big" }),
            json!({ "maxLines": "many" }),
            json!({ "bytesPerSecond": "fast" }),
            json!({ "maxBytes": -1, "maxLines": 20, "minIntervalMs": 0, "bytesPerSecond": 1000 }),
        ] {
            assert_eq!(Window::from_json(&bad).unwrap_err().code, "EINVAL", "{bad}");
        }
        assert_eq!(
            Window::from_json(&json!({ "minIntervalMs": 0 })).unwrap(),
            None
        );
        let valid = Window::from_json(&json!({
            "maxBytes": 1000,
            "maxLines": 20,
            "minIntervalMs": 0,
            "bytesPerSecond": 1000.0
        }))
        .unwrap()
        .unwrap();
        assert_eq!(valid.min_interval, Duration::ZERO);
    }

    #[test]
    fn max_usize_window_preserves_normal_output() {
        let window = Window::from_json(&json!({
            "maxBytes": usize::MAX,
            "maxLines": usize::MAX,
            "minIntervalMs": 0,
            "bytesPerSecond": 1000.0
        }))
        .unwrap()
        .unwrap();
        let mut pending = Pending::new(window);
        pending.push("stdout", "hello\nworld\n".into());
        let events = pending.take();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].text, "hello\nworld\n");
        assert!(events[0].skipped.is_none());

        // Also force trim() while max_bytes is usize::MAX (via max_lines = 0).
        let mixed = Window::from_json(&json!({
            "maxBytes": usize::MAX,
            "maxLines": 0,
            "minIntervalMs": 0,
            "bytesPerSecond": 1000.0
        }))
        .unwrap()
        .unwrap();
        let mut pending = Pending::new(mixed);
        pending.push("stdout", "a\nb\nc\nd\ne\nf\n".into());
        let events = pending.take();
        assert_eq!(events.len(), 1);
        assert!(events[0].text.ends_with('\n'));
        assert!(events[0].skipped.is_some());
    }

    #[test]
    fn tracks_trailing_line_bytes_across_trims() {
        // Cut mid-line after prior newlines: trailingLineBytes counts bytes after the last omitted '\n'.
        let mut pending = Pending::new(window(10, 100));
        let prefix = "line0\nline1\n";
        let long_line = "a".repeat(80);
        let full = format!("{prefix}{long_line}");
        pending.push("stdout", full.clone());
        let events = pending.take();
        assert_eq!(events.len(), 1);
        let skipped = events[0].skipped.as_ref().expect("expected skip");
        let omitted_len = skipped["bytes"].as_u64().unwrap() as usize;
        assert_eq!(omitted_len + events[0].text.len(), full.len());
        let omitted = &full[..omitted_len];
        let expected_trailing = omitted
            .rfind('\n')
            .map_or(omitted.len(), |index| omitted.len() - index - 1)
            as u64;
        assert_eq!(skipped["endsWithNewline"], json!(false));
        assert_eq!(skipped["newlines"], json!(2));
        assert_eq!(skipped["trailingLineBytes"], json!(expected_trailing));
        assert!(expected_trailing > 0);
        // Full line length = trailingLineBytes + kept portion of that line.
        assert_eq!(
            expected_trailing + events[0].text.len() as u64,
            long_line.len() as u64
        );

        // Multiple trims before take(): accumulates across newline-free trims and resets on '\n'.
        let mut multi = Pending::new(window(8, 100));
        let mut combined = String::new();
        for chunk in [
            "hdr\n",
            &"x".repeat(40),
            &"y".repeat(40),
            "z\n",
            &"w".repeat(50),
        ] {
            combined.push_str(chunk);
            multi.push("stdout", chunk.into());
        }
        let multi_events = multi.take();
        assert_eq!(multi_events.len(), 1);
        let multi_skip = multi_events[0].skipped.as_ref().expect("expected skip");
        let multi_omitted_len = multi_skip["bytes"].as_u64().unwrap() as usize;
        let multi_omitted = &combined[..multi_omitted_len];
        let expected_multi_trailing = multi_omitted
            .rfind('\n')
            .map_or(multi_omitted.len(), |index| multi_omitted.len() - index - 1)
            as u64;
        assert_eq!(
            multi_skip["trailingLineBytes"],
            json!(expected_multi_trailing)
        );
        assert_eq!(
            expected_multi_trailing + multi_events[0].text.len() as u64,
            50
        );
    }

    #[test]
    fn multi_segment_trim_preserves_skipped_counts_and_reverse_newline_cut() {
        // Alternating stdout/stderr segments removed whole + partial prefix in one trim().
        let mut pending = Pending::new(window(12, 100));
        let chunks = [
            ("stdout", "first\nseg"),
            ("stderr", "ment-no-nl"),
            ("stdout", "-still-same-line"),
            ("stderr", "-end-of-long-segment-é😀-tail"),
        ];
        let mut full = String::new();
        for (stream, text) in chunks {
            full.push_str(text);
            pending.push(stream, text.into());
        }
        let events = pending.take();
        assert_eq!(events.len(), 1);
        let skipped = events[0].skipped.as_ref().expect("expected skip");
        let omitted_len = skipped["bytes"].as_u64().unwrap() as usize;
        let omitted = &full[..omitted_len];
        assert_eq!(omitted_len + events[0].text.len(), full.len());
        assert_eq!(&full[omitted_len..], events[0].text);
        assert_eq!(skipped["newlines"], json!(newline_count(omitted) as u64));
        assert_eq!(skipped["endsWithNewline"], json!(omitted.ends_with('\n')));
        let expected_trailing = omitted
            .rfind('\n')
            .map_or(omitted.len(), |idx| omitted.len() - idx - 1)
            as u64;
        assert_eq!(skipped["trailingLineBytes"], json!(expected_trailing));

        // Line-based trim uses reverse newline scan to keep exactly max_lines + 1 newlines.
        let mut by_lines = Pending::new(window(10_000, 2));
        let text = "l0\nl1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nl9\nl10\nl11\nl12\n";
        by_lines.push("stdout", text.into());
        let events = by_lines.take();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].text, "\nl11\nl12\n");
        let skipped = events[0].skipped.as_ref().expect("expected skip");
        let omitted = &text[..text.len() - events[0].text.len()];
        assert_eq!(skipped["bytes"], json!(omitted.len() as u64));
        assert_eq!(skipped["newlines"], json!(newline_count(omitted) as u64));
        assert_eq!(skipped["endsWithNewline"], json!(false));
        assert_eq!(skipped["trailingLineBytes"], json!(3));
    }
}
