#[expect(dead_code, reason = "fixture imports full daemon modules")]
#[path = "/pi-performance-source/packages/env/daemon/src/decode.rs"]
mod decode;
#[expect(dead_code, reason = "fixture imports full daemon modules")]
#[path = "/pi-performance-source/packages/env/daemon/src/frame.rs"]
mod frame;
#[path = "/pi-performance-source/packages/env/daemon/src/scan.rs"]
mod scan;

use std::alloc::{GlobalAlloc, Layout, System};
use std::error::Error;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Instant;

struct Counting;
static ALLOCS: AtomicUsize = AtomicUsize::new(0);
static ALLOC_BYTES: AtomicUsize = AtomicUsize::new(0);

/// # Safety
/// Every allocation, resize and release goes to `System` with its original arguments.
// SAFETY: the only extra operations are atomic increments, which cannot allocate or unwind.
unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        ALLOCS.fetch_add(1, Ordering::Relaxed);
        ALLOC_BYTES.fetch_add(layout.size(), Ordering::Relaxed);
        // SAFETY: the caller supplied a valid, nonzero allocation layout.
        unsafe { System.alloc(layout) }
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        // SAFETY: the caller returns a live System allocation with its original layout.
        unsafe { System.dealloc(ptr, layout) }
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        ALLOCS.fetch_add(1, Ordering::Relaxed);
        ALLOC_BYTES.fetch_add(size, Ordering::Relaxed);
        // SAFETY: the caller owns this System allocation and guarantees a valid nonzero
        // replacement size at the same alignment. We return the result unchanged.
        unsafe { System.realloc(ptr, layout, size) }
    }
}

#[global_allocator]
static ALLOCATOR: Counting = Counting;

fn argument(index: usize, name: &str, default: usize) -> Result<usize, String> {
    let Some(value) = std::env::args().nth(index) else {
        return Ok(default);
    };
    value
        .parse()
        .map_err(|error| format!("invalid {name} {value:?}: {error}"))
}

fn main() -> Result<(), Box<dyn Error>> {
    if std::env::args().nth(1).as_deref() == Some("frames") {
        let size = argument(2, "payload size", 524_288)?;
        let count = argument(3, "frame count", 1_000)?;
        let request = frame::Frame::with_payload(
            frame::REQUEST,
            1,
            serde_json::json!({ "op": "write" }),
            vec![97; size],
        );
        let mut wire = Vec::new();
        frame::write_frame(&mut wire, &request)
            .map_err(|error| format!("encode fixture frame: {error}"))?;
        ALLOCS.store(0, Ordering::Relaxed);
        ALLOC_BYTES.store(0, Ordering::Relaxed);
        let started = Instant::now();
        for _ in 0..count {
            let read = frame::read_frame(&mut wire.as_slice())
                .map_err(|error| format!("decode fixture frame: {error}"))?
                .ok_or("missing fixture frame")?;
            assert_eq!(read.payload.len(), size);
            std::hint::black_box(read);
        }
        println!(
            "{{\"frames\":{count},\"payloadBytes\":{size},\"ms\":{},\"allocations\":{},\"allocatedBytes\":{}}}",
            started.elapsed().as_secs_f64() * 1000.0,
            ALLOCS.load(Ordering::Relaxed),
            ALLOC_BYTES.load(Ordering::Relaxed)
        );
        return Ok(());
    }
    let count = argument(1, "line count", 1_000_000)?;
    let runs = argument(2, "run count", 5)?;
    let input = "é😀\n".repeat(count).into_bytes();
    for _ in 0..runs {
        ALLOCS.store(0, Ordering::Relaxed);
        ALLOC_BYTES.store(0, Ordering::Relaxed);
        let started = Instant::now();
        let mut scanner = scan::LineScanner::new(0, None);
        for chunk in input.chunks(64 * 1024) {
            scanner.push(chunk);
        }
        let value = scanner.finish();
        let elapsed = started.elapsed();
        let allocations = ALLOCS.load(Ordering::Relaxed);
        let allocated_bytes = ALLOC_BYTES.load(Ordering::Relaxed);
        assert_eq!(value["newlines"].as_u64(), Some(count as u64));
        assert_eq!(value["selectedBytes"].as_u64(), Some(input.len() as u64));
        assert_eq!(value["firstLineBytes"].as_u64(), Some(6));
        println!(
            "{{\"lines\":{count},\"bytes\":{},\"ms\":{},\"allocations\":{allocations},\"allocatedBytes\":{allocated_bytes}}}",
            input.len(),
            elapsed.as_secs_f64() * 1000.0
        );
        std::hint::black_box(value);
    }
    Ok(())
}
