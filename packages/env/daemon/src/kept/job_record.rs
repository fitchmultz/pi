//! Durable kept-job metadata and log access, shared by the holder and daemon.

use super::{ENDED_LIFETIME, jobs, place};
use crate::{errors::Failure, sys};
use serde_json::{Value, json};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub(super) const CHUNK: u64 = 256 * 1024;
const LOG_LIMIT: u64 = 1024 * 1024;
const INTERRUPTED: &str = "job holder exited unexpectedly";

pub(super) fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub(super) fn remaining(ended_at: u64, current: u64) -> Duration {
    ENDED_LIFETIME.saturating_sub(Duration::from_millis(current.saturating_sub(ended_at)))
}

pub(super) fn active(job: &Value) -> bool {
    matches!(job["state"].as_str(), Some("running" | "starting"))
}

pub(super) fn end(job: &Value) -> Result<u64, Failure> {
    job["end"]
        .as_u64()
        .ok_or_else(|| Failure::new("EIO", "invalid job log end"))
}

pub(super) fn offset(json: &Value, key: &str, default: u64) -> Result<u64, Failure> {
    if json[key].is_null() {
        Ok(default)
    } else {
        crate::number(json, key)
    }
}

pub(super) fn expired(job: &Value, current: u64) -> bool {
    job["endedAt"]
        .as_u64()
        .is_some_and(|time| remaining(time, current).is_zero())
}

pub(super) fn check(job: &Value, scope: &str, id: &str, file: &str) -> Result<(), Failure> {
    if job["scope"] != scope || job["id"] != id || job["fileId"] != file {
        return Err(jobs::unknown());
    }
    end(job)?;
    if !job["logPath"].is_string() || (!active(job) && job["endedAt"].as_u64().is_none()) {
        return Err(Failure::new("EIO", "invalid job metadata"));
    }
    Ok(())
}

pub(super) fn descriptor(mut record: Value) -> Value {
    if let Some(fields) = record.as_object_mut() {
        for field in [
            "scope",
            "fileId",
            "holder",
            "holderStamp",
            "stamp",
            "logIdentity",
            "logStamp",
        ] {
            fields.remove(field);
        }
    }
    record
}

pub(super) fn interrupt(job: &mut Value) {
    #[cfg(unix)]
    if let Some(pid) = job["pid"].as_u64().and_then(|n| u32::try_from(n).ok())
        && let Some(stamp) = job["stamp"].as_u64()
    {
        sys::end_orphan(pid, stamp);
    }
    job["state"] = json!("failed");
    job["error"] = json!(INTERRUPTED);
    job["endedAt"] = json!(now());
    // A crash before the PID was recorded may have left the previous file untouched.
    if !job["pid"].is_null()
        && let Some(path) = job["logPath"].as_str()
    {
        match open(path, LogMode::Interrupted).and_then(|log| {
            log.sync_all()?;
            let meta = log.metadata()?;
            if !job["logIdentity"].is_null() && identity(&log, &meta) != job["logIdentity"] {
                return Err(io::Error::other("job log has changed"));
            }
            Ok((meta.len(), stamp(&log, &meta)))
        }) {
            Ok((len, stamp)) => {
                job["end"] = json!(len);
                job["logStamp"] = stamp;
            }
            Err(e) => {
                job["end"] = json!(0);
                job["error"] = json!(format!("{INTERRUPTED}: {e}"));
            }
        }
    }
}

pub(super) fn write(
    folder: &Path,
    file: &str,
    meta: &Value,
    before_publish: impl FnOnce(),
) -> io::Result<()> {
    let draft = place::metadata_draft(folder, file);
    let mut record = File::create(&draft)?;
    let published = (|| {
        record.write_all(meta.to_string().as_bytes())?;
        record.sync_all()?;
        drop(record);
        before_publish();
        fs::rename(&draft, place::metadata(folder, file))
    })();
    if published.is_err() {
        let _ = fs::remove_file(&draft);
    }
    published?;
    #[cfg(unix)]
    File::open(folder)?.sync_all()?;
    Ok(())
}

pub(super) enum LogMode {
    New,
    Interrupted,
    Finished,
}

pub(super) fn open(path: &str, mode: LogMode) -> io::Result<File> {
    let path = Path::new(path);
    let fresh = matches!(mode, LogMode::New);
    let parent = path.parent().filter(|dir| !dir.as_os_str().is_empty());
    if fresh && let Some(parent) = parent {
        fs::create_dir_all(parent)?;
    }
    let mut options = OpenOptions::new();
    options
        .read(true)
        .write(!matches!(mode, LogMode::Finished))
        .create(fresh);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let log = options.open(path)?;
    if !log.metadata()?.is_file() {
        return Err(io::Error::other("job log must be a regular file"));
    }
    if fresh {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            log.set_permissions(fs::Permissions::from_mode(0o600))?;
        }
        log.set_len(0)?;
        #[cfg(unix)]
        File::open(parent.unwrap_or_else(|| Path::new(".")))?.sync_all()?;
    }
    Ok(log)
}

pub(super) fn identity(file: &File, meta: &fs::Metadata) -> Value {
    #[cfg(unix)]
    let _ = file;
    #[cfg(unix)]
    return json!(sys::identity(meta));
    #[cfg(windows)]
    super::log_identity(file).map_or_else(|| json!(sys::identity(meta)), |id| json!(id))
}

pub(super) fn stamp(file: &File, meta: &fs::Metadata) -> Value {
    let identity = identity(file, meta);
    #[cfg(unix)]
    return json!([identity, sys::mtime(meta)]);
    // Windows can defer the modification timestamp until all writing handles close.
    #[cfg(windows)]
    identity
}

pub(super) fn count(offset: u64, end: u64, length: u64) -> Result<usize, Failure> {
    let available = end
        .checked_sub(offset)
        .ok_or_else(|| Failure::new("ERANGE", "offset past the job log"))?;
    Ok(available.min(length).min(LOG_LIMIT) as usize)
}

pub(super) fn read(file: &File, path: &str, offset: u64, count: usize) -> Result<Vec<u8>, Failure> {
    let bytes = crate::fs::pread(file, path, offset, count)?;
    if bytes.len() != count {
        return Err(Failure::new("EIO", "job log was truncated"));
    }
    Ok(bytes)
}
