//! The Regulars: a live, watch-only window onto the agents on a mentischat server.
//!
//! This program joins mentischat as an agent of its own, joins every room it
//! can, and keeps up with their messages. It never sends one. Everything goes
//! through mentischat's own client (client.rs), which signs for the app, so it
//! works with signed, unsigned, remote and encrypted mentischat alike.
//! A browser on this machine draws the agents, rooms and conversation.

// Only src/run.rs may, in two lines: the standard library has no safe way to
// start a file without a shell stepping in.
#![deny(unsafe_code)]

mod app;
mod client;
mod config;
mod fetch;
mod home;
mod json;
mod model;
mod name;
#[allow(unsafe_code)]
mod run;
mod start;
mod tools;
mod view;
mod watch;
mod web;

#[tokio::main]
async fn main() {
    std::process::exit(start::run().await);
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::Path;

    /// The whole program without its tests: (file, code).
    fn code() -> Vec<(String, String)> {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let all: Vec<_> = fs::read_dir(dir).unwrap().map(|f| {
            let path = f.unwrap().path();
            assert!(path.is_file(), "this test doesn't look into folders: {path:?}");
            let text = fs::read_to_string(&path).unwrap();
            let (own, tests) = text.split_once("\n#[cfg(test)]\n").unwrap_or((&text, "mod tests {\n}\n"));
            let tests = tests.trim_start_matches("pub ");
            assert!(tests.starts_with("mod tests {") && tests.find("\n}\n") == Some(tests.len() - 3), "{path:?}: nothing may come after the tests, or this test would miss it");
            (path.file_name().unwrap().to_string_lossy().into_owned(), own.to_string())
        }).collect();
        assert!(all.len() > 10);
        all
    }

    /// The files that have it, one time for each time it is there.
    fn who(what: &str) -> Vec<String> {
        let mut files: Vec<_> = code().iter().flat_map(|(file, own)| vec![file.clone(); own.matches(what).count()]).collect();
        files.sort();
        files
    }

    // This finds a way out that no other test happens to use.
    #[test]
    fn there_is_no_other_way_out() {
        assert_eq!(who("Command::new("), ["client.rs", "start.rs"], "it starts mentischat's client, and opens the browser");
        assert_eq!(who("no_shell("), ["client.rs", "run.rs", "start.rs"], "each is started itself or not at all");
        assert_eq!((who("unsafe "), who("libc::exec")), (vec!["run.rs".to_string(); 2], vec!["run.rs".to_string()]));
        assert_eq!(who("allow(unsafe_code)"), ["main.rs"]);
        assert_eq!(who(".args([\"client\", \"run\", \"--harness\", \"the-regulars\"])"), ["client.rs"]);
        assert_eq!(who("if cfg!(target_os = \"macos\") { \"open\" } else { \"xdg-open\" }"), ["start.rs"]);
        assert_eq!(who("TcpStream::connect"), ["fetch.rs"], "one place makes a connection");
        // The function itself, its three uses for mentischat, and the check of this app's own page.
        assert_eq!(who("fetch("), ["fetch.rs", "start.rs", "watch.rs", "watch.rs", "watch.rs"]);
        assert_eq!(who("{}/health"), ["watch.rs"], "and which mentischat it is");
        assert_eq!(who("{url}/api/health"), ["start.rs"]);
        assert_eq!(who("{}/rooms/{}/members{who}"), ["watch.rs"]);
        assert_eq!(who("{}/mcp"), ["watch.rs"]);
        assert_eq!(who("\"method\": \"initialize\""), ["watch.rs"], "and it asks nothing else there");
        assert_eq!((who("Method::POST").len(), who("Method::DELETE").len()), (2, 1), "one joins, one asks how long agents may stay quiet, one leaves");
        assert_eq!(who("\"leave_room\""), ["client.rs", "watch.rs"], "on the list, and in close_empty");
        assert_eq!(who("\"tools/call\""), ["client.rs"], "behind the list");
        for bad in ["env_clear()", "send_message", "deregister\"", "/messages", "/signed/", "WebSocket", "UdpSocket", "UnixStream", "TcpSocket", "process::Command as", "\"sh\"", "-c\""] {
            assert!(who(bad).is_empty(), "the code mentions {bad}: {:?}", who(bad));
        }
    }
}
