//! Which server the app watches, and what it remembers about it between runs:
//! its name there, its key (written by mentischat's client), and where this
//! app's page is served. Each server has its own folder, readable only by you:
//!
//!   ~/.the-regulars/<server>/name.json      the app's name on that server
//!   ~/.the-regulars/<server>/keys/          the client's keys
//!   ~/.the-regulars/<server>/life.json      which message is the newest in each room, and which came late
//!   ~/.the-regulars/<server>/running.json   the page of a running copy
//!
//! Version 2 of this app, the one for Node, wrote the same files and can read these.

use std::fs;
use std::io::{self, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Component, Path, PathBuf};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use url::Url;

use crate::{json, tools};

#[derive(Debug, Clone, PartialEq)]
pub struct Watched {
    pub url: String,
    pub label: String,
    /// On this computer, where a plain request may join and leave rooms.
    pub plain_joins: bool,
    /// How mentischat's client is told which server to use.
    pub args: Vec<String>,
}

fn loopback(host: &str) -> bool {
    let four: Vec<_> = host.split('.').collect();
    host == "localhost" || host == "[::1]" || (four.len() == 4 && four[0] == "127" && four.iter().all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit())))
}

/// `127.0.0.1:9480`, `chat.example.com:9481` or a full address.
pub fn parse_server(text: &str, ca_file: Option<&str>) -> Result<Watched, String> {
    let wrong = || format!("\"{text}\" is not a server address. Use one like https://chat.example.com:9481.");
    let bare = !text.split_once("://").is_some_and(|(scheme, _)| !scheme.is_empty() && scheme.bytes().all(|b| b.is_ascii_alphabetic()));
    let mut url = Url::parse(&if bare { format!("https://{text}") } else { text.to_string() }).map_err(|_| wrong())?;
    if bare && loopback(url.host_str().unwrap_or("")) {
        url = Url::parse(&format!("http://{text}")).map_err(|_| wrong())?;
    }
    let host = url.host_str().unwrap_or("").to_string();
    let with_port = url.port().map_or(host.clone(), |p| format!("{host}:{p}"));
    match url.scheme() {
        "http" if !loopback(&host) => Err(format!("A mentischat server on another machine needs a secure address. Use https://{with_port}.")),
        "http" => {
            let address = format!("{}:{}", if host == "localhost" { "127.0.0.1" } else { &host }, url.port().unwrap_or(9480));
            Ok(Watched { url: format!("http://{address}"), label: address.clone(), plain_joins: true, args: vec!["--addr".into(), address] })
        }
        "https" => {
            let origin = format!("https://{with_port}");
            let mut args = vec!["--server".into(), origin.clone()];
            if let Some(file) = ca_file {
                args.extend(["--ca-file".into(), resolve(file).to_string_lossy().into_owned()]);
            }
            Ok(Watched { url: origin, label: with_port, plain_joins: false, args })
        }
        _ => Err(wrong()),
    }
}

/// The full path of a file, without `.` and `..`.
pub fn resolve(file: &str) -> PathBuf {
    let mut out = PathBuf::new();
    for part in std::env::current_dir().unwrap_or_else(|_| "/".into()).join(file).components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => { out.pop(); }
            other => out.push(other),
        }
    }
    out
}

pub struct Home {
    pub dir: PathBuf,
    pub key_dir: PathBuf,
}

impl Home {
    /// In `REGULARS_HOME`, or `~/.the-regulars`.
    pub fn new(server_url: &str) -> io::Result<Home> {
        Home::at(server_url, &tools::env("REGULARS_HOME").map_or_else(|| tools::home_dir().join(".the-regulars"), PathBuf::from))
    }

    pub fn at(server_url: &str, root: &Path) -> io::Result<Home> {
        let mut readable = String::new();
        for c in server_url.split_once("://").map_or(server_url, |(_, rest)| rest).chars() {
            if c.is_ascii_alphanumeric() || c == '.' || c == '-' {
                readable.push(c);
            } else if !readable.ends_with('_') {
                readable.push('_');
            }
        }
        let hash: String = Sha256::digest(server_url.as_bytes()).iter().take(4).map(|b| format!("{b:02x}")).collect();
        let dir = root.join(format!("{readable}-{hash}"));
        let key_dir = dir.join("keys");
        for d in [root, &dir, &key_dir] {
            fs::create_dir_all(d)?;
            fs::set_permissions(d, fs::Permissions::from_mode(0o700))?;
        }
        Ok(Home { dir, key_dir })
    }

    fn read(&self, file: &str) -> Value {
        fs::read_to_string(self.dir.join(file)).ok().and_then(|t| json::read(&t).ok()).unwrap_or(Value::Null)
    }

    fn write(&self, file: &str, value: &Value) {
        let part = self.dir.join(format!("{file}.{}", std::process::id()));
        let done = fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(&part)
            .and_then(|mut f| f.write_all(format!("{value}\n").as_bytes()))
            .and_then(|()| fs::rename(&part, self.dir.join(file)));
        // The page goes on without its memory: a full disk must not end it.
        if let Err(e) = done {
            tools::log(format!("could not save {file}: {e}"));
        }
    }

    pub fn name(&self) -> Option<String> {
        self.read("name.json")["name"].as_str().filter(|n| !n.is_empty()).map(String::from)
    }
    pub fn set_name(&self, name: &str) {
        self.write("name.json", &json!({ "name": name }));
    }

    /// Where mentischat's client saves the identity of each mentischat it knows.
    /// There is one key folder for each server, so this has one line at most.
    pub fn known_homes(&self) -> PathBuf {
        self.key_dir.join(".harness/the-regulars/known_homes")
    }
    pub fn identities(&self) -> Option<String> {
        fs::read_to_string(self.known_homes()).ok().filter(|t| !t.trim().is_empty())
    }

    /// `{ life, came, marks, late }`, or null when there is none that can be used.
    pub fn life(&self) -> Value {
        let l = self.read("life.json");
        if l["life"].is_string() && l["marks"].is_object() && l["late"].is_object() { l } else { Value::Null }
    }
    pub fn set_life(&self, life: &Value) {
        self.write("life.json", life);
    }

    /// The page of a copy that is running, or was.
    pub fn running(&self) -> Option<String> {
        self.read("running.json")["url"].as_str().map(String::from)
    }
    pub fn set_running(&self, url: &str) {
        self.write("running.json", &json!({ "url": url, "pid": std::process::id() }));
    }
    pub fn forget_running(&self) {
        if self.read("running.json")["pid"].as_u64() == Some(std::process::id().into()) {
            let _ = fs::remove_file(self.dir.join("running.json"));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn addresses() {
        let ok = |t: &str| { let w = parse_server(t, None).unwrap(); (w.url, w.label, w.plain_joins) };
        let local = ("http://127.0.0.1:9480".to_string(), "127.0.0.1:9480".to_string(), true);
        for same in ["127.0.0.1:9480", "localhost:9480", "localhost", "http://127.0.0.1", "HTTP://localhost:9480/x"] {
            assert_eq!(ok(same), local, "{same}");
        }
        assert_eq!(ok("[::1]:9481").0, "http://[::1]:9481");
        assert_eq!(ok("chat.example.com:9481"), ("https://chat.example.com:9481".into(), "chat.example.com:9481".into(), false));
        assert_eq!(ok("https://Chat.example.com:443/").0, "https://chat.example.com");
        for (given, args) in [
            ("localhost:9480", ["--addr", "127.0.0.1:9480"]),
            ("http://127.0.0.1", ["--addr", "127.0.0.1:9480"]),
            ("chat.example.com:9481", ["--server", "https://chat.example.com:9481"]),
            ("https://chat.example.com/", ["--server", "https://chat.example.com"]),
        ] {
            assert_eq!(parse_server(given, None).unwrap().args, args, "{given}");
        }
        for bad in ["", "ftp://x", "https://", "a b", "not a server"] {
            assert_eq!(parse_server(bad, None).unwrap_err(), format!("\"{bad}\" is not a server address. Use one like https://chat.example.com:9481."));
        }
        for (open, safe) in [("http://chat.example.com", "https://chat.example.com"), ("http://chat.example.com:9481", "https://chat.example.com:9481")] {
            assert_eq!(parse_server(open, None).unwrap_err(), format!("A mentischat server on another machine needs a secure address. Use {safe}."));
        }
        assert_eq!(parse_server("https://x", Some("/a/../b/./c.pem")).unwrap().args, ["--server", "https://x", "--ca-file", "/b/c.pem"]);
    }

    #[test]
    fn the_same_folder_and_files_as_the_node_version() {
        let root = std::env::temp_dir().join(format!("regulars-home-{}", uuid::Uuid::new_v4()));
        let h = Home::at("http://127.0.0.1:9480", &root).unwrap();
        // node: createHash('sha256').update('http://127.0.0.1:9480').digest('hex').slice(0, 8)
        assert_eq!(h.dir.file_name().unwrap().to_str().unwrap(), "127.0.0.1_9480-c73ab13b");
        assert_eq!((h.name(), h.life(), h.running()), (None, Value::Null, None));
        h.set_name("Viewer");
        h.set_running("http://127.0.0.1:1");
        h.set_life(&json!({ "life": "x", "came": 1, "marks": {}, "late": {} }));
        assert_eq!((h.name().as_deref(), h.running().as_deref(), &h.life()["life"]), (Some("Viewer"), Some("http://127.0.0.1:1"), &json!("x")));
        for (path, mode) in [(root.clone(), 0o700), (h.dir.clone(), 0o700), (h.key_dir.clone(), 0o700), (h.dir.join("name.json"), 0o600), (h.dir.join("life.json"), 0o600)] {
            assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, mode, "{path:?}");
        }
        h.forget_running();
        assert_eq!(h.running(), None);
        h.set_life(&json!({ "life": "x" }));
        assert_eq!(h.life(), Value::Null, "half of one is of no use");
        fs::remove_dir_all(root).unwrap();
    }
}
