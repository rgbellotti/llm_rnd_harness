//! Bounded reads of regular files for approval previews and image input.
//!
//! A model names the path, so the read itself must not trust the file type.
//! The preflight uses `symlink_metadata` and the open uses `O_NONBLOCK` plus
//! `O_NOFOLLOW` on Unix; the opened descriptor is then checked with `fstat`.
//! This keeps a FIFO from blocking the caller, a character device such as
//! `/dev/zero` from being read, a symlink from being followed at the final
//! path component, and an oversized file from being buffered. The read is
//! still capped at `max_bytes + 1` so a file that grows after the metadata
//! check cannot turn into an unbounded allocation.

use std::io::Read;
use std::path::Path;

#[derive(Debug)]
pub(crate) struct RegularFile {
    pub(crate) bytes: Vec<u8>,
    /// Permission bits (without setuid/setgid/sticky) on Unix. The caller
    /// preserves these when replacing an existing file.
    pub(crate) mode: u32,
}

/// Resolve an existing path to its canonical target. A missing path is
/// returned unchanged so callers can still create it. A symlink to an
/// existing file therefore reads/writes the referent (the caller can show
/// the canonical path), while a dangling symlink stays a symlink and is
/// refused by [`read_regular_file`].
pub(crate) fn resolve_existing(path: &Path) -> Result<std::path::PathBuf, String> {
    match std::fs::canonicalize(path) {
        Ok(resolved) => Ok(resolved),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(path.to_path_buf()),
        Err(error) => Err(format!("could not resolve {}: {error}", path.display())),
    }
}

/// Read at most `max_bytes` from a regular file.
///
/// `Ok(None)` means the path does not exist. A symlink, non-regular file,
/// oversized file, or read failure is an error and no bytes are returned.
pub(crate) fn read_regular_file(
    path: &Path,
    max_bytes: usize,
) -> Result<Option<RegularFile>, String> {
    let link_meta = match std::fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("could not inspect it: {error}")),
    };
    if link_meta.file_type().is_symlink() {
        return Err("is a symlink; use the path it points to instead".to_string());
    }
    if !link_meta.is_file() {
        return Err("is not a regular file".to_string());
    }
    if link_meta.len() > max_bytes as u64 {
        return Err(format!(
            "is {} bytes, above the {max_bytes} byte limit",
            link_meta.len()
        ));
    }

    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // O_NONBLOCK makes a FIFO open return immediately; fstat below then
        // rejects it. O_NOFOLLOW closes the final-component symlink race.
        options.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW);
    }
    let file = options
        .open(path)
        .map_err(|error| format!("could not open it: {error}"))?;
    let meta = file
        .metadata()
        .map_err(|error| format!("could not inspect the opened file: {error}"))?;
    if !meta.is_file() {
        return Err("is not a regular file".to_string());
    }
    if meta.len() > max_bytes as u64 {
        return Err(format!(
            "is {} bytes, above the {max_bytes} byte limit",
            meta.len()
        ));
    }

    let mut bytes = Vec::with_capacity(meta.len() as usize);
    let read = file
        .take(max_bytes.saturating_add(1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("could not read it: {error}"))?;
    if read > max_bytes {
        return Err(format!(
            "grew past the {max_bytes} byte limit while being read"
        ));
    }
    #[cfg(unix)]
    let mode = {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o777
    };
    #[cfg(not(unix))]
    let mode = 0o600;
    Ok(Some(RegularFile { bytes, mode }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::mpsc;
    use std::time::Duration;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "secure-fs-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn with_timeout<T: Send + 'static>(
        f: impl FnOnce() -> T + Send + 'static,
    ) -> Result<T, String> {
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            let _ = tx.send(f());
        });
        rx.recv_timeout(Duration::from_secs(2))
            .map_err(|_| "operation blocked".to_string())
    }

    #[cfg(unix)]
    fn make_fifo(path: &Path) {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        let c = CString::new(path.as_os_str().as_bytes()).unwrap();
        let rc = unsafe { libc::mkfifo(c.as_ptr(), 0o600) };
        assert_eq!(rc, 0, "mkfifo: {}", std::io::Error::last_os_error());
    }

    #[test]
    fn reads_a_regular_file_and_reports_its_mode() {
        let dir = temp_dir("regular");
        let path = dir.join("file.txt");
        std::fs::write(&path, b"hello").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o640)).unwrap();
        }
        let read = read_regular_file(&path, 1024).unwrap().unwrap();
        assert_eq!(read.bytes, b"hello");
        #[cfg(unix)]
        assert_eq!(read.mode, 0o640);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_missing_file_is_none() {
        let dir = temp_dir("missing");
        assert!(
            read_regular_file(&dir.join("absent"), 16)
                .unwrap()
                .is_none()
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn oversized_files_are_rejected_before_reading() {
        let dir = temp_dir("oversized");
        let path = dir.join("sparse.bin");
        let file = std::fs::File::create(&path).unwrap();
        file.set_len(4097).unwrap();
        let error = read_regular_file(&path, 4096).unwrap_err();
        assert!(error.contains("above the 4096 byte limit"), "{error}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn dev_zero_is_rejected_without_being_read() {
        let path = Path::new("/dev/zero");
        if !path.exists() {
            return;
        }
        let error = read_regular_file(path, 4096).unwrap_err();
        assert!(error.contains("not a regular file"), "{error}");
    }

    #[cfg(unix)]
    #[test]
    fn a_fifo_does_not_block_the_read() {
        let dir = temp_dir("fifo");
        let path = dir.join("pipe");
        make_fifo(&path);
        let error = with_timeout(move || read_regular_file(&path, 4096))
            .expect("fifo read blocked")
            .unwrap_err();
        assert!(error.contains("not a regular file"), "{error}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn a_final_component_symlink_is_refused() {
        use std::os::unix::fs::symlink;
        let dir = temp_dir("symlink");
        let real = dir.join("real.txt");
        let link = dir.join("link.txt");
        std::fs::write(&real, b"secret").unwrap();
        symlink(&real, &link).unwrap();
        let error = read_regular_file(&link, 1024).unwrap_err();
        assert!(error.contains("symlink"), "{error}");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
