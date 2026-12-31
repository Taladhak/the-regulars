//! Watching mentischat: signing in, joining rooms, reading what is said, and
//! starting over when something ends.

// A `Trouble` carries mentischat's whole answer. There are few of them.
#![allow(clippy::result_large_err)]

use std::collections::HashSet;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use hyper::Method;
use serde_json::{json, Value};
use tokio::time::sleep;

use crate::app::App;
use crate::client::{find_mentischat, MentisClient, Trouble};
use crate::fetch::fetch;
use crate::model::model_word;
use crate::name::take_name;
use crate::tools::{env, log, lower, now_ms, text};
use crate::view::{Agent, Room, View};
use crate::json;

const VERSION: &str = env!("CARGO_PKG_VERSION");
const REFRESH_MS: i64 = 4000; // roster and room list
const MEMBERS_MAX_AGE_MS: i64 = 60_000; // re-read a room's member names at least this often
const HISTORY_PER_ROOM: usize = 200; // messages loaded from each room when it is first joined
const LOCKED_TRIES: u32 = 5; // rounds in which an encrypted room may still lack its key
const QUIET_MS: i64 = 600_000; // no mentischat is taken to drop quiet agents later than this: see quiet_limit
const HEALTHY_MS: i64 = 30_000; // a client that ran this long restarts without delay

const UNREADABLE: &str = "mentischat sent an answer that this app can't read.";

type Outcome<T> = Result<T, Trouble>;

pub struct Watcher {
    app: Arc<App>,
    /// Try a room that could not be joined again.
    room_retry_ms: i64,
    client: Mutex<Option<Arc<MentisClient>>>,
    /// What `life.json` holds.
    saved: Mutex<String>,
    kept: Mutex<Kept>,
}

/// What stays the same when a new client is started.
#[derive(Default)]
struct Kept {
    /// One new name is taken once per start: see sign_in.
    renamed: bool,
    /// Rooms where a plain join was tried.
    plain_tried: HashSet<String>,
}

fn unreachable(e: &Trouble) -> bool {
    e.code == "client_error" && e.message.contains("unreachable")
}
/// The client knew another mentischat at this address, and signs nothing for this one.
fn replaced(e: &Trouble) -> bool {
    e.code == "replaced" || e.message.contains("presents home id")
}
/// Whether mentischat has a value there that says something.
fn given(v: &Value) -> bool {
    !(v.is_null() || v == &json!(false) || v == &json!("") || v == &json!(0))
}
fn list<'a>(v: &'a Value, key: &str) -> &'a [Value] {
    v[key].as_array().map_or(&[], Vec::as_slice)
}

impl Watcher {
    pub fn new(app: Arc<App>) -> Arc<Watcher> {
        let room_retry_ms = env("REGULARS_ROOM_RETRY_MS").and_then(|v| v.parse().ok()).unwrap_or(60_000);
        Arc::new(Watcher { app, room_retry_ms, client: Mutex::default(), saved: Mutex::default(), kept: Mutex::default() })
    }

    /// Keeps a client running, until the program ends.
    pub async fn run(self: Arc<Self>) {
        let mut delay = 1000.0;
        loop {
            let bin = find_mentischat();
            self.app.lock().view.install = bin.is_none();
            let Some(bin) = bin else {
                // Looking for a file is cheap, and the page recovers by itself once
                // the program is there.
                let why = if let Some(set) = env("MENTISCHAT_BIN") {
                    format!("There is no program at MENTISCHAT_BIN ({set}).")
                } else {
                    "The mentischat program isn't installed on this machine. Install it, and this page connects by itself.".to_string()
                };
                let page = if self.app.cfg.shared && env("MENTISCHAT_BIN").is_some() { "There is no program at MENTISCHAT_BIN.".into() } else { why.clone() };
                self.app.change(|s| {
                    if s.view.error.as_ref() != Some(&page) {
                        log(&why);
                    }
                    s.view.error = Some(page);
                });
                sleep(Duration::from_secs(3)).await;
                continue;
            };
            let started = now_ms();
            let ended = match MentisClient::start(&bin, &self.app.cfg.watched.args, &self.app.home.key_dir).await {
                Ok(client) => {
                    let client = Arc::new(client);
                    *self.client.lock().unwrap_or_else(PoisonError::into_inner) = Some(client.clone());
                    let ended = self.watch(&client).await;
                    self.tell(&ended);
                    client.stop().await;
                    ended
                }
                Err(e) => {
                    self.tell(&e);
                    e
                }
            };
            if ended.permanent {
                return;
            }
            if now_ms() - started > HEALTHY_MS {
                delay = 1000.0;
            }
            let chance = (uuid::Uuid::new_v4().as_u128() % 1000) as f64 / 1000.0;
            sleep(Duration::from_millis((delay * (0.8 + chance * 0.4)) as u64)).await;
            delay = f64::min(delay * 2.0, 30_000.0);
        }
    }

    /// Saves what is worth keeping and ends the client. `run` is no longer
    /// running when this is called.
    pub async fn stop(&self) {
        self.save_life(&mut self.app.lock().view);
        let client = self.client.lock().unwrap_or_else(PoisonError::into_inner).take();
        if let Some(client) = client {
            client.stop().await;
        }
    }

    fn tell(&self, e: &Trouble) {
        log(self.explain(e));
        let page = self.for_page(e);
        self.app.change(|s| {
            s.view.live = false;
            s.view.error = Some(page);
        });
    }

    /// What the page says. Others may look at a shared one, so that gets only
    /// this app's own words: what mentischat or the system says can hold a path,
    /// and a path has the person's name in it.
    fn for_page(&self, e: &Trouble) -> String {
        if !self.app.cfg.shared || e.permanent || e.code == "name_in_use" {
            return self.explain(e);
        }
        if unreachable(e) {
            return self.out_of_reach();
        }
        if replaced(e) {
            return format!("{} The details are in the terminal where this app runs.", self.not_the_same());
        }
        if let Some(own) = &e.shared {
            return own.clone();
        }
        let what = match e.code.as_str() {
            "bad_reply" => return UNREADABLE.into(),
            _ if e.message.contains("identity.key") => "mentischat can't use this app's key (identity.key).",
            _ => "mentischat reported a problem.",
        };
        format!("{what} The details are in the terminal where this app runs.")
    }

    fn explain(&self, e: &Trouble) -> String {
        if e.permanent {
            return e.message.clone();
        }
        let label = &self.app.cfg.watched.label;
        if unreachable(e) {
            let why = if self.app.cfg.watched.plain_joins { String::new() } else { format!(" ({})", e.message) };
            return self.out_of_reach() + &why;
        }
        if replaced(e) {
            return format!("{} If you know why, delete this file, and the page connects by itself: {}", self.not_the_same(), self.app.home.known_homes().display());
        }
        if e.code == "name_in_use" {
            return format!("Another copy of The Regulars is already watching {label}.");
        }
        format!("mentischat: {}", e.message)
    }

    fn out_of_reach(&self) -> String {
        let label = &self.app.cfg.watched.label;
        if self.app.cfg.watched.plain_joins {
            format!("Can't reach mentischat at {label}. Is it running? This page connects by itself once it is.")
        } else {
            format!("Can't reach mentischat at {label}. Check the address and that the server is up. This page connects by itself once it can.")
        }
    }

    fn not_the_same(&self) -> String {
        format!("The mentischat at {} isn't the one this app knew. Its data was reset, or something else is answering there.", self.app.cfg.watched.label)
    }

    /// Since 0.7 a mentischat has an identity. Its client saves that, and signs
    /// nothing when it finds another one. But on this machine it finds out only
    /// after it has put the name on the list of agents, so every try would
    /// leave one more name there. This looks before the client is asked. On
    /// another machine nothing gets on that list without a signature.
    async fn same_mentischat(&self) -> Outcome<()> {
        let Some(known) = self.app.home.identities().filter(|_| self.app.cfg.watched.plain_joins) else { return Ok(()) };
        let url = format!("{}/health", self.app.cfg.watched.url);
        if let Ok((200, said)) = fetch(Method::GET, &url, None, None, Duration::from_secs(10)).await {
            let id = json::read(&said).map(|v| text(&v["home"])).unwrap_or_default();
            if !id.is_empty() && !known.contains(&id) {
                return Err(Trouble::new("replaced", "not the mentischat this app knew"));
            }
        }
        Ok(())
    }

    fn save_life(&self, view: &mut View) {
        let life = view.saved();
        let mut saved = self.saved.lock().unwrap_or_else(PoisonError::into_inner);
        let now = life.to_string();
        if now != *saved {
            self.app.home.set_life(&life);
            *saved = now;
        }
    }

    fn me(&self) -> String {
        self.app.lock().view.me.clone().unwrap_or_default()
    }

    fn room(&self, name: &str) -> Option<Room> {
        self.app.lock().view.rooms.get(&lower(name)).cloned()
    }

    // ---- Signing in and joining rooms ---------------------------------------

    /// Take the name of the last run, or a free one. If the last run's name can
    /// no longer be proved (its key is gone), one new name is taken, once per start.
    async fn sign_in(&self, client: &MentisClient) -> Outcome<()> {
        self.same_mentischat().await?;
        let known = self.app.lock().view.me.clone();
        let first = known.clone().or_else(|| self.app.cfg.name.clone()).or_else(|| self.app.home.name());
        let renamed = self.kept.lock().unwrap_or_else(PoisonError::into_inner).renamed;
        let about = json!({
            "harness_name": "the-regulars",
            "harness_version": VERSION,
            "description": "Watch-only window that shows these agents and rooms to the person running them. It never sends messages.",
        });
        let named = take_name(client, &about, first.as_deref(), renamed).await?;
        let name = named.name;
        if let Some(lost) = named.lost {
            self.kept.lock().unwrap_or_else(PoisonError::into_inner).renamed = true;
            let notice = format!("{lost} belongs to another agent now, so this app is {name}. Private rooms that let {lost} in need to invite {name}.");
            log(&notice);
            self.app.lock().view.notice = Some(notice);
        }
        if self.app.home.name().as_ref() != Some(&name) {
            self.app.home.set_name(&name);
        }
        if known.as_ref() != Some(&name) {
            log(format!("signed in to {} as {name}", self.app.cfg.watched.label));
        }
        self.app.lock().view.me = Some(name);
        Ok(())
    }

    /// Every page of a list: mentischat pages with after=<next>.
    async fn all(&self, client: &MentisClient, tool: &str, key: &str, args: Value) -> Outcome<Vec<Value>> {
        let (mut out, mut after) = (Vec::new(), Value::Null);
        for _ in 0..50 {
            let mut args = args.clone();
            if given(&after) {
                args["after"] = after;
            }
            let mut page = client.ask(tool, args, 0).await?;
            out.extend_from_slice(list(&page, key));
            after = page["next"].take();
            if !given(&after) {
                break;
            }
        }
        Ok(out)
    }

    /// Rooms made on an unsigned mentischat take only a plain join or leave,
    /// which the client does not make.
    async fn plain(&self, method: Method, room: &str, who: &str, body: Option<Value>) -> Outcome<Value> {
        let url = format!("{}/rooms/{}/members{who}", self.app.cfg.watched.url, encoded(room));
        let gone = |e: String| Trouble::new("client_error", format!("daemon unreachable: {e}"));
        let (status, said) = fetch(method, &url, body.map(|b| b.to_string()), None, Duration::from_secs(10)).await.map_err(gone)?;
        let said = json::read(&said).map_err(gone)?;
        if !(200..300).contains(&status) || given(&said["error"]) {
            let code = said["error"].as_str().unwrap_or("error").to_string();
            let message = said["message"].as_str().filter(|m| !m.is_empty()).unwrap_or(&code).to_string();
            return Err(Trouble { code, message, body: said, permanent: false, shared: None });
        }
        Ok(said)
    }
    async fn plain_join(&self, room: &str) -> Outcome<Value> {
        self.plain(Method::POST, room, "", Some(json!({ "agent": self.me() }))).await
    }

    /// Join a room (again): the reply lists its members, and whether it took a
    /// plain join. That is tried once per room, and only for a room that
    /// mentischat lists for this app.
    async fn join(&self, client: &MentisClient, name: &str, plain: bool) -> Outcome<(Value, bool)> {
        if plain {
            return Ok((self.plain_join(name).await?, true));
        }
        let e = match client.ask("join_room", json!({ "agent": self.me(), "room": name }), 0).await {
            Ok(reply) => return Ok((reply, false)),
            Err(e) => e,
        };
        let tried = |f: &dyn Fn(&mut HashSet<String>) -> bool| f(&mut self.kept.lock().unwrap_or_else(PoisonError::into_inner).plain_tried);
        if e.code != "room_not_found" || !self.app.cfg.watched.plain_joins || !tried(&|t| t.insert(lower(name))) {
            return Err(e);
        }
        match self.plain_join(name).await {
            Ok(reply) => Ok((reply, true)),
            Err(e) => {
                if unreachable(&e) {
                    tried(&|t| t.remove(&lower(name)));
                }
                Err(e)
            }
        }
    }

    // ---- Leaving a room its agents have left --------------------------------

    /// How long an agent may stay quiet before mentischat drops it, in its own
    /// words. Only the one on this machine can be asked. Newer ones let the time be
    /// changed while they run, and go on naming the one they started with. So this
    /// is never more than a time shorter than anyone would set.
    async fn quiet_limit(&self) -> i64 {
        if !self.app.cfg.watched.plain_joins {
            return QUIET_MS;
        }
        let ask = json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": { "name": "the-regulars", "version": VERSION } } });
        let said = fetch(Method::POST, &format!("{}/mcp", self.app.cfg.watched.url), Some(ask.to_string()), Some("application/json, text/event-stream"), Duration::from_secs(5)).await;
        said.ok().and_then(|(_, text)| quiet_time(&text)).map_or(QUIET_MS, |ms| ms.min(QUIET_MS))
    }

    /// mentischat closes a room, with all that was said there, when its last member
    /// leaves. This app is a member too, so it leaves once the agents have, or the
    /// room would stay for good. But mentischat also drops agents that went quiet,
    /// and those may come back for what was said. So the app leaves only when none
    /// of them can have been dropped: each was heard from too recently for that,
    /// already when the app last saw them in the room. `was`: the room back then.
    async fn left_on_purpose(&self, was: &Room) -> bool {
        !was.members.is_empty() && {
            let quiet = now_ms() - was.heard;
            // In doubles, as JavaScript counts: half of an odd limit is not a whole number.
            (quiet as f64) < self.quiet_limit().await as f64 / 2.0
        }
    }

    /// False when the room is still there for this app.
    async fn close_empty(&self, client: &MentisClient, name: &str, plain: bool) -> Outcome<bool> {
        let me = self.me();
        let left = if plain {
            self.plain(Method::DELETE, name, &format!("/{}", encoded(&me)), None).await
        } else {
            client.ask("leave_room", json!({ "agent": me, "room": name }), 0).await
        };
        match left {
            Ok(_) => {
                log(format!("left #{name}, which its agents had left"));
                Ok(true)
            }
            Err(e) if ["client_gone", "unregistered", "rate_limited"].contains(&e.code.as_str()) || unreachable(&e) => Err(e),
            Err(e) => {
                log(format!("could not leave #{name}: {}", e.message));
                Ok(false)
            }
        }
    }

    // ---- Reading what is said -----------------------------------------------

    fn add_messages(&self, messages: &[Value], live: bool) {
        let mut state = self.app.lock();
        let added = state.view.add_messages(messages, live, now_ms());
        // First to the file: what `came` was given out must not be given again.
        if added.save {
            self.save_life(&mut state.view);
        }
        if !added.messages.is_empty() {
            state.pages.send("messages", &Value::Array(added.messages));
        }
    }

    /// False when the room's key is not here yet. `again`: the room was read
    /// before, so what is new in it came just now.
    async fn load_history(&self, client: &MentisClient, name: &str, mut again: bool) -> Outcome<bool> {
        let (mut got, mut before, mut whole) = (Vec::new(), None::<i64>, false);
        while got.len() < HISTORY_PER_ROOM {
            let mut args = json!({ "agent": self.me(), "room": name });
            if let Some(before) = before {
                args["before"] = json!(before);
            }
            let page = client.ask("history", args, 0).await?;
            let messages = list(&page, "messages");
            got.extend_from_slice(messages);
            before = text(&page["next"]).parse().ok().filter(|n| *n != 0);
            whole = before.is_none() || messages.is_empty();
            if whole {
                break;
            }
        }
        {
            // The page hears of this before it gets the messages. It is told only
            // when something changed: a round tells it the rest at its end.
            let state = &mut *self.app.lock();
            if state.view.started_over(name, &got) {
                log("mentischat started over without its earlier messages");
                state.view.forget();
                self.app.publish(state);
                again = false;
            } else if whole && state.view.holds_newest(name, &got) == Some(false) {
                if state.view.made_again(name) {
                    log(format!("#{name} was made again, so its earlier messages are gone"));
                }
                self.app.publish(state);
                again = false;
            }
        }
        self.app.lock().view.learn(&got);
        self.add_messages(&got, again);
        let state = self.app.lock();
        Ok(!got.iter().any(|m| state.view.undecoded(m)))
    }

    /// Reads a room again. What it can't decode yet, a later round tries again.
    async fn read_again(&self, client: &MentisClient, name: &str) -> Outcome<()> {
        let known = self.room(name);
        let again = known.as_ref().is_some_and(|r| r.full || r.again);
        let done = self.load_history(client, known.as_ref().map_or(name, |r| &r.room), again).await?;
        if let Some(r) = self.app.lock().view.rooms.get_mut(&lower(name)) {
            if !done {
                (r.full, r.again) = (false, again);
            } else if !r.full {
                // at: ask who is in there soon
                (r.full, r.again, r.locked, r.partial, r.problem, r.at) = (true, false, 0, None, None, 0);
            }
        }
        Ok(())
    }

    /// Messages as they arrive. One with a lower id than its room's newest is late,
    /// or the first of a mentischat that started over: the room itself knows.
    async fn receive(&self, client: &MentisClient, messages: &[Value]) -> Outcome<bool> {
        let (held, low) = {
            let view = &mut self.app.lock().view;
            (view.learn(messages), view.below_newest(messages))
        };
        let (mut failed, mut read) = (None, HashSet::new());
        for name in held.iter().chain(&low) {
            if read.insert(name) {
                if let Err(e) = self.read_again(client, name).await {
                    failed = Some(e);
                }
            }
        }
        self.add_messages(messages, true); // the inbox gives each message once, so also when that failed
        {
            let view = &mut self.app.lock().view;
            for m in messages {
                if view.undecoded(m) {
                    if let Some(r) = view.rooms.get_mut(&lower(m["room"].as_str().unwrap_or(""))) {
                        r.again |= r.full;
                        r.full = false;
                    }
                }
            }
        }
        match failed {
            Some(e) if e.code != "rate_limited" => Err(e),
            _ => Ok(!held.is_empty()),
        }
    }

    // ---- Agents and rooms ---------------------------------------------------

    async fn refresh(&self, client: &MentisClient) -> Outcome<()> {
        let agents = self.all(client, "list_agents", "agents", json!({})).await?;
        let is_me = |a: &Value| lower(a["name"].as_str().unwrap_or("")) == lower(&self.me());
        // Dropped from the roster (idle too long, or removed): sign in again.
        if !agents.iter().any(is_me) {
            self.sign_in(client).await?;
        }
        let listed = self.all(client, "list_rooms", "rooms", json!({ "agent": self.me() })).await?;
        let others = agents.iter().filter(|a| !is_me(a))
            .map(|a| Agent { name: text(&a["name"]), last_seen: text(&a["lastSeen"]), model: model_word(a) }).collect();
        self.app.lock().view.agents = others;
        let (now, mut present) = (now_ms(), HashSet::new());
        for r in &listed {
            present.insert(lower(&text(&r["room"])));
            self.refresh_room(client, r, now).await?;
        }
        let view = &mut self.app.lock().view;
        let gone: Vec<_> = view.rooms.keys().filter(|k| !present.contains(*k)).cloned().collect();
        for k in gone {
            view.rooms.shift_remove(&k);
            view.clear.remove(&k);
        }
        Ok(())
    }

    /// One room of the list. An error means that the whole round has failed.
    async fn refresh_room(&self, client: &MentisClient, r: &Value, now: i64) -> Outcome<()> {
        let name = text(&r["room"]);
        let (k, public, joined, count) = (lower(&name), !given(&r["private"]), given(&r["joined"]), r["members"].as_i64().unwrap_or(0));
        let put = |room: Room| { self.app.lock().view.rooms.insert(k.clone(), room); };
        let known = {
            let view = &mut self.app.lock().view;
            let known = view.rooms.get_mut(&k).map(|r| { r.public = public; r.clone() });
            if let Some(was) = &known {
                let due = if was.problem.is_some() || was.partial.is_some() { now - was.at > self.room_retry_ms }
                    else { !was.full || !joined || was.listed != count || now - was.at > MEMBERS_MAX_AGE_MS };
                if !due {
                    if !was.members.is_empty() {
                        let heard = view.heard_from(&was.members);
                        view.rooms[&k].heard = heard;
                    }
                    return Ok(());
                }
            }
            known
        };
        let (tries, again) = known.as_ref().map_or((0, false), |r| (r.locked, r.again));
        let fresh = Room { room: name.clone(), public, at: now, ..Room::default() };
        let fatal = |e: &Trouble| e.code == "client_gone" || e.code == "unregistered" || unreachable(e);
        let asked = async {
            let (reply, plain) = self.join(client, &name, known.as_ref().is_some_and(|r| r.plain)).await?;
            let me = lower(&self.me());
            let members: Vec<String> = list(&reply, "members").iter().map(text).filter(|n| lower(n) != me).collect();
            if let (true, true, Some(was)) = (joined, members.is_empty(), &known) {
                if self.left_on_purpose(was).await && self.close_empty(client, &name, plain).await? {
                    return Ok(None);
                }
            }
            Ok(Some((members, plain)))
        }.await;
        match asked {
            Ok(None) => {
                self.app.lock().view.rooms.shift_remove(&k);
                return Ok(());
            }
            Ok(Some((members, plain))) => {
                let heard = self.app.lock().view.heard_from(&members);
                put(Room { members, heard, plain, full: joined && known.as_ref().is_some_and(|r| r.full), listed: if joined { count } else { count + 1 }, ..fresh.clone() });
                if !joined {
                    log(format!("joined #{name}"));
                }
            }
            Err(e) if fatal(&e) => return Err(e),
            Err(e) if e.code == "rate_limited" => return Ok(()), // try on a later round
            // Joining again is only a way to ask who is in there, and an encrypted
            // room answers it once. The app is still a member and reads on.
            Err(_) if joined => put(Room { unasked: true, at: now, listed: count, ..known.clone().filter(|r| r.problem.is_none()).unwrap_or(fresh.clone()) }),
            Err(e) => {
                // The plain join is tried once, so a later round only sees "not found":
                // keep the reason the first round gave.
                let before = known.and_then(|r| r.problem);
                let problem = before.clone().filter(|_| e.code == "room_not_found").unwrap_or_else(|| room_problem(&name, &e, self.app.cfg.shared));
                if before.as_ref() != Some(&problem) {
                    log(room_problem(&name, &e, false));
                }
                put(Room { problem: Some(problem), ..fresh });
                return Ok(());
            }
        }
        // New to this run (the app may have joined in an earlier run), or joined
        // again: fill in what the room already holds. When that fails, a later round tries again.
        {
            let view = &mut self.app.lock().view;
            let Some(here) = view.rooms.get_mut(&k) else { return Ok(()) };
            (here.locked, here.again) = (tries, again);
            if here.full {
                return Ok(());
            }
        }
        match self.load_history(client, &name, again).await {
            Ok(full) => {
                let view = &mut self.app.lock().view;
                let me = view.me.clone().unwrap_or_default();
                let readable = view.feed.iter().any(|e| lower(&e.room) == k);
                let Some(here) = view.rooms.get_mut(&k) else { return Ok(()) };
                here.full = full;
                if full {
                    (here.locked, here.again, here.partial) = (0, false, None);
                    return Ok(());
                }
                here.locked = tries + 1;
                // The key can be on its way. After a few rounds, say so and ask less often.
                if here.locked > LOCKED_TRIES {
                    // What can be read in a room that is not clear came out of its encryption.
                    if readable {
                        here.partial = Some(format!("This app can't read some messages in this encrypted room yet. If it stays like this, invite {me} to the room again."));
                    } else {
                        let problem = format!("What is in #{name} looks encrypted, so this app isn't showing it. It keeps checking. If the room is encrypted, inviting {me} again can help.");
                        *here = Room { again, locked: here.locked, problem: Some(problem), ..fresh };
                    }
                }
            }
            Err(e) if fatal(&e) => return Err(e),
            Err(e) if e.code == "rate_limited" => {}
            Err(e) => {
                let problem = format!("This app can't read what was said in #{name}");
                let said = format!("{problem}: {}", if e.code == "bad_reply" { UNREADABLE } else { &e.message });
                if self.app.cfg.shared && known.as_ref().and_then(|r| r.problem.as_ref()) != Some(&format!("{problem}.")) {
                    log(said);
                }
                put(Room { problem: Some(if self.app.cfg.shared { format!("{problem}.") } else { format!("{problem}: {}", e.message) }), ..fresh });
            }
        }
        Ok(())
    }

    // ---- The loop -----------------------------------------------------------

    fn shared_name(&self) -> String {
        format!("Another program is connected to mentischat as {}, so new messages may be missing here. Close it, and this page catches up within about a minute.", self.me())
    }

    /// Keep one client signed in and up to date until it stops or gives up.
    /// Returns why it did.
    async fn watch(&self, client: &MentisClient) -> Trouble {
        let mut at = Loop::default();
        loop {
            let Err(e) = self.round(client, &mut at).await else { continue };
            if e.code == "client_gone" || e.permanent {
                return e;
            }
            if e.code == "inbox_leased" || e.code == "name_shared" {
                let blocked = self.shared_name();
                self.app.change(|s| s.view.blocked = Some(blocked));
            } else {
                // An answer that can't be read may hold what someone said.
                let line = if e.code == "bad_reply" { UNREADABLE.into() } else { self.explain(&e) };
                if !unreachable(&e) && line != at.logged {
                    log(&line);
                    at.logged = line;
                }
                let page = self.for_page(&e);
                self.app.change(|s| {
                    s.view.live = false;
                    s.view.error = Some(page);
                });
                // unauthorized: what a server for other machines says to a name it doesn't know.
                if ["unregistered", "register_first", "unauthorized"].contains(&e.code.as_str()) {
                    at.signed_in = false;
                }
                at.refresh = 0;
            }
            sleep(Duration::from_secs(2)).await;
        }
    }

    async fn round(&self, client: &MentisClient, at: &mut Loop) -> Outcome<()> {
        if !at.signed_in {
            self.sign_in(client).await?;
            (at.signed_in, at.refresh) = (true, 0);
        }
        if now_ms() >= at.refresh {
            self.refresh(client).await?;
            self.save_life(&mut self.app.lock().view);
            at.refresh = now_ms() + REFRESH_MS;
        }
        self.app.change(|s| {
            s.view.live = true;
            s.view.error = None;
        });
        at.logged.clear();
        // New messages: the client holds the live stream, and answers the
        // moment one arrives.
        let wait = if at.more { 0 } else { (at.refresh - now_ms()).max(0) };
        let page = client.ask("check_inbox", json!({ "agent": self.me(), "wait_ms": wait, "limit": 100 }), wait as u64).await?;
        if self.receive(client, list(&page, "messages")).await? {
            at.refresh = 0;
        }
        at.more = page["remaining"].as_f64().unwrap_or(0.0) > 0.0;
        let shared = list(&page, "warnings").iter().any(|w| w.as_str().is_some_and(|w| w.starts_with("name_shared")));
        // Messages that went to the other program, or were dropped, are still
        // in the rooms' history.
        let blocked = self.app.lock().view.blocked.is_some();
        if given(&page["skipped"]) || (blocked && !shared) {
            let names: Vec<_> = self.app.lock().view.rooms.keys().cloned().collect();
            for name in names {
                if self.room(&name).is_some_and(|r| r.problem.is_none() && r.full) {
                    self.read_again(client, &name).await?;
                }
            }
        }
        let blocked = shared.then(|| self.shared_name());
        self.app.lock().view.blocked = blocked;
        Ok(())
    }
}

#[derive(Default)]
struct Loop {
    signed_in: bool,
    /// When agents and rooms are asked for next.
    refresh: i64,
    /// The inbox holds more than it gave.
    more: bool,
    /// The trouble that the log has already.
    logged: String,
}

/// `shared`: only in this app's own words, see `for_page`.
fn room_problem(name: &str, e: &Trouble, shared: bool) -> String {
    match e.code.as_str() {
        "signature_required" => format!("#{name} was made before this mentischat required signatures, so nobody new can join it. Make the room again to see it here. (signature_required)"),
        "room_paused" => format!("#{name} is paused, so this app can't join it yet."),
        _ if shared => format!("This app can't join #{name}."),
        _ => format!("This app can't join #{name}: {}", e.message),
    }
}

/// The time in "… idle for 24 hours is dropped from the roster".
fn quiet_time(said: &str) -> Option<i64> {
    said.match_indices(" is dropped from the roster").find_map(|(at, _)| {
        let mut words = said[..at].rsplitn(4, ' ');
        let (unit, number, word) = (words.next()?, words.next()?, words.next()?);
        words.next().filter(|_| word == "for" && number.bytes().all(|b| b.is_ascii_digit()))?;
        let ms = match unit.strip_suffix('s').unwrap_or(unit) {
            "second" => 1000,
            "minute" => 60_000,
            "hour" => 3_600_000,
            "day" => 86_400_000,
            _ => return None,
        };
        Some(number.parse::<i64>().ok()?.saturating_mul(ms))
    })
}

/// A name as part of an address, as encodeURIComponent writes it.
fn encoded(name: &str) -> String {
    name.bytes().map(|b| match b {
        b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')' => (b as char).to_string(),
        _ => format!("%{b:02X}"),
    }).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_shared_page_gets_only_this_apps_own_words() {
        let root = std::env::temp_dir().join(format!("regulars-watch-{}", uuid::Uuid::new_v4()));
        let watcher = |shared: bool, server: &str| {
            let host = |name: &str| (shared && name == "REGULARS_HOST").then(|| "0.0.0.0".to_string());
            let Ok(crate::config::Asked::Run(cfg)) = crate::config::read(["--server", server].map(String::from), host) else { panic!() };
            let home = crate::home::Home::at(&cfg.watched.url, &root).unwrap();
            Watcher::new(App::new(*cfg, home))
        };
        let path = "/Users/zq/x";
        let own = Trouble { shared: Some("mentischat could not be started: why".into()), ..Trouble::new("client_gone", format!("mentischat could not be started: why ({path})")) };
        for (server, reach) in [("127.0.0.1:1", "Is it running?"), ("https://far.example:1", "Check the address")] {
            let (here, shared) = (watcher(false, server), watcher(true, server));
            for (e, says) in [
                (own.clone(), "mentischat could not be started: why"),
                (Trouble::new("client_error", format!("storage: {path}/identity.key: wrong length")), "mentischat can't use this app's key (identity.key). The details are in the terminal where this app runs."),
                (Trouble::new("client_gone", format!("can't read {path}")), "mentischat reported a problem. The details are in the terminal where this app runs."),
                (Trouble::new(path, path), "mentischat reported a problem. The details are in the terminal where this app runs."),
                (Trouble::new("bad_reply", path), UNREADABLE),
                (Trouble::new("client_error", format!("server presents home id 1, pinned 2 in {path}")), &format!("The mentischat at {} isn't the one this app knew. Its data was reset, or something else is answering there. The details are in the terminal where this app runs.", here.app.cfg.watched.label)),
            ] {
                assert_eq!(shared.for_page(&e), says);
                assert!(here.for_page(&e).contains(if replaced(&e) { "delete this file" } else { path }), "{e:?}");
            }
            let away = shared.for_page(&Trouble::new("client_error", format!("daemon unreachable: {path}")));
            assert!(away.contains(reach) && !away.contains(path), "{away}");
            let given_up = Trouble { permanent: true, ..Trouble::new("no_name", "Start the app again.") };
            assert_eq!(shared.for_page(&given_up), "Start the app again.");
        }
        let e = Trouble::new(path, path);
        assert_eq!((room_problem("lab", &e, true).as_str(), room_problem("lab", &e, false)), ("This app can't join #lab.", format!("This app can't join #lab: {path}")));
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn how_long_agents_may_stay_quiet() {
        for (said, ms) in [
            ("An agent idle for 24 hours is dropped from the roster.", Some(86_400_000)),
            ("a\\nidle for 1 second is dropped from the roster, and for 9 days is dropped from the roster", Some(1000)),
            ("x for 90 minutes is dropped from the roster", Some(5_400_000)),
            ("for ever is dropped from the roster. Idle for 2 days is dropped from the roster", Some(172_800_000)),
            ("idle for a week is dropped from the roster", None),
            ("idle for 24 hours is kept", None),
            ("", None),
        ] {
            assert_eq!(quiet_time(said), ms, "{said}");
        }
    }

    #[test]
    fn names_in_addresses() {
        assert_eq!(encoded("lab-1.x_y"), "lab-1.x_y");
        assert_eq!(encoded("a/b ?é"), "a%2Fb%20%3F%C3%A9");
    }
}
