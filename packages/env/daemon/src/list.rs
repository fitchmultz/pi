//! `listFiles`: the files and directories below a directory, as `fd --hidden --exclude .git` lists them (without
//! following symbolic links), skipping what git ignores. Uses the `ignore` crate's gitignore matcher with cached
//! compiled rules keyed by ignore and config file metadata.

use crate::errors::Failure;
use crate::frame::MAX_PAYLOAD;
use ignore::Match;
use ignore::gitignore::{Gitignore, GitignoreBuilder};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::ffi::{OsStr, OsString};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};

const DEFAULT_MAX_ENTRIES: u64 = 50_000;
const DEFAULT_MAX_BYTES: u64 = 4 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS: u64 = 10_000;
const FILE_CACHE_CAPACITY: usize = 256;
const GLOBAL_CACHE_CAPACITY: usize = 64;

#[derive(Clone, Debug, PartialEq, Eq)]
struct FileStamp {
    size: u64,
    modified: Option<SystemTime>,
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
    #[cfg(unix)]
    ctime: i64,
    #[cfg(unix)]
    ctime_nsec: i64,
}

impl FileStamp {
    fn of(path: &Path) -> Option<Self> {
        let meta = fs::metadata(path).ok()?;
        Some(Self {
            size: meta.len(),
            modified: meta.modified().ok(),
            #[cfg(unix)]
            dev: std::os::unix::fs::MetadataExt::dev(&meta),
            #[cfg(unix)]
            ino: std::os::unix::fs::MetadataExt::ino(&meta),
            #[cfg(unix)]
            ctime: std::os::unix::fs::MetadataExt::ctime(&meta),
            #[cfg(unix)]
            ctime_nsec: std::os::unix::fs::MetadataExt::ctime_nsec(&meta),
        })
    }
}

#[derive(Clone, PartialEq, Eq)]
struct GlobalKey {
    config_global: Option<OsString>,
    config_system: Option<OsString>,
    xdg_config_home: Option<OsString>,
    home: Option<OsString>,
    config_stamps: Vec<(PathBuf, Option<FileStamp>)>,
    excludes_stamp: Option<(PathBuf, Option<FileStamp>)>,
}

#[derive(Default)]
struct IgnoreCache {
    files: HashMap<(PathBuf, PathBuf), (FileStamp, Arc<Gitignore>)>,
    globals: HashMap<PathBuf, (GlobalKey, Arc<Gitignore>)>,
}

fn ignore_cache() -> &'static Mutex<IgnoreCache> {
    static CACHE: OnceLock<Mutex<IgnoreCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(IgnoreCache::default()))
}

fn home_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        std::env::var_os("USERPROFILE")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
    }
    #[cfg(not(windows))]
    {
        std::env::var_os("HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
    }
}

fn global_config_paths(
    config_global: Option<&OsStr>,
    config_system: Option<&OsStr>,
    xdg_config_home: Option<&OsStr>,
    home: Option<&OsStr>,
) -> Vec<PathBuf> {
    let mut paths = Vec::with_capacity(4);
    if let Some(p) = config_global.filter(|v| !v.is_empty()) {
        paths.push(PathBuf::from(p));
    }
    if let Some(h) = home.filter(|v| !v.is_empty()) {
        paths.push(PathBuf::from(h).join(".gitconfig"));
    }
    let xdg = xdg_config_home
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| home.filter(|v| !v.is_empty()).map(|h| PathBuf::from(h).join(".config")));
    if let Some(dir) = xdg {
        paths.push(dir.join("git/config"));
    }
    let system = config_system
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/etc/gitconfig"));
    paths.push(system);
    paths
}

fn default_global_excludes_path(xdg_config_home: Option<&OsStr>, home: Option<&OsStr>) -> Option<PathBuf> {
    xdg_config_home
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| home.filter(|v| !v.is_empty()).map(|h| PathBuf::from(h).join(".config")))
        .map(|dir| dir.join("git/ignore"))
}

fn strip_ini_comment(value: &str) -> &str {
    let mut in_quotes = false;
    let mut escaped = false;
    for (idx, ch) in value.char_indices() {
        if escaped {
            escaped = false;
            continue;
        }
        match ch {
            '\\' if in_quotes => escaped = true,
            '"' => in_quotes = !in_quotes,
            '#' | ';' if !in_quotes => return &value[..idx],
            _ => {}
        }
    }
    value
}

fn extract_excludes_file(data: &str, home: Option<&OsStr>) -> Option<PathBuf> {
    let mut in_core = false;
    let mut found = None;
    for line in data.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with(';') {
            continue;
        }
        if let Some(after_open) = trimmed.strip_prefix('[')
            && let Some(end) = after_open.find(']')
        {
            in_core = after_open[..end].trim().eq_ignore_ascii_case("core");
            continue;
        }
        if !in_core {
            continue;
        }
        let Some((key, value)) = trimmed.split_once('=') else {
            continue;
        };
        if !key.trim().eq_ignore_ascii_case("excludesfile") {
            continue;
        }
        let raw = strip_ini_comment(value).trim().trim_matches('"').trim();
        if raw.is_empty() {
            found = None;
            continue;
        }
        let path = if let Some(rest) = raw.strip_prefix('~')
            && let Some(h) = home.filter(|v| !v.is_empty())
        {
            let mut path = PathBuf::from(h);
            path.push(rest.trim_start_matches(['/', '\\']));
            path
        } else {
            PathBuf::from(raw)
        };
        found = Some(path);
    }
    found
}

fn resolve_global_excludes_path(
    config_paths: &[PathBuf],
    xdg_config_home: Option<&OsStr>,
    home: Option<&OsStr>,
) -> Option<PathBuf> {
    for path in config_paths {
        if let Ok(contents) = fs::read_to_string(path)
            && let Some(found) = extract_excludes_file(&contents, home)
        {
            return Some(found);
        }
    }
    default_global_excludes_path(xdg_config_home, home)
}

fn load_global_gitignore(root: &Path) -> Arc<Gitignore> {
    let config_global = std::env::var_os("GIT_CONFIG_GLOBAL");
    let config_system = std::env::var_os("GIT_CONFIG_SYSTEM");
    let xdg_config_home = std::env::var_os("XDG_CONFIG_HOME");
    let home = home_dir().map(PathBuf::into_os_string);
    let config_paths = global_config_paths(
        config_global.as_deref(),
        config_system.as_deref(),
        xdg_config_home.as_deref(),
        home.as_deref(),
    );
    let config_stamps: Vec<(PathBuf, Option<FileStamp>)> = config_paths
        .iter()
        .map(|path| (path.clone(), FileStamp::of(path)))
        .collect();
    {
        let cache = ignore_cache().lock().unwrap();
        if let Some((key, matcher)) = cache.globals.get(root)
            && key.config_global == config_global
            && key.config_system == config_system
            && key.xdg_config_home == xdg_config_home
            && key.home == home
            && key.config_stamps == config_stamps
            && key
                .excludes_stamp
                .as_ref()
                .is_none_or(|(path, stamp)| FileStamp::of(path) == *stamp)
            && (key.excludes_stamp.is_some()
                || default_global_excludes_path(xdg_config_home.as_deref(), home.as_deref())
                    .and_then(|p| FileStamp::of(&p))
                    .is_none())
        {
            return Arc::clone(matcher);
        }
    }
    let excludes_path = resolve_global_excludes_path(&config_paths, xdg_config_home.as_deref(), home.as_deref());
    let excludes_stamp = excludes_path.map(|path| {
        let stamp = FileStamp::of(&path);
        (path, stamp)
    });
    let (matcher, _) = GitignoreBuilder::new(root).build_global();
    let matcher = Arc::new(matcher);
    let key = GlobalKey {
        config_global,
        config_system,
        xdg_config_home,
        home,
        config_stamps,
        excludes_stamp,
    };
    let mut cache = ignore_cache().lock().unwrap();
    if cache.globals.len() >= GLOBAL_CACHE_CAPACITY && !cache.globals.contains_key(root) {
        cache.globals.clear();
    }
    cache.globals.insert(root.to_path_buf(), (key, Arc::clone(&matcher)));
    matcher
}

fn load_gitignore_file(base_dir: &Path, file_path: &Path) -> Option<Arc<Gitignore>> {
    let stamp = FileStamp::of(file_path)?;
    let key = (base_dir.to_path_buf(), file_path.to_path_buf());
    {
        let cache = ignore_cache().lock().unwrap();
        if let Some((cached_stamp, matcher)) = cache.files.get(&key)
            && *cached_stamp == stamp
        {
            return (!matcher.is_empty()).then(|| Arc::clone(matcher));
        }
    }
    let mut builder = GitignoreBuilder::new(base_dir);
    let _ = builder.add(file_path);
    let matcher = Arc::new(builder.build().unwrap_or_else(|_| Gitignore::empty()));
    let mut cache = ignore_cache().lock().unwrap();
    if cache.files.len() >= FILE_CACHE_CAPACITY && !cache.files.contains_key(&key) {
        cache.files.clear();
    }
    cache.files.insert(key, (stamp, Arc::clone(&matcher)));
    (!matcher.is_empty()).then_some(matcher)
}

fn resolve_git_commondir(dir: &Path) -> Option<PathBuf> {
    let dot_git = dir.join(".git");
    let meta = fs::metadata(&dot_git).ok()?;
    if meta.is_dir() {
        return Some(dot_git);
    }
    if !meta.is_file() {
        return None;
    }
    let contents = fs::read_to_string(&dot_git).ok()?;
    let gitdir_raw = contents
        .lines()
        .find_map(|line| line.strip_prefix("gitdir:"))?
        .trim();
    let gitdir_path = Path::new(gitdir_raw);
    let gitdir = if gitdir_path.is_absolute() {
        gitdir_path.to_path_buf()
    } else {
        dir.join(gitdir_path)
    };
    let commondir_file = gitdir.join("commondir");
    if let Ok(common_raw) = fs::read_to_string(&commondir_file) {
        let common_trimmed = common_raw.trim();
        if !common_trimmed.is_empty() {
            let common_path = Path::new(common_trimmed);
            return Some(if common_path.is_absolute() {
                common_path.to_path_buf()
            } else {
                gitdir.join(common_path)
            });
        }
    }
    Some(gitdir)
}

struct IgnoreLayer {
    git_ignore: Option<Arc<Gitignore>>,
    git_exclude: Option<Arc<Gitignore>>,
    is_git_root: bool,
}

struct IgnoreStack {
    global: Option<Arc<Gitignore>>,
    root: PathBuf,
    layers: Vec<IgnoreLayer>,
    git_depth: usize,
}

impl IgnoreStack {
    fn new(root: &Path) -> Self {
        let mut ancestors = Vec::new();
        let mut in_git = false;
        for dir in root.ancestors().skip(1) {
            let git_dir = resolve_git_commondir(dir);
            let has_jj = dir.join(".jj").exists();
            let is_git_root = git_dir.is_some() || has_jj;
            ancestors.push((dir, git_dir, is_git_root));
            if is_git_root {
                in_git = true;
                break;
            }
        }
        let mut layers = Vec::with_capacity(ancestors.len());
        let mut git_depth = 0;
        for (dir, git_dir, is_git_root) in ancestors.into_iter().rev() {
            let git_ignore = load_gitignore_file(dir, &dir.join(".gitignore"));
            let git_exclude = git_dir.and_then(|gd| load_gitignore_file(dir, &gd.join("info/exclude")));
            if is_git_root {
                git_depth += 1;
            }
            layers.push(IgnoreLayer {
                git_ignore,
                git_exclude,
                is_git_root,
            });
        }
        let global = in_git.then(|| load_global_gitignore(root));
        Self {
            global,
            root: root.to_path_buf(),
            layers,
            git_depth,
        }
    }

    fn push(&mut self, dir: &Path, has_gitignore: bool, has_git: bool, has_jj: bool) {
        let git_dir = if has_git { resolve_git_commondir(dir) } else { None };
        let is_git_root = git_dir.is_some() || has_jj;
        let git_ignore = if has_gitignore {
            load_gitignore_file(dir, &dir.join(".gitignore"))
        } else {
            None
        };
        let git_exclude = git_dir.and_then(|gd| load_gitignore_file(dir, &gd.join("info/exclude")));
        if is_git_root {
            self.git_depth += 1;
            if self.global.is_none() {
                self.global = Some(load_global_gitignore(&self.root));
            }
        }
        self.layers.push(IgnoreLayer {
            git_ignore,
            git_exclude,
            is_git_root,
        });
    }

    fn pop(&mut self) {
        if let Some(layer) = self.layers.pop()
            && layer.is_git_root
        {
            self.git_depth -= 1;
        }
    }

    fn is_ignored(&self, path: &Path, is_dir: bool) -> bool {
        if self.git_depth == 0 {
            return false;
        }
        let mut exclude_match = Match::None;
        for layer in self.layers.iter().rev() {
            if let Some(gi) = &layer.git_ignore {
                match gi.matched(path, is_dir) {
                    Match::Ignore(_) => return true,
                    Match::Whitelist(_) => return false,
                    Match::None => {}
                }
            }
            if exclude_match.is_none()
                && let Some(ex) = &layer.git_exclude
            {
                exclude_match = ex.matched(path, is_dir);
            }
            if layer.is_git_root {
                break;
            }
        }
        match exclude_match {
            Match::Ignore(_) => true,
            Match::Whitelist(_) => false,
            Match::None => self
                .global
                .as_ref()
                .is_some_and(|global| global.matched(path, is_dir).is_ignore()),
        }
    }
}

#[cfg(not(windows))]
fn is_hidden(name: &OsStr, _path: &Path) -> bool {
    name.as_encoded_bytes().starts_with(b".")
}

#[cfg(windows)]
fn is_hidden(name: &OsStr, path: &Path) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_HIDDEN: u32 = 0x2;
    if name.as_encoded_bytes().starts_with(b".") {
        return true;
    }
    fs::symlink_metadata(path)
        .is_ok_and(|meta| meta.file_attributes() & FILE_ATTRIBUTE_HIDDEN != 0)
}

pub struct Options {
    /// Include names starting with `.` (and, on Windows, hidden files).
    pub hidden: bool,
    /// Skip what git ignores inside git work trees: `.gitignore` files, `.git/info/exclude`, the global excludes file.
    pub gitignore: bool,
    /// Names skipped with everything below them, in addition to `.git`.
    pub exclude: Vec<OsString>,
    pub max_entries: u64,
    /// Bytes of the listing payload: per entry one kind byte, the path, and a NUL.
    pub max_bytes: u64,
    pub timeout: Duration,
}

impl Options {
    pub fn from_json(json: &Value) -> Result<Options, Failure> {
        let count = |key: &str, default: u64| -> Result<u64, Failure> {
            match &json[key] {
                Value::Null => Ok(default),
                value => value
                    .as_u64()
                    .ok_or_else(|| Failure::new("EINVAL", format!("invalid field {key}"))),
            }
        };
        let exclude = match &json["exclude"] {
            Value::Null => Vec::new(),
            Value::Array(names) => names
                .iter()
                .map(|name| name.as_str().map(OsString::from))
                .collect::<Option<Vec<_>>>()
                .ok_or_else(|| Failure::new("EINVAL", "invalid field exclude"))?,
            _ => return Err(Failure::new("EINVAL", "invalid field exclude")),
        };
        Ok(Options {
            hidden: json["hidden"].as_bool().unwrap_or(true),
            gitignore: json["gitignore"].as_bool().unwrap_or(true),
            exclude,
            max_entries: count("maxEntries", DEFAULT_MAX_ENTRIES)?,
            max_bytes: count("maxBytes", DEFAULT_MAX_BYTES)?.min(MAX_PAYLOAD as u64),
            timeout: Duration::from_millis(count("timeoutMs", DEFAULT_TIMEOUT_MS)?),
        })
    }
}

pub struct Listing {
    /// Records of a kind byte (`f`, `d`, `l`), the path relative to the root with `/` separators, and a NUL.
    pub payload: Vec<u8>,
    pub count: u64,
    pub truncated: bool,
}

/// The path of `path` below `root`, its components joined with `/`; names that are not UTF-8 get replacement
/// characters, as `readdir` reports them.
fn relative(root: &Path, path: &Path) -> Option<String> {
    let rest = path.strip_prefix(root).ok()?;
    let mut text = String::new();
    for component in rest.components() {
        let Component::Normal(name) = component else {
            return None;
        };
        if !text.is_empty() {
            text.push('/');
        }
        text.push_str(&name.to_string_lossy());
    }
    (!text.is_empty()).then_some(text)
}

struct WalkCtx<'a> {
    root: &'a Path,
    options: &'a Options,
    aborted: &'a dyn Fn() -> bool,
    started: Instant,
    ignores: Option<IgnoreStack>,
    listing: Listing,
}

struct DirFrame {
    dir: PathBuf,
    entries: std::vec::IntoIter<(OsString, fs::FileType)>,
    pushed_ignore: bool,
}

struct OpenedDir {
    entries: Vec<(OsString, fs::FileType)>,
    has_gitignore: bool,
    has_git: bool,
    has_jj: bool,
}

impl WalkCtx<'_> {
    fn open_dir(&self, dir: &Path) -> Result<Option<OpenedDir>, Failure> {
        if (self.aborted)() {
            return Err(Failure::new("aborted", "aborted"));
        }
        let Ok(read_dir) = fs::read_dir(dir) else {
            return Ok(None);
        };
        let mut entries: Vec<(OsString, fs::FileType)> = Vec::new();
        let mut has_gitignore = false;
        let mut has_git = false;
        let mut has_jj = false;
        for item in read_dir {
            if (self.aborted)() {
                return Err(Failure::new("aborted", "aborted"));
            }
            let Ok(entry) = item else { continue };
            let name = entry.file_name();
            if name == ".gitignore" {
                has_gitignore = true;
            } else if name == ".git" {
                has_git = true;
            } else if name == ".jj" {
                has_jj = true;
            }
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            entries.push((name, file_type));
        }
        entries.sort_unstable_by(|a, b| a.0.cmp(&b.0));
        Ok(Some(OpenedDir {
            entries,
            has_gitignore,
            has_git,
            has_jj,
        }))
    }

    fn walk(&mut self) -> Result<(), Failure> {
        let mut stack: Vec<DirFrame> = Vec::new();
        if let Some(opened) = self.open_dir(self.root)? {
            let pushed_ignore = if let Some(ignores) = &mut self.ignores {
                ignores.push(self.root, opened.has_gitignore, opened.has_git, opened.has_jj);
                true
            } else {
                false
            };
            stack.push(DirFrame {
                dir: self.root.to_path_buf(),
                entries: opened.entries.into_iter(),
                pushed_ignore,
            });
        }

        while let Some(frame) = stack.last_mut() {
            let Some((name, file_type)) = frame.entries.next() else {
                let frame = stack.pop().unwrap();
                if frame.pushed_ignore
                    && let Some(ignores) = &mut self.ignores
                {
                    ignores.pop();
                }
                continue;
            };
            if (self.aborted)() {
                return Err(Failure::new("aborted", "aborted"));
            }
            if name == ".git" || self.options.exclude.iter().any(|excluded| excluded == &name) {
                continue;
            }
            let kind = if file_type.is_symlink() {
                b'l'
            } else if file_type.is_dir() {
                b'd'
            } else if file_type.is_file() {
                b'f'
            } else {
                continue;
            };
            let full = frame.dir.join(&name);
            if !self.options.hidden && is_hidden(&name, &full) {
                continue;
            }
            let is_dir = kind == b'd';
            if self
                .ignores
                .as_ref()
                .is_some_and(|ignores| ignores.is_ignored(&full, is_dir))
            {
                continue;
            }
            let Some(rel) = relative(self.root, &full) else {
                continue;
            };
            let size = rel.len() as u64 + 2;
            if self.listing.count >= self.options.max_entries
                || self.listing.payload.len() as u64 + size > self.options.max_bytes
                || self.started.elapsed() > self.options.timeout
            {
                self.listing.truncated = true;
                return Ok(());
            }
            self.listing.payload.push(kind);
            self.listing.payload.extend_from_slice(rel.as_bytes());
            self.listing.payload.push(0);
            self.listing.count += 1;
            if is_dir && let Some(opened) = self.open_dir(&full)? {
                let pushed_ignore = if let Some(ignores) = &mut self.ignores {
                    ignores.push(&full, opened.has_gitignore, opened.has_git, opened.has_jj);
                    true
                } else {
                    false
                };
                stack.push(DirFrame {
                    dir: full,
                    entries: opened.entries.into_iter(),
                    pushed_ignore,
                });
            }
        }
        Ok(())
    }
}

/// List `root` depth first, siblings in byte order of their names. Stops with `truncated` at the first entry beyond
/// a bound; fails with `aborted` once `aborted()` is true. Entries that cannot be read are skipped.
pub fn list(root: &str, options: &Options, aborted: &dyn Fn() -> bool) -> Result<Listing, Failure> {
    if aborted() {
        return Err(Failure::new("aborted", "aborted"));
    }
    let metadata = fs::metadata(root).map_err(|error| Failure::io(&error, "scandir", root))?;
    if !metadata.is_dir() {
        return Err(Failure::new(
            "ENOTDIR",
            format!("ENOTDIR: not a directory, scandir '{root}'"),
        )
        .path(root));
    }
    let root_path = Path::new(root);
    let mut ctx = WalkCtx {
        root: root_path,
        options,
        aborted,
        started: Instant::now(),
        ignores: options.gitignore.then(|| IgnoreStack::new(root_path)),
        listing: Listing {
            payload: Vec::new(),
            count: 0,
            truncated: false,
        },
    };
    ctx.walk()?;
    Ok(ctx.listing)
}

pub fn run(json: &Value, aborted: &dyn Fn() -> bool) -> Result<(Value, Vec<u8>), Failure> {
    let root = json["path"]
        .as_str()
        .ok_or_else(|| Failure::new("EINVAL", "missing field path"))?;
    let listing = list(root, &Options::from_json(json)?, aborted)?;
    Ok((
        json!({ "count": listing.count, "truncated": listing.truncated }),
        listing.payload,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    struct Tree(std::path::PathBuf);

    impl Tree {
        fn new(files: &[&str]) -> Tree {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let root = std::env::temp_dir().join(format!(
                "pi-env-list-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            let tree = Tree(root);
            for file in files {
                tree.write(file, "");
            }
            tree
        }

        fn write(&self, path: &str, content: &str) {
            let path = self.0.join(path);
            if path.to_string_lossy().ends_with('/') {
                fs::create_dir_all(&path).unwrap();
                return;
            }
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, content).unwrap();
        }

        fn list(&self, options: Options) -> (Vec<String>, bool) {
            let listing = list(&self.0.to_string_lossy(), &options, &|| false).unwrap();
            let entries: Vec<String> = listing
                .payload
                .split(|byte| *byte == 0)
                .filter(|record| !record.is_empty())
                .map(|record| {
                    format!(
                        "{} {}",
                        record[0] as char,
                        String::from_utf8_lossy(&record[1..])
                    )
                })
                .collect();
            assert_eq!(entries.len() as u64, listing.count);
            (entries, listing.truncated)
        }
    }

    impl Drop for Tree {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn options() -> Options {
        Options::from_json(&json!({})).unwrap()
    }

    #[test]
    fn lists_files_and_directories_depth_first_in_name_order() {
        let tree = Tree::new(&[
            "b.txt",
            "a/z.txt",
            "a/b/c.txt",
            "empty/",
            ".hidden/x",
            "A.txt",
        ]);
        let (entries, truncated) = tree.list(options());
        assert_eq!(
            entries,
            [
                "d .hidden",
                "f .hidden/x",
                "f A.txt",
                "d a",
                "d a/b",
                "f a/b/c.txt",
                "f a/z.txt",
                "f b.txt",
                "d empty"
            ]
        );
        assert!(!truncated);
        let (entries, _) = tree.list(Options {
            hidden: false,
            ..options()
        });
        assert!(!entries.iter().any(|entry| entry.contains(".hidden")));
    }

    #[test]
    fn skips_what_git_ignores_only_in_work_trees() {
        let tree = Tree::new(&[
            "keep.txt",
            "out/x.js",
            "sub/keep.txt",
            "sub/drop.log",
            "node_modules/m/i.js",
        ]);
        tree.write(".gitignore", "out/\n*.log\n");
        tree.write("sub/.gitignore", "!keep.txt\n");
        // Not a work tree yet: everything is listed.
        let (entries, _) = tree.list(options());
        assert!(entries.contains(&"f out/x.js".to_string()));
        tree.write(".git/HEAD", "ref: refs/heads/main\n");
        tree.write(".git/info/exclude", "keep.txt\n");
        let (entries, _) = tree.list(Options {
            exclude: vec!["node_modules".into()],
            ..options()
        });
        assert_eq!(
            entries,
            [
                "f .gitignore",
                "d sub",
                "f sub/.gitignore",
                "f sub/keep.txt"
            ]
        );
        let (entries, _) = tree.list(Options {
            gitignore: false,
            ..options()
        });
        assert!(entries.contains(&"f out/x.js".to_string()));
        assert!(!entries.iter().any(|entry| entry.contains(".git/")));
        // A subdirectory of a work tree applies the rules of its parents.
        let sub = list(&tree.0.join("sub").to_string_lossy(), &options(), &|| false).unwrap();
        assert_eq!(sub.payload, b"f.gitignore\0fkeep.txt\0");
    }

    #[test]
    fn invalidates_cached_gitignore_when_file_changes() {
        let tree = Tree::new(&["keep.txt", "drop.pi_ig_a", "drop.pi_ig_b"]);
        tree.write(".git/HEAD", "ref: refs/heads/main\n");
        tree.write(".gitignore", "*.pi_ig_a\n");
        let (entries, _) = tree.list(options());
        assert!(entries.contains(&"f drop.pi_ig_b".to_string()));
        assert!(!entries.contains(&"f drop.pi_ig_a".to_string()));
        tree.write(".gitignore", "*.pi_ig_a\n*.pi_ig_b\n");
        let (entries, _) = tree.list(options());
        assert!(!entries.contains(&"f drop.pi_ig_b".to_string()));
        assert!(entries.contains(&"f keep.txt".to_string()));
    }

    #[cfg(unix)]
    #[test]
    fn lists_symbolic_links_without_following_them() {
        let tree = Tree::new(&["dir/inner.txt"]);
        std::os::unix::fs::symlink(tree.0.join("dir"), tree.0.join("link")).unwrap();
        std::os::unix::fs::symlink("missing", tree.0.join("dangling")).unwrap();
        std::os::unix::fs::symlink(&tree.0, tree.0.join("dir/loop")).unwrap();
        let (entries, _) = tree.list(options());
        assert_eq!(
            entries,
            [
                "l dangling",
                "d dir",
                "f dir/inner.txt",
                "l dir/loop",
                "l link"
            ]
        );
    }

    #[test]
    fn stops_at_bounds_with_truncated() {
        let tree = Tree::new(&["a", "b", "c"]);
        let (entries, truncated) = tree.list(Options {
            max_entries: 2,
            ..options()
        });
        assert_eq!((entries.len(), truncated), (2, true));
        let (entries, truncated) = tree.list(Options {
            max_entries: 3,
            ..options()
        });
        assert_eq!((entries.len(), truncated), (3, false));
        let (entries, truncated) = tree.list(Options {
            max_bytes: 6,
            ..options()
        });
        assert_eq!(
            (entries, truncated),
            (vec!["f a".to_string(), "f b".to_string()], true)
        );
        let (entries, truncated) = tree.list(Options {
            timeout: Duration::ZERO,
            ..options()
        });
        assert!(truncated && entries.is_empty());
    }

    #[test]
    fn fails_on_missing_roots_files_and_aborts() {
        let tree = Tree::new(&["file"]);
        let missing = list(
            &tree.0.join("missing").to_string_lossy(),
            &options(),
            &|| false,
        );
        assert_eq!(missing.err().unwrap().code, "ENOENT");
        let file = list(&tree.0.join("file").to_string_lossy(), &options(), &|| {
            false
        });
        assert_eq!(file.err().unwrap().code, "ENOTDIR");
        let aborted = list(&tree.0.to_string_lossy(), &options(), &|| true);
        assert_eq!(aborted.err().unwrap().code, "aborted");
        // Empty root aborted immediately before scanning.
        let empty = Tree::new(&["empty/"]);
        let aborted_empty = list(
            &empty.0.join("empty").to_string_lossy(),
            &options(),
            &|| true,
        );
        assert_eq!(aborted_empty.err().unwrap().code, "aborted");
        // Wide directory aborts during read_dir enumeration before finishing all entries.
        let wide = Tree::new(&[]);
        for i in 0..50 {
            wide.write(&format!("f{i}.txt"), "");
        }
        let calls = std::sync::atomic::AtomicUsize::new(0);
        let aborted_wide = list(&wide.0.to_string_lossy(), &options(), &|| {
            calls.fetch_add(1, Ordering::Relaxed) >= 5
        });
        assert_eq!(aborted_wide.err().unwrap().code, "aborted");
        assert!(calls.load(Ordering::Relaxed) < 20);
    }

    #[test]
    fn lists_deeply_nested_directories_iteratively() {
        let tree = Tree::new(&[]);
        let mut nested = tree.0.clone();
        let depth = 300;
        for _ in 0..depth {
            nested.push("a");
        }
        fs::create_dir_all(&nested).unwrap();
        fs::write(nested.join("leaf.txt"), "").unwrap();
        let listing = list(&tree.0.to_string_lossy(), &options(), &|| false).unwrap();
        assert_eq!(listing.count, depth as u64 + 1);
        assert!(!listing.truncated);
    }

    #[test]
    fn resolve_global_excludes_path_only_reads_core_section_last_wins() {
        let tree = Tree::new(&[]);
        let cfg = tree.0.join("gitconfig");
        let home = tree.0.join("home");
        fs::create_dir_all(&home).unwrap();
        let first = tree.0.join("first.ignore");
        let real = home.join("real.ignore");
        fs::write(
            &cfg,
            format!(
                "[other]\n\
                 excludesfile = {}\n\
                 [CORE]\n\
                 excludesfile = {}\n\
                 # excludesfile = {}\n\
                 excludesFile = ~/real.ignore # trailing comment\n\
                 [alias]\n\
                 excludesfile = {}\n",
                tree.0.join("wrong-other.ignore").display(),
                first.display(),
                tree.0.join("commented.ignore").display(),
                tree.0.join("wrong-alias.ignore").display(),
            ),
        )
        .unwrap();
        assert_eq!(
            resolve_global_excludes_path(std::slice::from_ref(&cfg), None, Some(home.as_os_str())),
            Some(real)
        );

        // An unrelated section alone must fall back to the default global excludes path.
        let other_only = tree.0.join("other-only");
        fs::write(
            &other_only,
            format!("[other]\nexcludesfile = {}\n", first.display()),
        )
        .unwrap();
        assert_eq!(
            resolve_global_excludes_path(&[other_only], None, Some(home.as_os_str())),
            Some(home.join(".config/git/ignore"))
        );

        // Verify FileStamp detects edits to the resolved [core] excludes file, not [other].
        let wrong_file = tree.0.join("wrong-other.ignore");
        let real_file = home.join("real.ignore");
        fs::write(&wrong_file, "*.wrong\n").unwrap();
        fs::write(&real_file, "*.pi_ig_a\n").unwrap();
        let initial_stamp = FileStamp::of(&real_file);
        fs::write(&real_file, "*.pi_ig_a\n*.pi_ig_b\n").unwrap();
        let updated_stamp = FileStamp::of(&real_file);
        assert_ne!(initial_stamp, updated_stamp);
        assert_eq!(
            resolve_global_excludes_path(&[cfg], None, Some(home.as_os_str())),
            Some(real_file)
        );
    }
}
