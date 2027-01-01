//! FSEvents watches directory trees even when notify filters out grandchildren. Use it only for requested paths.
//! Vnode filters keep ancestor watches local to the actual pathname edges, without asking fseventsd to watch `/`.

use super::{Kind, Target, kind_of};
use notify::{Event, RecommendedWatcher, RecursiveMode, Watcher};
use std::collections::{HashMap, HashSet};
use std::ffi::{OsStr, OsString};
use std::fs::{self, File, Metadata, OpenOptions};
use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::ptr;
use std::sync::{Arc, mpsc::Sender};
use std::time::Duration;

const INVALIDATED: u32 = libc::NOTE_DELETE | libc::NOTE_RENAME | libc::NOTE_REVOKE;
const IDENTITY: u32 = INVALIDATED | libc::NOTE_ATTRIB;
const CONTENT: u32 = libc::NOTE_WRITE | libc::NOTE_EXTEND;
const MAX_SYMLINKS: usize = 32; // Darwin sys/param.h: MAXSYMLINKS.
pub(super) const EVENT_BATCH: usize = 32;

#[derive(Clone, Copy, PartialEq, Eq)]
struct Identity {
    kind: Kind,
    dev: u64,
    ino: u64,
}

impl Identity {
    fn of(metadata: &Metadata) -> Self {
        Self {
            kind: kind_of(metadata),
            dev: metadata.dev(),
            ino: metadata.ino(),
        }
    }
}

struct Vnode {
    path: PathBuf,
    identity: Identity,
    notes: u32,
    _file: File,
}

#[derive(Clone, PartialEq, Eq)]
struct StreamPath {
    path: String,
    canonical: PathBuf,
    identity: Identity,
    recursive: bool,
}

pub(super) struct Native {
    queue: Arc<OwnedFd>,
    routes: Vec<Route>,
    vnodes: HashMap<RawFd, Vnode>,
    streams: Vec<StreamPath>,
    stream: Option<RecommendedWatcher>,
    refresh_stream: bool,
}

#[derive(PartialEq, Eq)]
struct Route {
    nodes: Vec<(PathBuf, Identity)>,
    edge: Option<PathBuf>,
    reached: bool,
}

impl Route {
    fn destination(&self) -> Option<&(PathBuf, Identity)> {
        if self.reached {
            self.nodes.last()
        } else {
            None
        }
    }
}

pub(super) enum SetupError {
    Race,
    Unavailable,
}

pub(super) struct Reconciled {
    pub retry: bool,
    pub settle: bool,
}

pub(super) struct Signals {
    pub probe: bool,
    pub entries: Vec<PathBuf>,
    pub invalidated: Vec<PathBuf>,
    pub files: Vec<PathBuf>,
}

impl Native {
    pub(super) fn new() -> io::Result<Self> {
        // SAFETY: kqueue takes no arguments and returns a fresh, close-on-exec descriptor or -1 on Darwin.
        let queue = unsafe { libc::kqueue() };
        if queue < 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: the fresh descriptor is owned exclusively by this watcher until shared with its callback.
        let queue = unsafe { OwnedFd::from_raw_fd(queue) };
        // The FSEvents callback wakes the same wait as vnode events, without a second thread polling kqueue.
        register(
            &queue,
            &event(0, libc::EVFILT_USER, libc::EV_ADD | libc::EV_CLEAR, 0),
        )?;
        Ok(Self {
            queue: Arc::new(queue),
            routes: Vec::new(),
            vnodes: HashMap::new(),
            streams: Vec::new(),
            stream: None,
            refresh_stream: false,
        })
    }

    /// A vnode tells us which directory changed, but not which name. Check only the watched pathname identities.
    pub(super) fn probe(
        &self,
        targets: &[Target],
        signals: Signals,
        events: &mut HashSet<String>,
    ) -> bool {
        if !signals.probe
            && signals.entries.is_empty()
            && signals.invalidated.is_empty()
            && signals.files.is_empty()
        {
            return false;
        }
        let mut rescan = false;
        for (target, route) in targets.iter().zip(&self.routes) {
            let edge = route.edge.as_deref().filter(|edge| {
                edge.parent()
                    .is_some_and(|parent| signals.entries.iter().any(|entry| entry == parent))
            });
            let changed = route
                .nodes
                .iter()
                .any(|(path, _)| signals.invalidated.contains(path))
                || route
                    .destination()
                    .is_some_and(|(path, _)| signals.files.contains(path))
                || if signals.probe {
                    trace(&target.path).as_ref().ok() != Some(route)
                } else {
                    edge.is_some_and(|path| {
                        // An edge can already exist as a non-directory blocker or a special file.
                        let previous = route
                            .nodes
                            .last()
                            .filter(|(node, _)| node == path)
                            .map(|(_, identity)| *identity);
                        match fs::symlink_metadata(path) {
                            Ok(metadata) => previous != Some(Identity::of(&metadata)),
                            Err(error) => {
                                error.kind() != io::ErrorKind::NotFound || previous.is_some()
                            }
                        }
                    })
                };
            // The missing name might have been created and removed before we ran. Report only that target,
            // without walking any trees unless the identity check actually found a change.
            let hint = !route.reached && edge.is_some();
            if changed || hint {
                events.insert(target.path.clone());
            }
            rescan |= changed;
        }
        rescan
    }

    pub(super) fn reconcile(
        &mut self,
        targets: &[Target],
        sender: &Sender<notify::Result<Event>>,
    ) -> Result<Reconciled, SetupError> {
        let routes: Vec<_> = targets
            .iter()
            .map(|target| trace(&target.path))
            .collect::<Result<_, _>>()?;
        let missing_parents: HashSet<_> = routes
            .iter()
            .filter_map(|route| route.edge.as_deref()?.parent())
            .collect();
        let mut wanted: HashMap<&Path, (Identity, u32)> = HashMap::new();
        let mut stream_files = HashSet::<&Path>::new();
        for route in &routes {
            for (path, identity) in &route.nodes {
                let notes = match identity.kind {
                    Kind::Directory => {
                        IDENTITY
                            | if missing_parents.contains(path.as_path()) {
                                libc::NOTE_WRITE
                            } else {
                                0
                            }
                    }
                    Kind::Symlink => IDENTITY | libc::NOTE_LINK,
                    // A non-directory prefix is covered by its parent's entry watch.
                    _ => continue,
                };
                if wanted
                    .insert(path, (*identity, notes))
                    .is_some_and(|old| old.0 != *identity)
                {
                    return Err(SetupError::Race);
                }
            }
            if let Some((path, identity)) = route.destination() {
                match identity.kind {
                    Kind::File => {
                        if wanted
                            .insert(path, (*identity, IDENTITY | CONTENT))
                            .is_some_and(|old| old.0 != *identity)
                        {
                            return Err(SetupError::Race);
                        }
                    }
                    Kind::Other => {
                        stream_files.insert(path);
                    }
                    _ => {}
                }
            }
        }
        self.vnodes.retain(|_, vnode| {
            wanted.get(vnode.path.as_path()) == Some(&(vnode.identity, vnode.notes))
        });
        let installed: HashSet<_> = self
            .vnodes
            .values()
            .map(|vnode| vnode.path.clone())
            .collect();
        let mut retry = self.routes != routes;
        for (path, (identity, notes)) in wanted {
            if installed.contains(path) {
                continue;
            }
            let file = match open_vnode(path, identity.kind) {
                Ok(file) => file,
                // A direct FSEvents subscription can cover a requested file that can be written but not read.
                Err(error)
                    if identity.kind == Kind::File
                        && error.kind() == io::ErrorKind::PermissionDenied =>
                {
                    stream_files.insert(path);
                    continue;
                }
                Err(error) => return Err(setup_error(error)),
            };
            if Identity::of(&file.metadata().map_err(setup_error)?) != identity {
                return Err(SetupError::Race);
            }
            register(
                &self.queue,
                &event(
                    file.as_raw_fd() as usize,
                    libc::EVFILT_VNODE,
                    libc::EV_ADD | libc::EV_CLEAR,
                    notes,
                ),
            )
            .map_err(setup_error)?;
            self.vnodes.insert(
                file.as_raw_fd(),
                Vnode {
                    path: path.to_path_buf(),
                    identity,
                    notes,
                    _file: file,
                },
            );
            retry = true;
        }
        let mut streams = Vec::new();
        for (target, route) in targets.iter().zip(&routes) {
            let Some((path, identity)) = route.destination() else {
                continue;
            };
            if identity.kind == Kind::Directory || stream_files.contains(path.as_path()) {
                streams.push(StreamPath {
                    path: target.path.clone(),
                    canonical: fs::canonicalize(path).map_err(setup_error)?,
                    identity: *identity,
                    recursive: target.recursive && identity.kind == Kind::Directory,
                });
            }
        }
        let stream_changed = streams != self.streams || self.refresh_stream;
        let stream = if stream_changed {
            self.open_stream(&streams, sender)?
        } else {
            None
        };
        // Check again after arming entry notifications, not just before opening the vnodes.
        if (retry || stream_changed)
            && targets
                .iter()
                .zip(&routes)
                .any(|(target, route)| trace(&target.path).as_ref().ok() != Some(route))
        {
            return Err(SetupError::Race);
        }
        if stream_changed {
            self.stream = stream;
            self.streams = streams;
            self.refresh_stream = false;
        }
        self.routes = routes;
        Ok(Reconciled {
            retry: retry || stream_changed,
            settle: stream_changed && !self.streams.is_empty(),
        })
    }

    fn open_stream(
        &self,
        streams: &[StreamPath],
        sender: &Sender<notify::Result<Event>>,
    ) -> Result<Option<RecommendedWatcher>, SetupError> {
        let mut roots = HashMap::new();
        for stream in streams {
            roots
                .entry(&stream.canonical)
                .and_modify(|recursive| *recursive |= stream.recursive)
                .or_insert(stream.recursive);
        }
        let stream = if roots.is_empty() {
            None
        } else {
            let queue = Arc::clone(&self.queue);
            let sender = sender.clone();
            let mut stream = RecommendedWatcher::new(
                move |change| {
                    if sender.send(change).is_ok() {
                        let _ =
                            register(&queue, &event(0, libc::EVFILT_USER, 0, libc::NOTE_TRIGGER));
                    }
                },
                notify::Config::default(),
            )
            .map_err(notify_setup_error)?;
            let mut paths = stream.paths_mut();
            for (path, recursive) in roots {
                let mode = if recursive {
                    RecursiveMode::Recursive
                } else {
                    RecursiveMode::NonRecursive
                };
                paths.add(path, mode).map_err(notify_setup_error)?;
            }
            paths.commit().map_err(notify_setup_error)?;
            Some(stream)
        };
        for stream in streams {
            let metadata = fs::metadata(&stream.canonical).map_err(setup_error)?;
            if Identity::of(&metadata) != stream.identity {
                return Err(SetupError::Race);
            }
        }
        Ok(stream)
    }

    pub(super) fn spellings(&self, path: &Path) -> Vec<String> {
        self.streams
            .iter()
            .filter_map(|stream| {
                let relative = path.strip_prefix(&stream.canonical).ok()?;
                if relative.as_os_str().is_empty() {
                    Some(stream.path.clone())
                } else {
                    Some(
                        Path::new(&stream.path)
                            .join(relative)
                            .to_string_lossy()
                            .into_owned(),
                    )
                }
            })
            .collect()
    }

    pub(super) fn wait(&mut self, timeout: Duration) -> io::Result<Signals> {
        let mut ready = [event(0, 0, 0, 0); EVENT_BATCH];
        let timeout = libc::timespec {
            tv_sec: timeout.as_secs() as libc::time_t,
            tv_nsec: timeout.subsec_nanos().into(),
        };
        // SAFETY: ready has room for all 32 events, timeout is initialized, and there are no changes to register.
        let count = unsafe {
            libc::kevent(
                self.queue.as_raw_fd(),
                ptr::null(),
                0,
                ready.as_mut_ptr(),
                EVENT_BATCH as i32,
                &timeout,
            )
        };
        let mut signals = Signals {
            probe: false,
            entries: Vec::new(),
            invalidated: Vec::new(),
            files: Vec::new(),
        };
        if count < 0 {
            let error = io::Error::last_os_error();
            return if error.kind() == io::ErrorKind::Interrupted {
                Ok(signals)
            } else {
                Err(error)
            };
        }
        for ready in &ready[..count as usize] {
            if ready.flags & libc::EV_ERROR != 0 {
                return Err(io::Error::from_raw_os_error(ready.data as i32));
            }
            if ready.filter != libc::EVFILT_VNODE {
                continue;
            }
            let fd = ready.ident as RawFd;
            if let Some(vnode) = self.vnodes.get(&fd) {
                let direct_file = vnode.notes & CONTENT == CONTENT;
                let directory = vnode.identity.kind == Kind::Directory;
                let flags = ready.fflags;
                if direct_file && flags & (CONTENT | libc::NOTE_ATTRIB | libc::NOTE_RENAME) != 0 {
                    signals.files.push(vnode.path.clone());
                }
                if directory && flags & libc::NOTE_WRITE != 0 {
                    signals.entries.push(vnode.path.clone());
                }
                if flags & libc::NOTE_REVOKE != 0 || (directory && flags & INVALIDATED != 0) {
                    signals.invalidated.push(vnode.path.clone());
                    self.refresh_stream |= !self.streams.is_empty();
                } else if flags & INVALIDATED != 0
                    || !(direct_file || directory && flags == libc::NOTE_WRITE)
                {
                    // An unlink of a different hard link also yields NOTE_DELETE on this file's vnode.
                    signals.probe = true;
                }
                if flags & libc::NOTE_REVOKE != 0 {
                    self.vnodes.remove(&fd);
                }
            }
        }
        Ok(signals)
    }
}

fn push_components(parts: &mut Vec<OsString>, path: &Path) {
    let bytes = path.as_os_str().as_bytes();
    if bytes.ends_with(b"/") {
        parts.push(OsString::from("."));
    }
    parts.extend(
        bytes
            .rsplit(|byte| *byte == b'/')
            .filter(|part| !part.is_empty())
            .map(|part| OsStr::from_bytes(part).to_os_string()),
    );
}

/// Trace both sides of each link; realpath alone cannot tell us who owns a dangling directory entry.
fn trace(path: &str) -> Result<Route, SetupError> {
    let mut route = Route {
        nodes: Vec::new(),
        edge: None,
        reached: false,
    };
    let mut parts = Vec::new();
    push_components(&mut parts, Path::new(path));
    let mut path = PathBuf::from("/");
    let mut followed = 0;
    loop {
        let identity = match fs::symlink_metadata(&path) {
            Ok(metadata) => Identity::of(&metadata),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                route.edge = Some(path);
                break;
            }
            Err(error) => return Err(setup_error(error)),
        };
        route.nodes.push((path.clone(), identity));
        if identity.kind == Kind::Symlink {
            if followed == MAX_SYMLINKS {
                break; // The visited link vnodes can still signal that the loop or chain was edited.
            }
            followed += 1;
            let link = fs::read_link(&path).map_err(|error| {
                if error.kind() == io::ErrorKind::InvalidInput {
                    SetupError::Race
                } else {
                    setup_error(error)
                }
            })?;
            if link.is_absolute() {
                path = PathBuf::from("/");
            } else {
                path.pop();
            }
            push_components(&mut parts, &link);
        } else if identity.kind == Kind::Directory {
            match parts.pop() {
                None => {
                    route.reached = true;
                    break;
                }
                Some(name) if name == ".." => {
                    path.pop();
                }
                Some(name) if name != "." => path.push(name),
                Some(_) => {}
            }
        } else {
            route.reached = parts.is_empty();
            if !route.reached || identity.kind == Kind::Other {
                route.edge = Some(path);
            }
            break;
        }
    }
    Ok(route)
}

fn open_vnode(path: &Path, kind: Kind) -> io::Result<File> {
    let flags = libc::O_EVTONLY
        | libc::O_NONBLOCK
        | if kind == Kind::Symlink {
            libc::O_SYMLINK
        } else {
            0
        };
    let open = |flags| OpenOptions::new().read(true).custom_flags(flags).open(path);
    match open(flags) {
        Err(error)
            if kind == Kind::Directory && error.kind() == io::ErrorKind::PermissionDenied =>
        {
            open(flags | libc::O_SEARCH)
        }
        result => result,
    }
}

fn setup_error(error: io::Error) -> SetupError {
    if matches!(
        error.kind(),
        io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
    ) {
        SetupError::Race
    } else {
        SetupError::Unavailable
    }
}

fn notify_setup_error(error: notify::Error) -> SetupError {
    match error.kind {
        notify::ErrorKind::PathNotFound => SetupError::Race,
        notify::ErrorKind::Io(error) => setup_error(error),
        _ => SetupError::Unavailable,
    }
}

fn event(ident: usize, filter: i16, flags: u16, fflags: u32) -> libc::kevent {
    libc::kevent {
        ident,
        filter,
        flags,
        fflags,
        data: 0,
        udata: ptr::null_mut(),
    }
}

fn register(queue: &OwnedFd, change: &libc::kevent) -> io::Result<()> {
    loop {
        // SAFETY: change points to one initialized kevent. No event list is requested.
        if unsafe {
            libc::kevent(
                queue.as_raw_fd(),
                change,
                1,
                ptr::null_mut(),
                0,
                ptr::null(),
            )
        } == 0
        {
            return Ok(());
        }
        let error = io::Error::last_os_error();
        if error.kind() != io::ErrorKind::Interrupted {
            return Err(error);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::Instant;

    struct Tree(PathBuf);

    impl Drop for Tree {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    // #1031: notify drops deep events only after FSEvents has delivered them to the process.
    #[test]
    fn subscribes_only_requested_stream_roots_and_ignores_sibling_writes() {
        let prefix = std::env::temp_dir().join("pi-env-watch-");
        let tree = Tree(
            crate::sys::mkdtemp(prefix.to_str().unwrap())
                .unwrap()
                .into(),
        );
        let root = tree.0.canonicalize().unwrap();
        let directories: Vec<_> = (0..32).map(|i| root.join(format!("tree-{i}"))).collect();
        for path in &directories {
            fs::create_dir(path).unwrap();
        }
        let file = root.join("watched-file");
        fs::write(&file, "initial").unwrap();
        let targets: Vec<_> = directories
            .iter()
            .map(|path| (path, true))
            .chain([(&file, false)])
            .map(|(path, recursive)| Target {
                path: path.to_str().unwrap().into(),
                recursive,
                hidden: false,
                names: HashSet::new(),
            })
            .collect();
        let mut native = Native::new().unwrap();
        let (sender, receiver) = mpsc::channel();
        assert!(native.reconcile(&targets, &sender).is_ok());

        let unrelated: HashSet<_> = (0..128)
            .map(|i| root.join(format!("sibling-{i}")))
            .collect();
        for path in &unrelated {
            fs::write(path, "unrelated").unwrap();
        }
        fs::write(&file, "kqueue control").unwrap();
        let signals = native.wait(Duration::ZERO).unwrap();
        assert_eq!(signals.files, [file]);
        assert_eq!(
            signals.entries.len() + signals.invalidated.len() + usize::from(signals.probe),
            0
        );

        // The control write follows the sibling writes on the same volume. Wait for its native event
        // instead of asserting silence after an arbitrary delay.
        let marker = directories[0].join("stream-control");
        fs::write(&marker, "FSEvents control").unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        let mut unrelated_events = 0;
        loop {
            let event = receiver
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .expect("FSEvents did not report the control write")
                .unwrap();
            unrelated_events += event
                .paths
                .iter()
                .filter(|path| unrelated.contains(*path))
                .count();
            if event.paths.contains(&marker) {
                break;
            }
        }
        assert_eq!(unrelated_events, 0);

        // Check the paths committed to the stream as well as the events that survived notify's filter.
        assert_eq!(
            native
                .streams
                .iter()
                .map(|stream| (&stream.canonical, stream.recursive))
                .collect::<HashSet<_>>(),
            directories.iter().map(|path| (path, true)).collect(),
        );
    }
}
