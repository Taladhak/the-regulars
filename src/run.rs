//! Starting another program, and only ever that program.
//!
//! When the system refuses a file because there is no program in it, the usual
//! ways of starting one (`posix_spawnp`, `execvp`) give the file to a shell
//! instead, which then does whatever is written in it. `execve` doesn't.

use std::collections::BTreeMap;
use std::ffi::{CString, OsString};
use std::io;
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::ptr::null_mut;
use std::sync::atomic::AtomicPtr;

use crate::tools;

/// What a program is started with, as the system wants it: each text, and a
/// list of where they are, with nothing at the end.
struct Texts {
    list: Vec<AtomicPtr<libc::c_char>>,
    /// `list` points into these.
    _held: Vec<CString>,
}

impl Texts {
    fn new(texts: impl Iterator<Item = OsString>) -> io::Result<Texts> {
        let held = texts.map(|t| Ok(CString::new(t.into_vec())?)).collect::<io::Result<Vec<_>>>()?;
        let list = held.iter().map(|t| t.as_ptr().cast_mut()).chain([null_mut()]).map(AtomicPtr::new).collect();
        Ok(Texts { list, _held: held })
    }

    /// An `AtomicPtr` is a pointer in memory. It is only used because it may be
    /// sent to another thread.
    fn as_ptr(&self) -> *const *const libc::c_char {
        self.list.as_ptr().cast()
    }
}

/// Makes `command` start its own file or fail. To be called last: what is
/// changed about its arguments or its environment afterwards has no effect. The
/// PATH is not looked at, so the program has to be a path: see `on_path`.
///
/// The program gets this one's environment with the changes made by `env` and
/// `env_remove`. A command doesn't tell whether `env_clear` was called on it, so
/// that must not be used here: it would have no effect.
pub fn no_shell(mut command: Command) -> io::Result<Command> {
    let mut env: BTreeMap<OsString, OsString> = std::env::vars_os().collect();
    for (name, value) in command.get_envs() {
        match value {
            Some(value) => env.insert(name.into(), value.into()),
            None => env.remove(name),
        };
    }
    let file = CString::new(command.get_program().as_bytes())?;
    let args = Texts::new([command.get_program()].into_iter().chain(command.get_args()).map(OsString::from))?;
    let env = Texts::new(env.into_iter().map(|(mut name, value)| {
        name.push("=");
        name.push(value);
        name
    }))?;
    let start = move || {
        // SAFETY: `file` and every text end with a zero, both lists end with a
        // null, and all of it was made before the fork and lives in this closure.
        unsafe { libc::execve(file.as_ptr(), args.as_ptr(), env.as_ptr()) };
        // Still here, so the system refused. The caller gets the reason, and
        // nothing else is tried.
        Err(io::Error::last_os_error())
    };
    // SAFETY: between fork and exec, `start` only calls execve and reads errno.
    // It allocates nothing and takes no lock.
    unsafe { command.pre_exec(start) };
    Ok(command)
}

/// The first program with this name in the folders of `path`, a PATH.
pub fn on_path(name: &str, path: &str) -> Option<PathBuf> {
    path.split(':').filter(|dir| !dir.is_empty()).map(|dir| Path::new(dir).join(name)).find(|file| tools::runnable(file))
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    pub struct Folder(pub PathBuf);
    impl Folder {
        pub fn new() -> Folder {
            let dir = std::env::temp_dir().join(format!("regulars-run-{}", uuid::Uuid::new_v4()));
            fs::create_dir(&dir).unwrap();
            Folder(dir)
        }
        pub fn file(&self, name: &str, content: &[u8]) -> PathBuf {
            let file = self.0.join(name);
            fs::write(&file, content).unwrap();
            fs::set_permissions(&file, fs::Permissions::from_mode(0o755)).unwrap();
            file
        }
    }
    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn a_file_without_a_program_is_refused_and_not_given_to_a_shell() {
        let f = Folder::new();
        let ran = f.0.join("ran");
        let line = format!("echo > '{}'\n", ran.display());
        // The last ones look like a program for this system, but only at the start.
        for (name, start) in [("text", &b""[..]), ("no-interpreter", b"#!\n"), ("only-spaces", b"#!  \n"), ("mach-o", b"\xcf\xfa\xed\xfe\n"), ("elf", b"\x7fELF\n")] {
            let file = f.file(name, &[start, line.as_bytes()].concat());
            for dir in [None, Some("/")] {
                let mut command = Command::new(&file);
                if let Some(dir) = dir {
                    command.current_dir(dir);
                }
                let e = no_shell(command).unwrap().output().map(|o| o.status).unwrap_err();
                assert!(e.raw_os_error().is_some(), "{name}: {e}");
                assert!(!ran.exists(), "{name}: a shell ran it");
            }
        }
        let nothing = no_shell(Command::new(f.file("empty", b""))).unwrap().output();
        assert!(nothing.is_err(), "{nothing:?}");
        // So that this test would notice: the usual way does run it.
        if cfg!(target_os = "macos") {
            Command::new(f.0.join("text")).output().unwrap();
            assert!(ran.exists());
        }
    }

    #[test]
    fn programs_and_scripts_start_as_usual() {
        let f = Folder::new();
        let script = f.file("script", b"#!/bin/sh\nprintf '%s|' \"$@\" \"$KEPT\" \"$HOME\" \"${USER-none}\"; pwd; exit 3\n");
        let mut command = Command::new(&script);
        command.args(["a b", "", "é"]).current_dir("/").env("KEPT", "x=y z").env("HOME", "/h").env_remove("USER");
        let out = no_shell(command).unwrap().output().unwrap();
        assert_eq!((String::from_utf8_lossy(&out.stdout).as_ref(), out.status.code()), ("a b||é|x=y z|/h|none|/\n", Some(3)));
        let found = f.file("found", b"#!/usr/bin/env sh\necho found\n");
        assert_eq!(no_shell(Command::new(found)).unwrap().output().unwrap().stdout, b"found\n");
        // A program, with everything else of this one's environment.
        let out = no_shell(Command::new("/usr/bin/env")).unwrap().output().unwrap();
        let path = format!("PATH={}", std::env::var("PATH").unwrap());
        assert!(String::from_utf8_lossy(&out.stdout).lines().any(|l| l == path));
        let gone = no_shell(Command::new(f.0.join("gone"))).unwrap().output().unwrap_err();
        assert_eq!(gone.kind(), io::ErrorKind::NotFound);
        assert_eq!(no_shell(Command::new("a\0b")).and_then(|mut c| c.output()).unwrap_err().kind(), io::ErrorKind::InvalidInput);
    }
}
