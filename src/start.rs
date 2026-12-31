//! Starting: one copy at a time, a free port, the browser. And stopping.

use std::io;
use std::process::{Child, Command, Stdio};
use std::time::Duration;

use hyper::Method;
use tokio::net::TcpListener;
use tokio::signal::unix::{signal, SignalKind};

use crate::app::App;
use crate::config::{self, Asked, Config, HELP};
use crate::fetch::fetch;
use crate::home::Home;
use crate::watch::Watcher;
use crate::{json, run, tools, web};

/// The exit code.
pub async fn run() -> i32 {
    let cfg = match config::from_process() {
        Ok(Asked::Help) => {
            println!("{HELP}");
            return 0;
        }
        Ok(Asked::Run(cfg)) => *cfg,
        Err(e) => {
            eprintln!("{e}\n\n{HELP}");
            return 2;
        }
    };
    let home = match Home::new(&cfg.watched.url) {
        Ok(home) => home,
        Err(e) => {
            eprintln!("Can't keep this app's files: {e}");
            return 1;
        }
    };
    let (Ok(mut int), Ok(mut term), Ok(mut hup)) = (signal(SignalKind::interrupt()), signal(SignalKind::terminate()), signal(SignalKind::hangup())) else {
        eprintln!("Can't listen for the signal to stop");
        return 1;
    };
    // Started a second time for the same mentischat: show the page that is already running.
    if let Some(url) = home.running() {
        if let Some(running) = this_app(&url, &cfg).await {
            return already_running(&url, &running, &cfg);
        }
    }
    let page_host = if ["0.0.0.0", "::"].contains(&cfg.host.as_str()) { "127.0.0.1".to_string() } else { cfg.host.clone() };
    let Some(first) = cfg.port else {
        eprintln!("Can't serve the page: the port must be a number from 0 to 65535");
        return 1;
    };
    let (mut port, mut tries) = (first, 0);
    let listener = loop {
        match TcpListener::bind((cfg.host.as_str(), port)).await {
            Ok(l) => break l,
            Err(e) if e.kind() == std::io::ErrorKind::AddrInUse => {
                let url = format!("http://{page_host}:{port}");
                if let Some(running) = this_app(&url, &cfg).await {
                    return already_running(&url, &running, &cfg);
                }
                // Another program has it: use the next one.
                port = if tries < 20 { port.checked_add(1).unwrap_or(0) } else { 0 };
                tries += 1;
            }
            Err(e) => {
                eprintln!("Can't serve the page: {e}");
                return 1;
            }
        }
    };
    let port = listener.local_addr().map_or(port, |a| a.port());
    let url = format!("http://{page_host}:{port}");
    home.set_running(&url);
    tools::log(format!("{} at {url}, watching {}", cfg.title, cfg.watched.label));
    let app = App::new(cfg, home);
    let page = tokio::spawn(web::serve(app.clone(), listener));
    let watcher = Watcher::new(app.clone());
    let mut watching = tokio::spawn(watcher.clone().run());
    open_page(&url, &app.cfg);
    let code = tokio::select! {
        _ = int.recv() => 0,
        _ = term.recv() => 0,
        _ = hup.recv() => 0,
        ended = page => {
            eprintln!("The page stopped: {ended:?}");
            1
        }
        // It may give up, and the page goes on to say why. But a page that looks
        // alive while nothing watches any more would be a lie.
        Err(e) = &mut watching => {
            eprintln!("Watching stopped: {e}");
            1
        }
    };
    if !watching.is_finished() {
        watching.abort();
        let _ = watching.await;
    }
    app.home.forget_running();
    watcher.stop().await;
    code
}

/// What a copy that is already running says about its page: whether it keeps
/// this computer's paths to itself. Older versions don't say, and theirs doesn't.
struct Running(Option<bool>);

/// Whether the page at `url` is this app, watching the same mentischat.
async fn this_app(url: &str, cfg: &Config) -> Option<Running> {
    let (_, text) = fetch(Method::GET, &format!("{url}/api/health"), None, None, Duration::from_millis(1500)).await.ok()?;
    let said = json::read(&text).ok()?;
    (said["app"] == "the-regulars" && said["server"] == cfg.watched.url.as_str()).then(|| Running(said["shared"].as_bool()))
}

/// Why the running copy can't stand in for the one asked for, if it can't.
fn differs(running: &Running, shared: bool) -> Option<&'static str> {
    match (running.0, shared) {
        (Some(false) | None, true) => Some("but its page may show where files are on this computer"),
        (Some(true), false) => Some("and it was started for other computers"),
        _ => None,
    }
}

fn already_running(url: &str, running: &Running, cfg: &Config) -> i32 {
    if let Some(why) = differs(running, cfg.shared) {
        eprintln!("{} is already running at {url}, {why}. Stop that one first, then start this again.", cfg.title);
        return 1;
    }
    tools::log(format!("{} is already watching {} at {url}", cfg.title, cfg.watched.label));
    open_page(url, cfg);
    0
}

fn open_page(url: &str, cfg: &Config) {
    if !cfg.open {
        return;
    }
    // No browser here: the address is in the log.
    let _ = browse(url, &tools::env("PATH").unwrap_or_default());
}

fn browse(url: &str, path: &str) -> io::Result<Child> {
    let name = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
    let program = run::on_path(name, path).ok_or(io::ErrorKind::NotFound)?;
    let mut command = Command::new(program);
    command.arg(url).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    run::no_shell(command)?.spawn()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::run::tests::Folder;

    #[test]
    fn a_running_copy_stands_in_only_for_one_that_shows_the_same() {
        for (runs, wanted, says) in [
            (Some(false), false, None),
            (Some(true), true, None),
            // An older one hides nothing, and nothing was to be hidden.
            (None, false, None),
            (Some(false), true, Some("may show")),
            (None, true, Some("may show")),
            (Some(true), false, Some("for other computers")),
        ] {
            let why = differs(&Running(runs), wanted);
            assert_eq!(why.is_some(), says.is_some(), "{runs:?} {wanted}: {why:?}");
            assert!(why.unwrap_or_default().contains(says.unwrap_or_default()), "{why:?}");
        }
    }

    #[test]
    fn the_browser_is_started_itself_or_not_at_all() {
        let (f, name) = (Folder::new(), if cfg!(target_os = "macos") { "open" } else { "xdg-open" });
        let (path, said) = (f.0.display().to_string(), f.0.join("said"));
        assert_eq!(browse("http://x", "").unwrap_err().kind(), io::ErrorKind::NotFound);
        assert_eq!(browse("http://x", &path).unwrap_err().kind(), io::ErrorKind::NotFound);
        let line = format!("echo \"$# $1\" > '{}'\n", said.display());
        f.file(name, line.as_bytes());
        assert!(browse("http://x", &path).is_err());
        assert!(!said.exists(), "a shell ran it");
        f.file(name, format!("#!/bin/sh\n{line}").as_bytes());
        // The first folder has none, and an empty one is not this folder.
        assert!(browse("http://x/?a b", &format!("::/nowhere:{path}")).unwrap().wait().unwrap().success());
        assert_eq!(std::fs::read_to_string(said).unwrap(), "1 http://x/?a b\n");
    }
}
