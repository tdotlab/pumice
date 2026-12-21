//! Descriptor-relative filesystem primitives (Linux).
//!
//! Why this module exists: the v1.0 audit flagged the vault write path as a
//! check-then-act pair. Every check (`symlink_metadata`, `canonicalize`,
//! `starts_with(root)`, version hash) looked at a path, and then a later,
//! separate syscall (`open`, `rename`, `remove_file`) resolved that same path
//! again. Between the two the kernel re-walked the components, so a directory
//! or leaf swapped for a symlink in that window was followed on the second
//! walk: a save could land outside the vault, and a version check could be
//! defeated by a concurrent writer.
//!
//! This module removes the re-walk:
//!
//! * `Dir` pins a directory with `O_PATH | O_DIRECTORY | O_NOFOLLOW`. While the
//!   descriptor is open it refers to one inode, no matter what happens to the
//!   path that was used to reach it.
//! * `Dir::resolve_dir` walks the relative path one component at a time with
//!   `openat(.., O_PATH | O_DIRECTORY | O_NOFOLLOW)`. A symlink component
//!   fails with `ELOOP` (mapped to `SECURITY`), so a path escape has to be a
//!   *real* directory that is already inside the vault.
//! * `Dir::open_file`, `create_temp`, `unlink` and `rename` are all relative to
//!   a pinned descriptor (`openat`/`unlinkat`/`renameat2`), so they cannot be
//!   redirected by swapping an ancestor directory.
//! * `Dir::stat` uses `fstatat(AT_SYMLINK_NOFOLLOW)` and `Ident` captures the
//!   inode plus size/mtime/ctime, which is what lets the write path prove that
//!   the file it is about to replace is the exact version it hashed.
//!
//! Everything below is `target_os = "linux"` only. Other platforms keep the
//! portable path-based implementation and its documented check-then-act race
//! (see `notes.rs`).

#![cfg(target_os = "linux")]

use std::ffi::{CString, OsStr, OsString};
use std::fs::File;
use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::ffi::OsStrExt;
use std::path::{Component, Path, PathBuf};

fn cstr(value: &OsStr) -> io::Result<CString> {
    CString::new(value.as_bytes()).map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))
}

fn check(rc: libc::c_int) -> io::Result<libc::c_int> {
    if rc < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(rc)
    }
}

/// Rejects a descriptor that is not a real directory.
///
/// `O_PATH | O_NOFOLLOW` opens a symlink *itself* instead of failing, so the
/// type has to be checked explicitly. Reporting `ELOOP` keeps the "a symlink in
/// the middle of a path is `SECURITY`" contract that the path-based code had.
fn require_directory(fd: &OwnedFd) -> io::Result<()> {
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    check(unsafe { libc::fstat(fd.as_raw_fd(), &mut st) })?;
    if is_symlink(&st) {
        return Err(io::Error::from_raw_os_error(libc::ELOOP));
    }
    if !is_dir(&st) {
        return Err(io::Error::from_raw_os_error(libc::ENOTDIR));
    }
    Ok(())
}

/// True when the kernel/filesystem does not implement the atomic flag used.
///
/// `ENOSYS` is an old kernel, `EINVAL` an old filesystem, `EOPNOTSUPP` a
/// filesystem that knows the syscall but refuses the flag (some network
/// filesystems and overlay configurations).
pub(crate) fn unsupported(err: &io::Error) -> bool {
    matches!(
        err.raw_os_error(),
        Some(libc::ENOSYS) | Some(libc::EINVAL) | Some(libc::EOPNOTSUPP)
    )
}

/// Identity snapshot of one file version.
///
/// `ino`/`dev` identify the *inode*; size and the mtime/ctime pair detect an
/// in-place rewrite that keeps the same inode (the `>file` style of edit that
/// atomic-save UIs must still treat as an external change).
#[derive(Clone, Copy, Debug)]
pub(crate) struct Ident {
    pub dev: u64,
    pub ino: u64,
    pub size: u64,
    mtime: (i64, i64),
}

impl Ident {
    pub(crate) fn of(st: &libc::stat) -> Ident {
        Ident {
            dev: st.st_dev as u64,
            ino: st.st_ino as u64,
            size: st.st_size as u64,
            mtime: (st.st_mtime as i64, st.st_mtime_nsec as i64),
        }
    }

    /// Same inode and unchanged size/mtime: byte-comparable version.
    ///
    /// `ctime` is deliberately **not** compared: a rename (including the
    /// `RENAME_EXCHANGE` this module relies on) is itself a ctime change, so
    /// including it would make every successful exchange look like a concurrent
    /// write. An in-place rewrite still changes `size` and/or `mtime`, and a
    /// replace-the-file rewrite changes `ino`.
    pub(crate) fn same_version(&self, other: &Ident) -> bool {
        self.dev == other.dev
            && self.ino == other.ino
            && self.size == other.size
            && self.mtime == other.mtime
    }

    /// Same inode, ignoring timestamps. Used to prove the replaced inode is
    /// the one we hashed before we delete it.
    pub(crate) fn same_inode(&self, other: &Ident) -> bool {
        self.dev == other.dev && self.ino == other.ino
    }

    /// Millisecond timestamp of the version, matching `vault::mtime`.
    pub(crate) fn mtime_ms(&self) -> f64 {
        micros_to_ms(self.mtime)
    }
}

fn micros_to_ms((secs, nanos): (i64, i64)) -> f64 {
    secs as f64 * 1000.0 + nanos as f64 / 1_000_000.0
}

/// `fstat` of an open file, so the caller can snapshot the exact inode it has
/// a descriptor for (not "whatever the path now points at").
pub(crate) fn fstat(file: &File) -> io::Result<libc::stat> {
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    check(unsafe { libc::fstat(file.as_raw_fd(), &mut st) })?;
    Ok(st)
}

/// Millisecond timestamp of a `stat`, matching `vault::mtime`.
pub(crate) fn stat_mtime_ms(st: &libc::stat) -> f64 {
    micros_to_ms((st.st_mtime as i64, st.st_mtime_nsec as i64))
}

pub(crate) fn is_dir(st: &libc::stat) -> bool {
    (st.st_mode as libc::mode_t) & libc::S_IFMT == libc::S_IFDIR
}

pub(crate) fn is_symlink(st: &libc::stat) -> bool {
    (st.st_mode as libc::mode_t) & libc::S_IFMT == libc::S_IFLNK
}

pub(crate) fn is_file(st: &libc::stat) -> bool {
    (st.st_mode as libc::mode_t) & libc::S_IFMT == libc::S_IFREG
}

#[cfg(test)]
thread_local! {
    /// Makes this thread's exchanges fail the way an old filesystem would.
    pub(crate) static REFUSE_EXCHANGE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// A pinned directory descriptor inside the vault.
///
/// The descriptor never follows symlinks when it is created and is only ever
/// used as the `dirfd` of `*at` syscalls, so the operations performed through
/// it cannot be redirected after the fact.
#[derive(Debug)]
pub(crate) struct Dir {
    fd: OwnedFd,
    /// Path used for diagnostics and best-effort `fsync`; never used to act.
    pub path: PathBuf,
}

impl Dir {
    /// Pins an already-canonicalized directory (the vault root).
    pub(crate) fn open_root(path: &Path) -> io::Result<Dir> {
        let c = cstr(path.as_os_str())?;
        let fd = unsafe {
            libc::open(
                c.as_ptr(),
                libc::O_PATH | libc::O_DIRECTORY | libc::O_CLOEXEC | libc::O_NOFOLLOW,
            )
        };
        check(fd)?;
        let fd = unsafe { OwnedFd::from_raw_fd(fd) };
        require_directory(&fd)?;
        Ok(Dir {
            fd,
            path: path.to_path_buf(),
        })
    }

    pub(crate) fn raw(&self) -> RawFd {
        self.fd.as_raw_fd()
    }

    fn clone_handle(&self) -> io::Result<Dir> {
        let fd = check(unsafe { libc::fcntl(self.raw(), libc::F_DUPFD_CLOEXEC, 0 as libc::c_int) })?;
        Ok(Dir {
            fd: unsafe { OwnedFd::from_raw_fd(fd) },
            path: self.path.clone(),
        })
    }

    /// Resolves a normalized relative directory path beneath `self`.
    ///
    /// Component-by-component `openat` with `O_NOFOLLOW`: a symlink anywhere in
    /// the path is `ELOOP` (surfaces as `SECURITY`) instead of being followed.
    pub(crate) fn resolve_dir(&self, relative: &Path) -> io::Result<Dir> {
        let mut current = self.clone_handle()?;
        for component in relative.components() {
            match component {
                Component::CurDir => {}
                Component::Normal(name) => current = current.child(name)?,
                // `resolve`/`reject_parent_components` already refuse these;
                // keep the descriptor version defensive rather than surprising.
                _ => return Err(io::Error::from(io::ErrorKind::InvalidInput)),
            }
        }
        Ok(current)
    }

    fn child(&self, name: &OsStr) -> io::Result<Dir> {
        let c = cstr(name)?;
        let fd = unsafe {
            libc::openat(
                self.raw(),
                c.as_ptr(),
                libc::O_PATH | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            )
        };
        if fd < 0 {
            let err = io::Error::last_os_error();
            // `O_DIRECTORY` reports a symlink component as `ENOTDIR`; a
            // symlink in the path must stay `SECURITY` (ELOOP), not degrade
            // into a benign "missing directory".
            if matches!(err.raw_os_error(), Some(libc::ENOTDIR) | Some(libc::ELOOP)) {
                if let Ok(st) = self.stat(name) {
                    if is_symlink(&st) {
                        return Err(io::Error::from_raw_os_error(libc::ELOOP));
                    }
                }
            }
            return Err(err);
        }
        let fd = unsafe { OwnedFd::from_raw_fd(fd) };
        require_directory(&fd)?;
        Ok(Dir {
            fd,
            path: self.path.join(name),
        })
    }

    /// `fstatat(AT_SYMLINK_NOFOLLOW)` for one entry of this directory.
    pub(crate) fn stat(&self, name: &OsStr) -> io::Result<libc::stat> {
        let c = cstr(name)?;
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        check(unsafe {
            libc::fstatat(
                self.raw(),
                c.as_ptr(),
                &mut st,
                libc::AT_SYMLINK_NOFOLLOW,
            )
        })?;
        Ok(st)
    }

    /// Opens an entry of this directory without following a final symlink.
    ///
    /// `O_NONBLOCK` keeps a FIFO/device swap from blocking the caller before
    /// the `fstat` type check rejects it.
    pub(crate) fn open_file(&self, name: &OsStr) -> io::Result<File> {
        let c = cstr(name)?;
        let fd = unsafe {
            libc::openat(
                self.raw(),
                c.as_ptr(),
                libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC,
            )
        };
        check(fd)?;
        Ok(unsafe { File::from_raw_fd(fd) })
    }

    /// Creates a new file that must not already exist.
    pub(crate) fn create_excl(&self, name: &OsStr, mode: u32) -> io::Result<File> {
        let c = cstr(name)?;
        let fd = unsafe {
            libc::openat(
                self.raw(),
                c.as_ptr(),
                libc::O_WRONLY
                    | libc::O_CREAT
                    | libc::O_EXCL
                    | libc::O_NOFOLLOW
                    | libc::O_CLOEXEC,
                mode as libc::mode_t,
            )
        };
        check(fd)?;
        Ok(unsafe { File::from_raw_fd(fd) })
    }

    pub(crate) fn unlink(&self, name: &OsStr) -> io::Result<()> {
        let c = cstr(name)?;
        check(unsafe { libc::unlinkat(self.raw(), c.as_ptr(), 0) })?;
        Ok(())
    }

    /// `renameat2` between two pinned directories.
    pub(crate) fn rename(
        &self,
        from: &OsStr,
        to_dir: &Dir,
        to: &OsStr,
        flags: libc::c_uint,
    ) -> io::Result<()> {
        #[cfg(test)]
        if flags == libc::RENAME_EXCHANGE && REFUSE_EXCHANGE.with(|flag| flag.get()) {
            return Err(io::Error::from_raw_os_error(libc::EINVAL));
        }
        let from_c = cstr(from)?;
        let to_c = cstr(to)?;
        check(unsafe {
            libc::renameat2(
                self.raw(),
                from_c.as_ptr(),
                to_dir.raw(),
                to_c.as_ptr(),
                flags,
            )
        })?;
        Ok(())
    }

    /// Plain `renameat` (the fallback when a flags-aware rename is missing).
    pub(crate) fn rename_plain(&self, from: &OsStr, to_dir: &Dir, to: &OsStr) -> io::Result<()> {
        let from_c = cstr(from)?;
        let to_c = cstr(to)?;
        check(unsafe { libc::renameat(self.raw(), from_c.as_ptr(), to_dir.raw(), to_c.as_ptr()) })?;
        Ok(())
    }

    /// Best-effort directory `fsync` so a rename/unlink survives a crash.
    pub(crate) fn sync(&self) {
        let dot = b".\0";
        let fd = unsafe {
            libc::openat(
                self.raw(),
                dot.as_ptr() as *const libc::c_char,
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC | libc::O_NOFOLLOW,
            )
        };
        if fd < 0 {
            return;
        }
        let file = unsafe { File::from_raw_fd(fd) };
        let _ = file.sync_all();
    }
}

/// Creates a uniquely named temp file next to the target and returns it with
/// its name so the caller can publish or clean it up by descriptor.
pub(crate) fn create_temp(dir: &Dir, mode: u32) -> io::Result<(File, OsString)> {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    let base = nanos ^ ((std::process::id() as u64) << 32);
    for attempt in 0..32u64 {
        let serial = COUNTER.fetch_add(1, Ordering::Relaxed);
        let name = OsString::from(format!(
            ".pumice-{:x}-{:x}.tmp",
            base.wrapping_add(attempt),
            serial
        ));
        match dir.create_excl(&name, mode) {
            Ok(file) => return Ok((file, name)),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        }
    }
    Err(io::Error::from(io::ErrorKind::AlreadyExists))
}

/// Publishes `from` under the new name `to` without ever clobbering.
///
/// `linkat` is atomic and fails with `EEXIST` when `to` is taken, which makes
/// the no-clobber fallback safe even on kernels/filesystems without
/// `renameat2(RENAME_NOREPLACE)`.
pub(crate) fn link_noclobber(dir: &Dir, from: &OsStr, to: &OsStr) -> io::Result<()> {
    let from_c = cstr(from)?;
    let to_c = cstr(to)?;
    check(unsafe { libc::linkat(dir.raw(), from_c.as_ptr(), dir.raw(), to_c.as_ptr(), 0) })?;
    Ok(())
}
