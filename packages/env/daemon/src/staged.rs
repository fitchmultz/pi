//! Staged writes (`write` with `stage`): keep chunks in bounded memory or a temporary file. Only a complete
//! transfer at `commit` touches the target, so a connection lost or a write aborted midway leaves it as it was.

use crate::errors::Failure;
use crate::fs::{self, Outcome};
use std::collections::BTreeMap;
use std::fs::{File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::ops::Range;
#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
#[cfg(windows)]
use std::os::windows::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
#[cfg(windows)]
use windows_sys::Win32::Storage::FileSystem::{
    FILE_FLAG_DELETE_ON_CLOSE, FILE_FLAG_OPEN_REPARSE_POINT,
};

const MAX_IN_MEMORY_WRITE_BYTES: u64 = 4 * 1024 * 1024;
const MAX_TOTAL_IN_MEMORY_BYTES: usize = 16 * 1024 * 1024;
const MAX_SYMLINK_HOPS: usize = 40;
static AVAILABLE: AtomicUsize = AtomicUsize::new(MAX_TOTAL_IN_MEMORY_BYTES);

/// One staged `writeFile`: its target, whether to create missing parents, and the content received so far.
pub struct StagedWrite {
    path: String,
    parents: bool,
    size: u64,
    content: Mutex<Content>,
}

struct Content {
    storage: Storage,
    /// The ranges filled so far, by start; they never overlap, so their total length tells whether all arrived.
    filled: BTreeMap<u64, u64>,
    received: u64,
}

enum Storage {
    Memory {
        bytes: Vec<u8>,
        _reservation: Reservation,
    },
    Spool(File),
}

struct Reservation {
    available: &'static AtomicUsize,
    size: usize,
}

impl Drop for Reservation {
    fn drop(&mut self) {
        self.available.fetch_add(self.size, Ordering::Relaxed);
    }
}

impl Storage {
    fn new(size: u64, available: &'static AtomicUsize) -> io::Result<Self> {
        if let Some(memory) = Self::in_memory(size, available) {
            return Ok(memory);
        }
        let id = u128::from_le_bytes(crate::sys::random_bytes());
        let path = Path::new(&crate::sys::tmpdir()).join(format!("pi-env-stage-{id:032x}"));
        spool(&path).map(Self::Spool)
    }

    fn in_memory(size: u64, available: &'static AtomicUsize) -> Option<Self> {
        // The wire size can far exceed physical memory even when the OS accepts a reservation.
        if size > MAX_IN_MEMORY_WRITE_BYTES {
            return None;
        }
        let size = size as usize;
        available
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |left| {
                left.checked_sub(size)
            })
            .ok()?;
        let reservation = Reservation { available, size };
        let mut bytes = Vec::new();
        bytes.try_reserve_exact(size).ok()?;
        bytes.resize(size, 0);
        Some(Self::Memory {
            bytes,
            _reservation: reservation,
        })
    }
}

// Let the OS reclaim the file on the last close, even on the daemon's process::exit paths.
fn spool(path: &Path) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(true).write(true).create_new(true);
    #[cfg(unix)]
    options.mode(0o600);
    #[cfg(windows)]
    options
        .share_mode(0)
        .custom_flags(FILE_FLAG_DELETE_ON_CLOSE | FILE_FLAG_OPEN_REPARSE_POINT);
    let file = options.open(path)?;
    #[cfg(unix)]
    if let Err(error) = std::fs::remove_file(path) {
        drop(file);
        let _ = std::fs::remove_file(path);
        return Err(error);
    }
    Ok(file)
}

impl StagedWrite {
    pub fn path(&self) -> &str {
        &self.path
    }

    /// A staged write of `size` bytes with `first` at its start; the target is not opened yet.
    pub fn new(path: &str, parents: bool, size: u64, first: &[u8]) -> Outcome<StagedWrite> {
        Self::with_budget(path, parents, size, first, &AVAILABLE)
    }

    fn with_budget(
        path: &str,
        parents: bool,
        size: u64,
        first: &[u8],
        available: &'static AtomicUsize,
    ) -> Outcome<StagedWrite> {
        let storage = Storage::new(size, available).map_err(|e| Failure::io(&e, "stage", path))?;
        let staged = StagedWrite {
            path: path.to_string(),
            parents,
            size,
            content: Mutex::new(Content {
                storage,
                filled: BTreeMap::new(),
                received: 0,
            }),
        };
        staged.put(0, first)?;
        Ok(staged)
    }

    /// Copies `chunk` to `offset`. Chunks carry their offset, so they need no ordering on the worker pool; a chunk
    /// outside the size or over one already placed fails with `EINVAL`.
    pub fn put(&self, offset: u64, chunk: &[u8]) -> Outcome<()> {
        let mut content = self.content.lock().unwrap();
        let range = offset
            .checked_add(chunk.len() as u64)
            .map(|end| offset..end)
            .filter(|range| range.end <= self.size && !content.overlaps(range))
            .ok_or_else(|| {
                Failure::new("EINVAL", "chunk outside the staged size or over another")
                    .path(&self.path)
            })?;
        if range.is_empty() {
            return Ok(());
        }
        match &mut content.storage {
            Storage::Memory { bytes, .. } => {
                bytes[range.start as usize..range.end as usize].copy_from_slice(chunk);
            }
            Storage::Spool(file) => {
                file.seek(SeekFrom::Start(offset))
                    .and_then(|_| file.write_all(chunk))
                    .map_err(|e| Failure::io(&e, "stage", &self.path))?;
            }
        }
        let mut start = range.start;
        if let Some((&left, &end)) = content.filled.range(..start).next_back()
            && end == start
        {
            content.filled.remove(&left);
            start = left;
        }
        let end = content.filled.remove(&range.end).unwrap_or(range.end);
        content.filled.insert(start, end);
        content.received += chunk.len() as u64;
        Ok(())
    }

    /// Publish a complete transfer, regardless of where the chunks were buffered.
    pub fn commit(&self, stop: &AtomicBool) -> Outcome<()> {
        let mut content = self.content.lock().unwrap();
        if content.received != self.size {
            return Err(Failure::new("EINVAL", "staged write is incomplete").path(&self.path));
        }
        match &mut content.storage {
            Storage::Memory { bytes, .. } => {
                publish(bytes.as_slice(), &self.path, self.parents, stop)
            }
            Storage::Spool(file) => {
                file.rewind()
                    .map_err(|e| Failure::io(&e, "seek", &self.path))?;
                publish(file, &self.path, self.parents, stop)
            }
        }
    }
}

// Copy across filesystems before the atomic replace. Never unlink a name we didn't create.
fn publish(mut source: impl Read, path: &str, parents: bool, stop: &AtomicBool) -> Outcome<()> {
    let target = Path::new(path);
    if let Some(parent) = target
        .parent()
        .filter(|p| parents && !p.as_os_str().is_empty())
    {
        fs::mkdir_recursive(parent)
            .map_err(|e| Failure::io(&e, "mkdir", &parent.to_string_lossy()))?;
    }
    replace(&mut source, target, stop).map_err(|e| Failure::io(&e, "write", path))
}

fn resolve_dangling(mut destination: PathBuf) -> io::Result<PathBuf> {
    let mut hops = 0;
    loop {
        match std::fs::symlink_metadata(&destination) {
            Ok(metadata) if metadata.is_symlink() => {
                if hops == MAX_SYMLINK_HOPS {
                    return Err(io::Error::other("too many symbolic links"));
                }
                let link = std::fs::read_link(&destination)?;
                destination.pop();
                destination.push(link);
                hops += 1;
            }
            Ok(_) => return Ok(destination),
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(destination),
            Err(error) => return Err(error),
        }
    }
}

fn replace(source: &mut impl Read, target: &Path, stop: &AtomicBool) -> io::Result<()> {
    let (destination, permissions) = match std::fs::metadata(target) {
        Ok(metadata) => {
            let destination = std::fs::canonicalize(target)?;
            let permissions = if metadata.is_dir() {
                None // rename will reject the directory.
            } else {
                // Preserve writeFile's permission check without truncating the original.
                #[cfg(unix)]
                let file = crate::sys::open_existing_for_write(&destination, stop)?;
                #[cfg(not(unix))]
                let file = OpenOptions::new().write(true).open(&destination)?;
                let actual = file.metadata()?;
                if fs::is_stream(&actual) {
                    // Never replace a device or pipe with a regular file.
                    return io::copy(source, &mut fs::StreamWriter(&file, stop)).map(drop);
                }
                Some(actual.permissions())
            };
            (destination, permissions)
        }
        // A dangling relative link still names the file to create. Bound this walk even if a
        // previously missing destination is replaced with a symlink while we resolve it.
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            (resolve_dangling(target.to_path_buf())?, None)
        }
        Err(error) => return Err(error),
    };
    let id = u128::from_le_bytes(crate::sys::random_bytes());
    let temporary = destination.with_file_name(format!(".pi-env-stage-{id:032x}"));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    if permissions.is_some() {
        options.mode(0o600);
    }
    let mut file = options.open(&temporary)?;
    let result = (|| {
        io::copy(source, &mut file)?;
        if let Some(permissions) = permissions {
            // The replacement inode belongs to the daemon, not necessarily the original owner.
            #[cfg(unix)]
            let permissions = std::fs::Permissions::from_mode(permissions.mode() & 0o777);
            file.set_permissions(permissions)?;
        }
        file.sync_all()
    })();
    drop(file);
    let result = result.and_then(|_| std::fs::rename(&temporary, destination));
    if result.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    result
}

impl Content {
    fn overlaps(&self, range: &Range<u64>) -> bool {
        let before = self.filled.range(..=range.start).next_back();
        let after = self.filled.range(range.start..).next();
        before.is_some_and(|(_, &end)| end > range.start)
            || after.is_some_and(|(&start, _)| start < range.end)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicU64;

    static NEVER_STOP: AtomicBool = AtomicBool::new(false);

    /// A folder of its own, removed when dropped, and the path of a file in it.
    struct Dir(std::path::PathBuf);

    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn target() -> (Dir, String) {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let dir = Dir(Path::new(&crate::sys::tmpdir()).join(format!(
            "pi-env-staged-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        )));
        std::fs::create_dir_all(&dir.0).unwrap();
        let path = dir.0.join("file.txt").to_string_lossy().into_owned();
        (dir, path)
    }

    #[test]
    fn writes_chunks_that_arrive_out_of_order_at_commit() {
        let (_dir, path) = target();
        std::fs::write(&path, "before").unwrap();
        let staged = StagedWrite::new(&path, true, 9, b"abc").unwrap();
        staged.put(6, b"ghi").unwrap();
        staged.put(3, b"def").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"before");
        staged.commit(&NEVER_STOP).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"abcdefghi");
    }

    #[test]
    fn reserves_memory_across_writes_and_returns_it_even_when_the_first_chunk_fails() {
        static BUDGET: AtomicUsize = AtomicUsize::new(9);
        let (_dir, path) = target();
        let stage =
            |size, first: &[u8]| StagedWrite::with_budget(&path, true, size, first, &BUDGET);
        let first = stage(6, b"abc").unwrap();
        assert!(matches!(
            first.content.lock().unwrap().storage,
            Storage::Memory { .. }
        ));
        assert_eq!(BUDGET.load(Ordering::Relaxed), 3);
        assert_eq!(stage(3, b"abcd").err().unwrap().code, "EINVAL");
        assert_eq!(BUDGET.load(Ordering::Relaxed), 3);
        let second = stage(3, b"abc").unwrap();
        assert_eq!(BUDGET.load(Ordering::Relaxed), 0);
        let third = stage(1, b"x").unwrap();
        assert!(matches!(
            third.content.lock().unwrap().storage,
            Storage::Spool(_)
        ));
        drop(third);
        assert_eq!(BUDGET.load(Ordering::Relaxed), 0);
        drop(first);
        assert_eq!(BUDGET.load(Ordering::Relaxed), 6);
        drop(second);
        assert_eq!(BUDGET.load(Ordering::Relaxed), 9);
    }

    #[test]
    fn large_declared_sizes_spool_only_the_bytes_received() {
        let (_dir, path) = target();
        for size in [MAX_IN_MEMORY_WRITE_BYTES + 1, u64::MAX] {
            let staged = StagedWrite::new(&path, true, size, b"abc").unwrap();
            let content = staged.content.lock().unwrap();
            let Storage::Spool(file) = &content.storage else {
                panic!("large writes must spool");
            };
            assert_eq!(file.metadata().unwrap().len(), 3);
        }
        assert!(!Path::new(&path).exists());
    }

    #[test]
    fn spooled_chunks_must_cover_the_file_exactly_once_in_any_order() {
        static EMPTY: AtomicUsize = AtomicUsize::new(0);
        let (_dir, path) = target();
        std::fs::write(&path, "before").unwrap();
        let staged = StagedWrite::with_budget(&path, true, 9, b"abc", &EMPTY).unwrap();
        staged.put(6, b"ghi").unwrap();
        for offset in [0, 2, 4, 6, 8, u64::MAX] {
            assert_eq!(staged.put(offset, b"xyz").unwrap_err().code, "EINVAL");
        }
        assert_eq!(staged.commit(&NEVER_STOP).unwrap_err().code, "EINVAL");
        assert_eq!(std::fs::read(&path).unwrap(), b"before");
        staged.put(3, b"def").unwrap();
        staged.commit(&NEVER_STOP).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"abcdefghi");
    }

    #[test]
    fn memory_pressure_does_not_change_hard_link_semantics() {
        static BUDGET: AtomicUsize = AtomicUsize::new(3);
        let (dir, path) = target();
        let link = dir.0.join("link");
        let buffered = StagedWrite::with_budget(&path, true, 3, b"new", &BUDGET).unwrap();
        let spooled = StagedWrite::with_budget(&path, true, 3, b"new", &BUDGET).unwrap();
        for staged in [buffered, spooled] {
            std::fs::write(&path, b"old").unwrap();
            std::fs::hard_link(&path, &link).unwrap();
            staged.commit(&NEVER_STOP).unwrap();
            assert_eq!(std::fs::read(&path).unwrap(), b"new");
            assert_eq!(std::fs::read(&link).unwrap(), b"old");
            std::fs::remove_file(&link).unwrap();
        }
    }

    #[cfg(unix)]
    #[test]
    fn replacement_preserves_execute_permissions_without_setuid() {
        static EMPTY: AtomicUsize = AtomicUsize::new(0);
        let (_dir, path) = target();
        std::fs::write(&path, b"old").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o4755)).unwrap();
        let mode = || std::fs::metadata(&path).unwrap().permissions().mode() & 0o7777;
        assert_eq!(mode(), 0o4755);
        StagedWrite::with_budget(&path, true, 3, b"new", &EMPTY)
            .unwrap()
            .commit(&NEVER_STOP)
            .unwrap();
        assert_eq!(mode(), 0o755);
    }

    #[test]
    fn spooled_replacement_publishes_only_the_complete_file() {
        static EMPTY: AtomicUsize = AtomicUsize::new(0);
        let (dir, path) = target();
        std::fs::write(&path, b"old").unwrap();
        let mut old = File::open(&path).unwrap();
        let staged = StagedWrite::with_budget(&path, true, 5, b"a", &EMPTY).unwrap();
        for offset in [4, 3, 1, 2] {
            staged.put(offset, b"b").unwrap();
        }
        assert_eq!(staged.content.lock().unwrap().filled.len(), 1);
        staged.commit(&NEVER_STOP).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"abbbb");
        let mut previous = Vec::new();
        old.read_to_end(&mut previous).unwrap();
        assert_eq!(previous, b"old");
        assert_eq!(dir.0.read_dir().unwrap().count(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn spool_follows_relative_links_even_when_the_destination_is_missing() {
        static EMPTY: AtomicUsize = AtomicUsize::new(0);
        let (dir, path) = target();
        std::os::unix::fs::symlink("destination", &path).unwrap();
        let destination = dir.0.join("destination");
        for data in [b"new", b"old"] {
            StagedWrite::with_budget(&path, true, 3, data, &EMPTY)
                .unwrap()
                .commit(&NEVER_STOP)
                .unwrap();
            assert!(Path::new(&path).is_symlink());
            assert_eq!(std::fs::read(&destination).unwrap(), data);
        }
    }

    #[cfg(unix)]
    #[test]
    fn dangling_resolution_rejects_a_symlink_cycle() {
        let (dir, _) = target();
        let a = dir.0.join("a");
        let b = dir.0.join("b");
        std::os::unix::fs::symlink("b", &a).unwrap();
        std::os::unix::fs::symlink("a", &b).unwrap();
        let error = resolve_dangling(a.clone()).unwrap_err();
        assert_eq!(error.to_string(), "too many symbolic links");
        assert_eq!(
            replace(&mut b"new".as_slice(), &a, &NEVER_STOP)
                .unwrap_err()
                .raw_os_error(),
            Some(libc::ELOOP)
        );
        assert_eq!(std::fs::read_link(a).unwrap(), Path::new("b"));
        assert_eq!(std::fs::read_link(b).unwrap(), Path::new("a"));
    }

    #[cfg(unix)]
    #[test]
    fn dangling_resolution_propagates_non_not_found_errors() {
        let (dir, path) = target();
        let link = dir.0.join("link");
        std::fs::write(&path, b"file").unwrap();
        std::os::unix::fs::symlink(Path::new(&path).join("nested"), &link).unwrap();
        let error = resolve_dangling(link).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::NotADirectory);
    }

    #[test]
    fn failed_spool_publish_leaves_no_sibling_file() {
        static EMPTY: AtomicUsize = AtomicUsize::new(0);
        let (dir, path) = target();
        std::fs::create_dir(&path).unwrap();
        let staged = StagedWrite::with_budget(&path, true, 1, b"x", &EMPTY).unwrap();
        let mut content = staged.content.lock().unwrap();
        let Storage::Spool(file) = &mut content.storage else {
            panic!("expected spool")
        };
        file.rewind().unwrap();
        assert!(replace(file, Path::new(&path), &NEVER_STOP).is_err());
        // The copy succeeded before rename rejected the directory.
        assert_eq!(file.stream_position().unwrap(), 1);
        assert!(Path::new(&path).is_dir());
        assert_eq!(dir.0.read_dir().unwrap().count(), 1);
    }

    #[test]
    fn the_spool_is_private_and_removed_on_close() {
        let (_dir, path) = target();
        let path = Path::new(&path);
        let mut file = spool(path).unwrap();
        #[cfg(unix)]
        assert!(!path.exists());
        #[cfg(windows)]
        assert!(path.exists());
        file.write_all(b"private").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let metadata = file.metadata().unwrap();
            assert_eq!(metadata.mode() & 0o077, 0);
            assert_eq!(metadata.nlink(), 0);
        }
        drop(file);
        assert!(!path.exists());
    }

    #[cfg(unix)]
    #[test]
    fn the_spool_never_opens_an_existing_symlink() {
        let (dir, path) = target();
        let link = dir.0.join("link");
        std::os::unix::fs::symlink(&path, &link).unwrap();
        assert_eq!(
            spool(&link).unwrap_err().kind(),
            io::ErrorKind::AlreadyExists
        );
        assert!(!Path::new(&path).exists());
    }

    #[test]
    fn refuses_chunks_outside_the_size() {
        let (_dir, path) = target();
        let staged = StagedWrite::new(&path, true, 6, b"abc").unwrap();
        assert_eq!(staged.put(4, b"def").unwrap_err().code, "EINVAL");
        assert_eq!(staged.put(u64::MAX, b"x").unwrap_err().code, "EINVAL");
        assert_eq!(
            StagedWrite::new(&path, true, 2, b"abc").err().unwrap().code,
            "EINVAL"
        );
    }

    #[test]
    fn refuses_a_chunk_over_another_so_a_gap_cannot_pass_as_complete() {
        let (_dir, path) = target();
        let staged = StagedWrite::new(&path, true, 9, b"abc").unwrap();
        staged.put(3, b"def").unwrap();
        assert_eq!(staged.put(3, b"def").unwrap_err().code, "EINVAL");
        assert_eq!(staged.put(5, b"xyz").unwrap_err().code, "EINVAL");
        assert_eq!(staged.put(0, b"ab").unwrap_err().code, "EINVAL");
        assert_eq!(staged.commit(&NEVER_STOP).unwrap_err().code, "EINVAL");
        assert!(!std::path::Path::new(&path).exists());
    }

    #[test]
    fn refuses_to_commit_an_incomplete_write_and_leaves_the_target() {
        let (_dir, path) = target();
        std::fs::write(&path, "before").unwrap();
        let staged = StagedWrite::new(&path, true, 6, b"abc").unwrap();
        assert_eq!(staged.commit(&NEVER_STOP).unwrap_err().code, "EINVAL");
        assert_eq!(std::fs::read(&path).unwrap(), b"before");
    }
}
