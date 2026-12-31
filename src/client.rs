//! The app's only way to talk to mentischat: mentischat's own client
//! (`mentischat client run`), started as a child process. The client keeps the
//! app's key and signs for it; this program never sees the key.
//!
//! Watch-only is enforced here: `ask` refuses every tool that is not on the
//! list below before anything reaches the client. Sending, inviting and
//! leaving the roster are not on it. Leaving a room is, for one case: closing
//! a room that its agents have left.

// A `Trouble` carries mentischat's whole answer. There are few of them.
#![allow(clippy::result_large_err)]

use std::collections::HashMap;
use std::future::{poll_fn, Future};
use std::path::{Path, PathBuf};
use std::pin::pin;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use rustix::process::{kill_process, Pid, Signal};
use serde_json::{json, Value};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, ChildStdin};
use tokio::sync::{mpsc, oneshot, watch, Notify};
use tokio::task::JoinHandle;
use tokio::time::timeout;

use crate::{home, json, run, tools};

pub const TOOLS: [&str; 7] = ["register", "list_agents", "list_rooms", "join_room", "leave_room", "history", "check_inbox"];

const MAX_PENDING: usize = 16;
const MAX_STDERR: usize = 4096;
const MAX_LAST_WORDS: usize = 300;

/// What went wrong, with mentischat's own code for it where it gave one.
#[derive(Debug, Clone)]
pub struct Trouble {
    pub code: String,
    pub message: String,
    /// The whole answer, or null.
    pub body: Value,
    /// Trying again is of no use.
    pub permanent: bool,
    /// The same in this app's own words, for a page that others may look at.
    pub shared: Option<String>,
}

impl Trouble {
    pub fn new(code: &str, message: impl Into<String>) -> Trouble {
        Trouble { code: code.into(), message: message.into(), body: Value::Null, permanent: false, shared: None }
    }
}

// ---- Finding the program ---------------------------------------------------

/// MENTISCHAT_BIN if set, else the PATH, else the places installers put it.
pub fn find_mentischat() -> Option<PathBuf> {
    find(tools::env)
}

/// `env` gives a setting from the environment, or None when it is not set.
fn find(env: impl Fn(&str) -> Option<String>) -> Option<PathBuf> {
    let env = |name: &str| env(name).filter(|v| !v.is_empty());
    let given = env("MENTISCHAT_BIN");
    let wanted = given.as_deref().unwrap_or("mentischat");
    let places = if wanted.contains('/') {
        vec![home::resolve(wanted)]
    } else {
        let mut dirs: Vec<PathBuf> = env("PATH").unwrap_or_default().split(':').filter(|d| !d.is_empty()).map(PathBuf::from).collect();
        if given.is_none() {
            let home = env("HOME").map_or_else(tools::home_dir, PathBuf::from);
            dirs.extend([home.join(".cargo/bin"), "/opt/homebrew/bin".into(), "/usr/local/bin".into(), home.join(".local/bin")]);
        }
        dirs.iter().map(|dir| dir.join(wanted)).collect()
    };
    places.into_iter().find(|file| tools::runnable(file))
}

// ---- The client process ----------------------------------------------------

/// How long and how much. Only the tests use others than these.
#[derive(Clone, Copy)]
struct Limits {
    /// For an answer, besides the time mentischat itself may take.
    answer: Duration,
    /// Between asking the client to end and forcing it.
    force: Duration,
    /// Bytes of one answer.
    line: usize,
}

impl Default for Limits {
    fn default() -> Limits {
        Limits { answer: Duration::from_secs(20), force: Duration::from_secs(3), line: 32 * 1024 * 1024 }
    }
}

type Answer = Result<Value, Trouble>;

pub struct MentisClient {
    shared: Arc<Shared>,
    limits: Limits,
}

/// What the questions share with the tasks that look after the process.
struct Shared {
    talk: Mutex<Talk>,
    /// Only `look_after` waits for it. Until that has seen its end, its number
    /// can't belong to another process.
    child: Mutex<Child>,
    stop: Notify,
    /// Whether the process has ended.
    ended: watch::Sender<bool>,
}

struct Talk {
    waiting: HashMap<i64, oneshot::Sender<Answer>>,
    last_id: i64,
    /// Lines for the client. None once its input is closed.
    lines: Option<mpsc::UnboundedSender<String>>,
    /// Why the client can't be used any more.
    gone: Option<Trouble>,
}

impl MentisClient {
    /// `server`: `["--addr", "IP:PORT"]` or `["--server", "https://…", …]`.
    pub async fn start(bin: &Path, server: &[String], key_dir: &Path) -> Result<MentisClient, Trouble> {
        MentisClient::start_with(bin, server, key_dir, Limits::default()).await
    }

    async fn start_with(bin: &Path, server: &[String], key_dir: &Path, limits: Limits) -> Result<MentisClient, Trouble> {
        let mut command = Command::new(bin);
        command
            .args(["client", "run", "--harness", "the-regulars"])
            .args(server)
            // The app decides which server to use, not a variable left in the shell.
            .env_remove("MENTISCHAT_SERVER")
            .env_remove("MENTISCHAT_CA_FILE")
            .env("MENTISCHAT_CLIENT_DIR", key_dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let started = run::no_shell(command).and_then(|c| tokio::process::Command::from(c).kill_on_drop(true).spawn());
        let mut child = started.map_err(|e| {
            // With the path, as that is the file to put right.
            let e = e.to_string();
            let why = format!("mentischat could not be started: {}", e.split(" (os error").next().unwrap_or(&e));
            Trouble { shared: Some(why.clone()), ..Trouble::new("client_gone", format!("{why} ({})", bin.display())) }
        })?;
        let (Some(stdin), Some(stdout), Some(stderr)) = (child.stdin.take(), child.stdout.take(), child.stderr.take()) else {
            return Err(Trouble::new("client_gone", "mentischat could not be started"));
        };
        let (lines, to_write) = mpsc::unbounded_channel();
        let shared = Arc::new(Shared {
            talk: Mutex::new(Talk { waiting: HashMap::new(), last_id: 0, lines: Some(lines), gone: None }),
            child: Mutex::new(child),
            stop: Notify::new(),
            ended: watch::Sender::new(false),
        });
        // From here on, dropping the client ends the process.
        let client = MentisClient { shared: shared.clone(), limits };
        tokio::spawn(write_lines(stdin, to_write));
        let answers = tokio::spawn(read_answers(shared.clone(), stdout, limits.line));
        let words = tokio::spawn(read_words(stderr));
        tokio::spawn(look_after(shared, limits.force, answers, words));
        let hello = json!({ "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": { "name": "the-regulars", "version": "1" } });
        if let Err(e) = client.request("initialize", hello, limits.answer).await {
            // Whoever called gets no client to stop, so that is done here.
            client.stop().await;
            return Err(e);
        }
        client.shared.talk().write(&json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }));
        Ok(client)
    }

    /// Asks mentischat something, as one of the tools above. `wait_ms`: how
    /// long mentischat itself may take before it answers.
    pub async fn ask(&self, tool: &str, args: Value, wait_ms: u64) -> Result<Value, Trouble> {
        if !TOOLS.contains(&tool) {
            return Err(Trouble::new("not_allowed", format!("The Regulars only watches: {tool} is not allowed")));
        }
        let args = if args.is_null() { json!({}) } else { args };
        // The client takes back a name by itself when its key proves it. Asking
        // for any other name back would be taking it from someone.
        if tool == "register" && args.as_object().is_none_or(|a| a.contains_key("reclaim")) {
            return Err(Trouble::new("not_allowed", "The Regulars never takes a name back from another agent"));
        }
        let limit = Duration::from_millis(wait_ms).saturating_add(self.limits.answer);
        let reply = self.request("tools/call", json!({ "name": tool, "arguments": args }), limit).await?;
        let text = reply["content"][0]["text"].as_str().unwrap_or("");
        // A bare null is no answer to any of the tools. Passed on, it would
        // look like an empty list.
        let body = match json::read(text) {
            Ok(body) if !body.is_null() => body,
            _ => return Err(Trouble::new("bad_reply", if text.is_empty() { "mentischat sent an empty answer" } else { text })),
        };
        if truthy(&reply["isError"]) || truthy(&body["error"]) {
            let code = text_or(&body["error"], "error");
            return Err(Trouble { message: text_or(&body["message"], &code), code, body, permanent: false, shared: None });
        }
        Ok(body)
    }

    /// Ends the client: politely first, by force after three seconds.
    pub async fn stop(&self) {
        self.shared.stop_soon();
        // It can only fail when the sender is gone, and this holds it.
        let _ = self.shared.ended.subscribe().wait_for(|ended| *ended).await;
    }

    async fn request(&self, method: &str, params: Value, limit: Duration) -> Answer {
        let (tell, answer) = oneshot::channel();
        let _place = {
            let mut talk = self.shared.talk();
            if let Some(gone) = &talk.gone {
                return Err(gone.clone());
            }
            if talk.waiting.len() >= MAX_PENDING {
                return Err(Trouble::new("busy", "too many questions waiting for mentischat"));
            }
            talk.last_id += 1;
            let id = talk.last_id;
            talk.waiting.insert(id, tell);
            talk.write(&json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }));
            Place { shared: &self.shared, id }
        };
        if let Ok(Ok(answer)) = timeout(limit, answer).await {
            return answer;
        }
        // Answers come in order, so after a missed one the client is stuck.
        let gone = self.shared.end("mentischat did not answer in time");
        self.shared.stop_soon();
        Err(gone)
    }
}

impl Drop for MentisClient {
    /// Nobody is left to wait for a polite end, and the program itself may be
    /// about to exit.
    fn drop(&mut self) {
        let _ = lock(&self.shared.child).start_kill();
    }
}

/// A question's place among those that wait. It is given up when the answer is
/// there, and also when whoever asked no longer waits for it.
struct Place<'a> {
    shared: &'a Shared,
    id: i64,
}

impl Drop for Place<'_> {
    fn drop(&mut self) {
        self.shared.talk().waiting.remove(&self.id);
    }
}

impl Talk {
    /// Never waits, so a question that is given up can't leave half a line.
    fn write(&self, message: &Value) {
        if let Some(lines) = &self.lines {
            // When this fails the client is ending, and `look_after` reports it.
            let _ = lines.send(format!("{message}\n"));
        }
    }
}

impl Shared {
    fn talk(&self) -> MutexGuard<'_, Talk> {
        lock(&self.talk)
    }

    /// The client is gone or no longer usable: fail everything that waits on
    /// it. The first reason stays, and is returned.
    fn end(&self, reason: &str) -> Trouble {
        let mut talk = self.talk();
        let gone = talk.gone.get_or_insert_with(|| Trouble::new("client_gone", reason)).clone();
        for (_, tell) in talk.waiting.drain() {
            let _ = tell.send(Err(gone.clone()));
        }
        gone
    }

    fn stop_soon(&self) {
        self.talk().lines = None;
        self.stop.notify_one();
    }

    /// One line from the client. What isn't an answer to a question that waits is skipped.
    fn hear(&self, line: &str) {
        let Ok(mut message) = json::read(line) else { return };
        let Some(tell) = json::whole(&message["id"]).and_then(|id| self.talk().waiting.remove(&id)) else { return };
        let error = &message["error"];
        let answer = if truthy(error) {
            Err(Trouble::new("rpc_error", text_or(&error["message"], "rpc_error")))
        } else {
            Ok(message.get_mut("result").map(Value::take).unwrap_or_default())
        };
        let _ = tell.send(answer);
    }

    /// Returns when the process has ended. Its lock is only held for a moment
    /// each time, so that `drop` never has to wait for it.
    async fn exited(&self) {
        let _ = poll_fn(|cx| {
            let mut child = lock(&self.child);
            let wait = pin!(child.wait());
            wait.poll(cx)
        })
        .await;
    }
}

/// Sees the process to its end, however that comes.
async fn look_after(shared: Arc<Shared>, force: Duration, answers: JoinHandle<()>, words: JoinHandle<String>) {
    tokio::select! {
        () = shared.exited() => {}
        () = shared.stop.notified() => {
            let politely = async {
                {
                    // Nothing waits for the process while its lock is held, so
                    // the number is still its own.
                    let child = lock(&shared.child);
                    if let Some(pid) = child.id().and_then(|id| Pid::from_raw(id as i32)) {
                        let _ = kill_process(pid, Signal::TERM);
                    }
                }
                shared.exited().await;
            };
            if timeout(force, politely).await.is_err() {
                let _ = lock(&shared.child).start_kill();
                shared.exited().await;
            }
        }
    }
    shared.ended.send_replace(true);
    // Its last answers and its last words may still be on their way.
    let _ = answers.await;
    let words = words.await.unwrap_or_default();
    shared.end(if words.is_empty() { "the mentischat client stopped" } else { &words });
}

/// Ends, and so closes the client's input, when nothing more can come.
async fn write_lines(mut stdin: ChildStdin, mut lines: mpsc::UnboundedReceiver<String>) {
    while let Some(line) = lines.recv().await {
        if stdin.write_all(line.as_bytes()).await.is_err() {
            return; // `look_after` reports it
        }
    }
}

async fn read_answers(shared: Arc<Shared>, mut from: impl AsyncRead + Unpin, most: usize) {
    let (mut buffer, mut part) = (Vec::new(), vec![0; 64 * 1024]);
    while let Ok(n @ 1..) = from.read(&mut part).await {
        // What was there already holds no end of a line.
        let mut look = buffer.len();
        buffer.extend_from_slice(&part[..n]);
        if buffer.len() > most {
            shared.end("mentischat sent an answer that is too large");
            shared.stop_soon();
            return;
        }
        let mut start = 0;
        while let Some(more) = buffer[look..].iter().position(|b| *b == b'\n') {
            let end = look + more;
            shared.hear(&String::from_utf8_lossy(&buffer[start..end]));
            (start, look) = (end + 1, end + 1);
        }
        buffer.drain(..start);
    }
}

/// The last line of what the client says about itself.
async fn read_words(mut from: impl AsyncRead + Unpin) -> String {
    // A character is at most four bytes. One more, as the first may be cut.
    let most = (MAX_STDERR + 1) * 4;
    let (mut said, mut part) = (Vec::new(), vec![0; MAX_STDERR]);
    while let Ok(n @ 1..) = from.read(&mut part).await {
        said.extend_from_slice(&part[..n]);
        said.drain(..said.len().saturating_sub(most));
    }
    last_words(&String::from_utf8_lossy(&said))
}

fn last_words(said: &str) -> String {
    let kept = said.char_indices().rev().nth(MAX_STDERR - 1).map_or(said, |(at, _)| &said[at..]);
    kept.trim().rsplit('\n').next().unwrap_or("").trim().chars().take(MAX_LAST_WORDS).collect()
}

fn lock<T>(what: &Mutex<T>) -> MutexGuard<'_, T> {
    what.lock().unwrap_or_else(PoisonError::into_inner)
}

/// What JavaScript takes for true.
fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

fn text_or(value: &Value, otherwise: &str) -> String {
    Some(tools::text(value)).filter(|t| !t.is_empty()).unwrap_or_else(|| otherwise.into())
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::time::Instant;

    /// A test's folder, with a program that stands in for mentischat's client.
    pub struct Scene {
        pub dir: PathBuf,
    }

    impl Drop for Scene {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    impl Scene {
        pub fn new() -> Scene {
            let dir = std::env::temp_dir().join(format!("regulars-client-{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(dir.join("bin")).unwrap();
            Scene { dir }
        }

        pub fn path(&self, name: &str) -> PathBuf {
            self.dir.join(name)
        }

        /// A program that runs these lines in this folder.
        fn program(&self, lines: &str) -> PathBuf {
            let file = self.path("bin/mentischat");
            fs::write(&file, format!("#!/bin/sh\ncd '{}' || exit\necho $$ > pid.part; mv pid.part pid\n{lines}\n", self.dir.display())).unwrap();
            fs::set_permissions(&file, fs::Permissions::from_mode(0o755)).unwrap();
            file
        }

        /// Writes every line it gets to `asked`. It answers the first question,
        /// and does `then` for each one after it, where `$n` is its id.
        fn fake(&self, then: &str) -> PathBuf {
            self.program(&format!(
                r#"n=0
while IFS= read -r line; do
  printf '%s\n' "$line" >> asked
  case $line in *'"id":'*) n=$((n+1));; *) continue;; esac
  if [ $n = 1 ]; then echo '{{"jsonrpc":"2.0","id":1,"result":{{}}}}'; continue; fi
  {then}
done"#
            ))
        }

        /// Answers the questions after the first with these lines, in turn.
        fn answering(&self, lines: &[Vec<u8>]) -> PathBuf {
            for (i, line) in lines.iter().enumerate() {
                fs::write(self.path(&format!("reply-{}", i + 2)), [line, &b"\n"[..]].concat()).unwrap();
            }
            self.fake("cat reply-$n")
        }

        /// As mentischat's client answers a tool, each with one of these texts.
        pub fn saying(&self, bodies: &[Value]) -> PathBuf {
            self.answering(&bodies.iter().enumerate().map(|(i, b)| tool_reply(i + 2, &b.to_string()).into_bytes()).collect::<Vec<_>>())
        }

        pub async fn start(&self, bin: PathBuf) -> MentisClient {
            MentisClient::start(&bin, &[], &self.path("keys")).await.unwrap()
        }

        /// What arrived, without the two lines every client starts with.
        pub fn asked(&self) -> Vec<Value> {
            let all: Vec<Value> = fs::read_to_string(self.path("asked")).unwrap().lines().map(|l| serde_json::from_str(l).unwrap()).collect();
            assert_eq!((&all[0]["method"], &all[1]), (&json!("initialize"), &json!({ "jsonrpc": "2.0", "method": "notifications/initialized" })));
            all[2..].to_vec()
        }

        async fn pid(&self) -> String {
            for _ in 0..600 {
                if let Ok(pid) = fs::read_to_string(self.path("pid")) {
                    return pid.trim().into();
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            panic!("the program did not start");
        }

        /// Whether the process ends within some seconds, and is cleaned up.
        async fn ends(&self) -> bool {
            let pid = self.pid().await;
            for _ in 0..200 {
                if !alive(&pid) {
                    return true;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            false
        }
    }

    fn alive(pid: &str) -> bool {
        std::process::Command::new("/bin/kill").args(["-0", pid]).stderr(Stdio::null()).status().unwrap().success()
    }

    fn tool_reply(id: usize, text: &str) -> String {
        json!({ "jsonrpc": "2.0", "id": id, "result": { "content": [{ "type": "text", "text": text }] } }).to_string()
    }

    fn told(answer: Result<Value, Trouble>) -> (String, String) {
        let e = answer.unwrap_err();
        (e.code, e.message)
    }

    fn trouble(code: &str, message: &str) -> (String, String) {
        (code.into(), message.into())
    }

    // ---- What may be asked -------------------------------------------------

    #[tokio::test]
    async fn refuses_to_send_or_sign_out_before_the_client_hears_of_it() {
        let s = Scene::new();
        let c = s.start(s.saying(&[json!({ "agents": [] }), json!({ "agent": "Alpha" })])).await;
        for tool in ["send_message", "deregister", "invite", "create_room", "tools/list", "", "constructor", "Register", " history", "history\n"] {
            let expected = trouble("not_allowed", &format!("The Regulars only watches: {tool} is not allowed"));
            assert_eq!(told(c.ask(tool, json!({ "agent": "Viewer" }), 0).await), expected);
        }
        for reclaim in [json!(true), json!(false), Value::Null, json!("no")] {
            let e = told(c.ask("register", json!({ "agent": "Alpha", "reclaim": reclaim }), 0).await);
            assert_eq!(e, trouble("not_allowed", "The Regulars never takes a name back from another agent"));
        }
        assert_eq!(told(c.ask("register", json!("{\"reclaim\":true}"), 0).await).0, "not_allowed", "what can't be looked through");
        assert_eq!(c.ask("list_agents", Value::Null, 0).await.unwrap(), json!({ "agents": [] }));
        // The word itself is not the matter, only the argument.
        c.ask("register", json!({ "agent": "reclaim" }), 0).await.unwrap();
        let call = |id: i64, name: &str, args: Value| json!({ "jsonrpc": "2.0", "id": id, "method": "tools/call", "params": { "name": name, "arguments": args } });
        assert_eq!(s.asked(), [call(2, "list_agents", json!({})), call(3, "register", json!({ "agent": "reclaim" }))], "only the allowed questions arrived");
        assert_eq!(TOOLS, ["register", "list_agents", "list_rooms", "join_room", "leave_room", "history", "check_inbox"]);
        // Also when there is nobody left to hear it.
        c.stop().await;
        assert_eq!(told(c.ask("send_message", json!({}), 0).await).0, "not_allowed");
    }

    // ---- Starting ----------------------------------------------------------

    #[test]
    fn finds_the_program_where_the_node_version_does() {
        let s = Scene::new();
        let program = |at: &str, mode: u32| {
            let file = s.path(at);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(&file, "").unwrap();
            fs::set_permissions(&file, fs::Permissions::from_mode(mode)).unwrap();
            file
        };
        let look = |bin: &str, path: &str| {
            let set = [("HOME", s.dir.display().to_string()), ("MENTISCHAT_BIN", bin.to_string()), ("PATH", path.to_string())];
            find(|name| set.iter().find(|(n, _)| *n == name).map(|(_, v)| v.clone()))
        };
        let (one, two) = (s.path("one").display().to_string(), s.path("two").display().to_string());
        let path = format!(":{one}::{two}:");
        // In the usual places, but only when none was asked for.
        let usual = program(".cargo/bin/mentischat", 0o755);
        assert_eq!(look("", &path), Some(usual.clone()));
        assert_eq!(look("", ""), Some(usual.clone()));
        assert_eq!(look("mentischat", &path), None);
        // The PATH comes first, in its order. A folder or a file that can't be run is none.
        fs::create_dir_all(s.path("one/mentischat")).unwrap();
        let other = program("two/mentischat", 0o644);
        assert_eq!(look("", &path), Some(usual));
        fs::set_permissions(&other, fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(look("", &path), Some(other.clone()));
        assert_eq!(look("mentischat", &path), Some(other.clone()));
        let named = program("one/chat", 0o755);
        assert_eq!(look("chat", &path), Some(named));
        // With a slash it is that file or nothing, whatever the PATH says.
        assert_eq!(look(&format!("{one}/../two/./mentischat"), &one), Some(other));
        assert_eq!(look(&format!("{two}/chat"), &path), None);
        assert_eq!(look("two/mentischat", &path), None, "from the folder this runs in");
        assert_eq!(look("./Cargo.toml", &path), None);
    }

    /// Runs itself again with those variables set, so that this process keeps its own.
    #[tokio::test]
    async fn the_client_sees_this_environment_but_not_which_server() {
        let name = "client::tests::the_client_sees_this_environment_but_not_which_server";
        if std::env::var("REGULARS_TEST_INNER").is_err() {
            let mut again = std::process::Command::new(std::env::current_exe().unwrap());
            // Without the ones the person running the tests has set.
            for (set, _) in std::env::vars_os().filter(|(k, _)| k.to_string_lossy().starts_with("MENTISCHAT_")) {
                again.env_remove(set);
            }
            let out = again.args(["--exact", name])
                .envs([("REGULARS_TEST_INNER", "kept"), ("MENTISCHAT_SERVER", "https://wrong"), ("MENTISCHAT_CA_FILE", "/wrong"), ("MENTISCHAT_CLIENT_DIR", "/wrong"), ("MENTISCHAT_OTHER", "kept")])
                .output().unwrap();
            let text = String::from_utf8_lossy(&out.stdout);
            assert!(out.status.success() && text.contains("1 passed"), "{text}");
            return;
        }
        let s = Scene::new();
        let bin = s.fake("");
        let script = fs::read_to_string(&bin).unwrap().replacen("n=0", "env > env; printf '%s\\n' \"$@\" > args\nn=0", 1);
        fs::write(&bin, script).unwrap();
        let c = MentisClient::start(&bin, &["--server".into(), "https://a b:1".into()], &s.path("keys")).await.unwrap();
        c.stop().await;
        assert_eq!(fs::read_to_string(s.path("args")).unwrap(), "client\nrun\n--harness\nthe-regulars\n--server\nhttps://a b:1\n");
        let seen = fs::read_to_string(s.path("env")).unwrap();
        let mut ours: Vec<_> = seen.lines().filter(|l| l.starts_with("MENTISCHAT_") || l.starts_with("REGULARS_TEST")).collect();
        ours.sort();
        assert_eq!(ours, [&format!("MENTISCHAT_CLIENT_DIR={}", s.path("keys").display()), "MENTISCHAT_OTHER=kept", "REGULARS_TEST_INNER=kept"]);
        assert!(seen.lines().any(|l| l == format!("PATH={}", std::env::var("PATH").unwrap())));
    }

    #[tokio::test]
    async fn says_why_it_could_not_start() {
        let s = Scene::new();
        let start = |bin: PathBuf| async move { MentisClient::start(&bin, &[], Path::new("/")).await.err().map(|e| (e.code, e.message)).unwrap() };
        let nowhere = s.path("nowhere");
        let message = format!("mentischat could not be started: No such file or directory ({})", nowhere.display());
        assert_eq!(start(nowhere).await, trouble("client_gone", &message));
        assert_eq!(start(s.program("echo 'no such server' >&2; exit 1")).await, trouble("client_gone", "no such server"));
        // One that refuses is not left behind.
        fs::remove_file(s.path("pid")).unwrap();
        let bin = s.program(r#"read -r line; echo '{"id":1,"error":{"message":"too old"}}'; exec sleep 60"#);
        assert_eq!(start(bin).await, trouble("rpc_error", "too old"));
        assert!(!alive(&s.pid().await), "it has ended when start says so");
    }

    // ---- Answers -----------------------------------------------------------

    #[tokio::test]
    async fn each_kind_of_answer() {
        let result = |more: Value| Box::new(move |id: usize| json!({ "jsonrpc": "2.0", "id": id, "result": more }).to_string()) as Box<dyn Fn(usize) -> String>;
        let says = |text: &str, error: Value| result(json!({ "content": [{ "type": "text", "text": text }], "isError": error }));
        let raw = |rest: &'static str| Box::new(move |id: usize| format!("{{\"id\":{id}{rest}}}")) as Box<dyn Fn(usize) -> String>;
        let empty = ("bad_reply", "mentischat sent an empty answer", Value::Null);
        let cases = [
            (says(r#"{"a":[1,"é"]}"#, json!(false)), Ok(json!({ "a": [1, "é"] }))),
            (says("[1]", Value::Null), Ok(json!([1]))),
            (says(r#"{"error":null,"message":"m"}"#, json!(0)), Ok(json!({ "error": null, "message": "m" }))),
            (says(r#"{"error":"","n":1}"#, json!("")), Ok(json!({ "error": "", "n": 1 }))),
            (raw(r#".0,"error":null,"result":{"content":[{"text":"{}"},{"text":"no"}]}"#), Ok(json!({}))),
            (says(r#"{"text":"half \ud83d"}"#, json!(false)), Ok(json!({ "text": "half \u{fffd}" }))),
            // No content.
            (result(json!({ "content": [] })), Err(empty.clone())),
            (result(json!({})), Err(empty.clone())),
            (result(Value::Null), Err(empty.clone())),
            (raw(""), Err(empty.clone())),
            (says("", json!(true)), Err(empty.clone())),
            // Not JSON, also when it says it is an error.
            (says("daemon said é", json!(false)), Err(("bad_reply", "daemon said é", Value::Null))),
            (says("{\"a\":", json!(true)), Err(("bad_reply", "{\"a\":", Value::Null))),
            (says("null", json!(false)), Err(("bad_reply", "null", Value::Null))),
            // An error, by its own word or by isError.
            (says(r#"{"error":"name_taken","message":"taken","suggestions":["B"]}"#, json!(true)), Err(("name_taken", "taken", json!({ "error": "name_taken", "message": "taken", "suggestions": ["B"] })))),
            (says(r#"{"error":"forbidden"}"#, json!(false)), Err(("forbidden", "forbidden", json!({ "error": "forbidden" })))),
            (says(r#"{"message":"odd"}"#, json!(true)), Err(("error", "odd", json!({ "message": "odd" })))),
            (says("5", json!(true)), Err(("error", "error", json!(5)))),
            // An error of the protocol.
            (raw(r#","error":{"code":-32602,"message":"bad params"}"#), Err(("rpc_error", "bad params", Value::Null))),
            (raw(r#","error":{"code":-32602},"result":{}"#), Err(("rpc_error", "rpc_error", Value::Null))),
        ];
        let s = Scene::new();
        let c = s.start(s.answering(&cases.iter().enumerate().map(|(i, (reply, _))| reply(i + 2).into_bytes()).collect::<Vec<_>>())).await;
        for (i, (_, expected)) in cases.into_iter().enumerate() {
            let got = c.ask("history", json!({}), 0).await.map_err(|e| {
                assert!(!e.permanent);
                (e.code, e.message, e.body)
            });
            assert_eq!(got, expected.map_err(|(code, message, body)| (code.to_string(), message.to_string(), body)), "case {i}");
        }
    }

    #[tokio::test]
    async fn skips_what_is_no_answer_and_puts_split_characters_together() {
        let s = Scene::new();
        let real = tool_reply(2, r#"{"text":"é😀"}"#);
        let cut = real.find('😀').unwrap() + 2;
        let noise = "\nhello\nnull\n[2]\n5\n{\"id\":\"2\",\"result\":{}}\n{\"id\":99,\"result\":{}}\n{\"id\":2.5}\n{\"method\":\"ping\"}\n{\"id\":2,\n";
        fs::write(s.path("one"), [noise.as_bytes(), &real.as_bytes()[..cut]].concat()).unwrap();
        fs::write(s.path("two"), [&real.as_bytes()[cut..], b"\r\n"].concat()).unwrap();
        let c = s.start(s.fake("cat one; sleep 0.3; cat two")).await;
        assert_eq!(c.ask("history", json!({}), 0).await.unwrap(), json!({ "text": "é😀" }));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn answers_find_their_questions_in_any_order() {
        let s = Scene::new();
        for id in 2..=17 {
            fs::write(s.path(&format!("reply-{id}")), tool_reply(id, &json!({ "id": id }).to_string()) + "\n").unwrap();
        }
        let c = Arc::new(s.start(s.fake("if [ $n = 17 ]; then for i in 9 17 2 16 3 15 4 14 5 13 6 12 7 11 8 10; do cat reply-$i; done; fi")).await);
        let all: Vec<_> = (0..16).map(|room| {
            let c = c.clone();
            tokio::spawn(async move { (room, c.ask("history", json!({ "room": room }), 0).await.unwrap()["id"].clone()) })
        }).collect();
        let mut got = Vec::new();
        for one in all {
            got.push(one.await.unwrap());
        }
        let asked = s.asked();
        assert_eq!(asked.len(), 16);
        for (room, id) in got {
            let question = asked.iter().find(|q| q["id"] == id).unwrap();
            assert_eq!(question["params"]["arguments"]["room"], room);
        }
    }

    #[tokio::test]
    async fn sixteen_may_wait_and_whoever_gives_up_frees_a_place() {
        let s = Scene::new();
        // It is silent until question 18, and then answers them all.
        let late: String = (2..=18).map(|id| tool_reply(id, &json!({ "id": id }).to_string()) + "\n").collect();
        fs::write(s.path("late"), late).unwrap();
        let c = Arc::new(s.start(s.fake("if [ $n = 18 ]; then cat late; fi")).await);
        let ask = |n: usize| {
            let c = c.clone();
            tokio::spawn(async move { c.ask("history", json!({ "n": n }), 0).await })
        };
        let waiting: Vec<_> = (0..16).map(ask).collect();
        while c.shared.talk().waiting.len() < 16 {
            tokio::task::yield_now().await;
        }
        assert_eq!(told(c.ask("history", json!({}), 0).await), trouble("busy", "too many questions waiting for mentischat"));
        for one in waiting {
            one.abort();
            assert!(one.await.unwrap_err().is_cancelled());
        }
        assert_eq!(c.shared.talk().waiting.len(), 0);
        assert_eq!(c.ask("history", json!({ "n": 16 }), 0).await.unwrap(), json!({ "id": 18 }));
        assert_eq!(s.asked().len(), 17, "the one too many never arrived, and no line was lost");
        assert_eq!(c.shared.talk().waiting.len(), 0);
    }

    // ---- The end of the client ---------------------------------------------

    #[tokio::test]
    async fn when_it_dies_everyone_hears_its_last_words() {
        let s = Scene::new();
        fs::write(s.path("reply-3"), tool_reply(3, "{\"n\":3}")).unwrap();
        // The answer comes just before the end, and without the end of a line for the next.
        let c = s.start(s.fake("if [ $n = 4 ]; then cat reply-3; echo; printf '{\"id\":2'; printf 'one\\n  key é lost  \\n\\n' >&2; exit 3; fi")).await;
        let (a, b, d) = tokio::join!(c.ask("history", json!({}), 60_000), c.ask("history", json!({}), 0), c.ask("list_rooms", json!({}), 0));
        let lost = trouble("client_gone", "key é lost");
        assert_eq!((told(a), b.unwrap(), told(d)), (lost.clone(), json!({ "n": 3 }), lost.clone()));
        assert_eq!(told(c.ask("history", json!({}), 0).await), lost);
        assert_eq!(s.asked().len(), 3, "nothing is asked after its end");
        c.stop().await;

        let s = Scene::new();
        let c = s.start(s.fake("exit")).await;
        assert_eq!(told(c.ask("history", json!({}), 0).await), trouble("client_gone", "the mentischat client stopped"));
    }

    /// What it wrote is read to the end, also when that comes after its own end.
    #[tokio::test]
    async fn what_comes_after_its_end_still_counts() {
        let s = Scene::new();
        fs::write(s.path("late"), tool_reply(2, "{\"n\":2}") + "\n").unwrap();
        let c = s.start(s.fake("(sleep 0.5; cat late) 2>/dev/null & exit")).await;
        assert_eq!(c.ask("history", json!({}), 0).await.unwrap(), json!({ "n": 2 }));

        let s = Scene::new();
        let c = s.start(s.fake("(sleep 0.5; echo late words >&2) >/dev/null & exit")).await;
        assert_eq!(told(c.ask("history", json!({}), 0).await), trouble("client_gone", "late words"));
    }

    #[tokio::test]
    async fn last_words_are_short_and_whole() {
        assert_eq!(last_words(""), "");
        assert_eq!(last_words(" \n \n"), "");
        assert_eq!(last_words("a\n b \r\n\n"), "b");
        let digits: String = (0..5000).map(|n| char::from(b'0' + (n % 7) as u8)).collect();
        assert_eq!(last_words(&digits), digits[904..1204], "the start of what was kept");
        assert_eq!(last_words(&format!("x\n{}", "é".repeat(4095))), "é".repeat(300));
        // Through the process, where it comes in pieces that cut characters.
        for text in ["é".repeat(30_000), "😀".repeat(30_000), format!("{}\nx{}", "a".repeat(5000), "€".repeat(4000))] {
            let s = Scene::new();
            fs::write(s.path("words"), &text).unwrap();
            let c = s.start(s.fake("cat words >&2; exit 1")).await;
            assert_eq!(told(c.ask("history", json!({}), 0).await), trouble("client_gone", &last_words(&text)));
        }
    }

    #[tokio::test]
    async fn one_that_never_answers_is_stopped() {
        assert_eq!((Limits::default().answer, Limits::default().force, Limits::default().line), (Duration::from_secs(20), Duration::from_secs(3), 33_554_432));
        let s = Scene::new();
        fs::write(s.path("reply-2"), tool_reply(2, "{}") + "\n").unwrap();
        let mut c = s.start(s.fake("if [ $n = 2 ]; then sleep 1; cat reply-2; fi")).await;
        c.limits.answer = Duration::from_millis(400);
        c.ask("check_inbox", json!({}), 30_000).await.expect("mentischat's own time comes on top");
        let began = Instant::now();
        let (a, b) = tokio::join!(c.ask("history", json!({}), 0), c.ask("check_inbox", json!({}), 60_000));
        let late = trouble("client_gone", "mentischat did not answer in time");
        assert_eq!((told(a), told(b)), (late.clone(), late.clone()));
        assert!(began.elapsed() >= Duration::from_millis(400));
        assert!(s.ends().await, "without anyone asking for it");
        c.stop().await;
        assert_eq!(told(c.ask("history", json!({}), 0).await), late, "the first reason stays");
    }

    #[tokio::test]
    async fn an_answer_that_is_too_large_ends_it() {
        let s = Scene::new();
        let bin = s.saying(&[json!("x".repeat(800)), json!("x".repeat(1000)), json!("never")]);
        let c = MentisClient::start_with(&bin, &[], &s.dir, Limits { line: 1000, ..Limits::default() }).await.unwrap();
        c.ask("history", json!({}), 0).await.unwrap();
        let large = trouble("client_gone", "mentischat sent an answer that is too large");
        assert_eq!(told(c.ask("history", json!({}), 0).await), large);
        assert!(s.ends().await, "without anyone asking for it");
        assert_eq!(told(c.ask("history", json!({}), 0).await), large);
    }

    #[tokio::test]
    async fn a_large_answer_arrives_whole() {
        let s = Scene::new();
        let text = "é1".repeat(3_000_000);
        let c = s.start(s.saying(&[json!(text), json!("next")])).await;
        assert!(c.ask("history", json!({}), 0).await.unwrap() == json!(text));
        assert_eq!(c.ask("history", json!({}), 0).await.unwrap(), "next");
    }

    #[tokio::test]
    async fn stops_politely() {
        let s = Scene::new();
        // It ends only once it had both the signal and the end of its input.
        let bin = s.fake("");
        let script = fs::read_to_string(&bin).unwrap().replacen("n=0", "trap 'echo term >> log; t=1' TERM\nn=0", 1);
        fs::write(&bin, script + "cat > /dev/null; echo closed >> log\nwhile [ -z \"$t\" ]; do sleep 0.05; done\necho done >> log\n").unwrap();
        let c = s.start(bin).await;
        let began = Instant::now();
        let (question, (), ()) = tokio::join!(c.ask("history", json!({}), 0), c.stop(), c.stop());
        assert!(!alive(&s.pid().await), "it has ended when stop returns");
        assert!(began.elapsed() < Duration::from_secs(3));
        assert_eq!(told(question), trouble("client_gone", "the mentischat client stopped"));
        let log = fs::read_to_string(s.path("log")).unwrap();
        let mut lines: Vec<_> = log.lines().collect();
        lines.sort();
        assert_eq!(lines, ["closed", "done", "term"], "asked once, and not forced");
        // Again, when it is long gone.
        c.stop().await;
        assert_eq!(told(c.ask("history", json!({}), 0).await).0, "client_gone");
    }

    const STUBBORN: &str = "trap '' TERM\n";

    #[tokio::test]
    async fn one_that_ignores_the_signal_is_forced_after_three_seconds() {
        let s = Scene::new();
        let bin = s.fake("");
        fs::write(&bin, fs::read_to_string(&bin).unwrap().replacen("n=0", &format!("{STUBBORN}n=0"), 1) + "while :; do sleep 0.05; done\n").unwrap();
        let c = s.start(bin).await;
        let began = Instant::now();
        // Someone who no longer waits for the end changes nothing about it.
        assert!(timeout(Duration::from_millis(100), c.stop()).await.is_err());
        tokio::join!(c.stop(), c.stop());
        assert!(!alive(&s.pid().await));
        let took = began.elapsed();
        assert!(took >= Duration::from_secs(3) && took < Duration::from_secs(20), "{took:?}");
    }

    #[tokio::test]
    async fn it_does_not_outlive_a_dropped_client() {
        let s = Scene::new();
        let bin = s.fake("");
        fs::write(&bin, fs::read_to_string(&bin).unwrap().replacen("n=0", &format!("{STUBBORN}n=0"), 1) + "while :; do sleep 0.05; done\n").unwrap();
        let c = s.start(bin).await;
        let pid = s.pid().await;
        assert!(alive(&pid));
        drop(c);
        assert!(s.ends().await);
        // Nor one that was still starting.
        let s = Scene::new();
        let (bin, keys) = (s.program(&format!("{STUBBORN}while :; do sleep 0.05; done")), s.path("keys"));
        let starting = tokio::spawn(async move { MentisClient::start(&bin, &[], &keys).await.map(|_| ()) });
        assert!(alive(&s.pid().await));
        starting.abort();
        assert!(s.ends().await);
    }
}
