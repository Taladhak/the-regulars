//! What the app knows about mentischat: agents, rooms and messages. No I/O and
//! no clock here; whoever calls says what time it is.

use std::collections::{HashMap, HashSet};

use indexmap::IndexMap;
use serde_json::{json, Map, Value};
use uuid::Uuid;

use crate::json;
use crate::tools::{lower, parse_time, text};

/// How many messages are kept, and how many of each room whatever happens.
pub const FEED_MAX: usize = 2000;
pub const KEEP_PER_ROOM: usize = 20;
pub const LATE_MAX: usize = 1000;

#[derive(Debug, Clone, PartialEq)]
pub struct Agent {
    pub name: String,
    /// As mentischat wrote it.
    pub last_seen: String,
    pub model: &'static str,
}

/// A room mentischat lists for this app.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Room {
    pub room: String,
    pub public: bool,
    pub members: Vec<String>,
    /// How many members the list said it has, this app included.
    pub listed: i64,
    /// When it was last asked who is in there.
    pub at: i64,
    /// When the quietest of its members was last heard from. 0: unknown.
    pub heard: i64,
    /// Made on an unsigned mentischat, so it takes a plain join and leave.
    pub plain: bool,
    /// What was said there has been read.
    pub full: bool,
    /// It no longer says who is in there.
    pub unasked: bool,
    /// Rounds in which its key was still missing.
    pub locked: u32,
    /// It was read before, so what is new in it came just now.
    pub again: bool,
    pub partial: Option<String>,
    pub problem: Option<String>,
}

/// The newest message known from a room.
#[derive(Debug, Clone, PartialEq)]
pub struct Mark {
    pub id: i64,
    pub at: String,
}

/// A message as the page draws it.
#[derive(Debug, Clone, PartialEq)]
pub struct Message {
    pub came: Option<i64>,
    pub seq: i64,
    pub id: String,
    pub at: String,
    pub from: String,
    pub room: String,
    pub text: Option<String>,
    pub encrypted: bool,
    pub verified: bool,
}

impl Message {
    /// As the page gets it. `came` is left out when there is none.
    fn json(&self) -> Value {
        let mut out = Map::new();
        if let Some(came) = self.came {
            out.insert("came".into(), came.into());
        }
        let Value::Object(rest) = json!({
            "seq": self.seq,
            "id": self.id,
            "kind": "sent",
            "at": self.at,
            "from": self.from,
            "to": null,
            "room": self.room,
            "text": self.text,
            "encrypted": self.encrypted,
            "verified": self.verified,
        }) else { return Value::Null };
        out.extend(rest);
        Value::Object(out)
    }

    fn key(&self) -> String {
        format!("{} {}", self.id, self.at)
    }
}

/// What the state says that was decided at the start.
pub struct About<'a> {
    pub title: &'a str,
    pub server: &'a str,
}

/// What `add_messages` did.
#[derive(Debug, Default)]
pub struct Added {
    /// The new ones, as the page gets them, in the order they were given.
    pub messages: Vec<Value>,
    /// `life.json` should be saved now.
    pub save: bool,
}

/// Every map is keyed by the room's name in lower case.
pub struct View {
    pub me: Option<String>,
    pub agents: Vec<Agent>,
    pub rooms: IndexMap<String, Room>,
    /// Rooms known not to be encrypted: see `learn`.
    pub clear: HashSet<String>,
    /// Oldest first.
    pub feed: Vec<Message>,
    /// `id createdAt` of the messages in the feed.
    pub ids: HashSet<String>,
    /// Changes when mentischat lost its data, so that its ids mean other messages.
    pub life: String,
    /// Each room's newest message, also from earlier runs.
    pub marks: IndexMap<String, Mark>,
    /// The last id of an older room that had the same name: see `made_again`.
    pub cuts: IndexMap<String, i64>,
    /// `id createdAt` -> came, for each message that came after one with a higher id.
    pub late: IndexMap<String, i64>,
    /// The highest `came` given out. It only goes up, also between runs.
    pub last_came: i64,
    /// Signed in, and mentischat is answering.
    pub live: bool,
    /// Why it is not, in plain words.
    pub error: Option<String>,
    /// The mentischat program is missing.
    pub install: bool,
    /// Another program shares this app's name.
    pub blocked: Option<String>,
    /// Something the person should know, not an error.
    pub notice: Option<String>,
}

// ---- One message, as mentischat wrote it ------------------------------------

fn id_text(m: &Value) -> String {
    json::whole(&m["id"]).map_or_else(|| text(&m["id"]), |id| id.to_string())
}

/// Its id as a number: mentischat writes it as text.
fn number(m: &Value) -> Option<i64> {
    m["id"].as_str().map_or_else(|| json::whole(&m["id"]), |id| id.trim().parse().ok())
}

fn id_of(m: &Value) -> String {
    format!("{} {}", id_text(m), text(&m["createdAt"]))
}

/// The room it was said in. None for mail to this app itself.
fn room_of(m: &Value) -> Option<String> {
    if m["room"].as_f64() == Some(0.0) {
        return None;
    }
    Some(text(&m["room"])).filter(|r| !r.is_empty())
}

/// The key of its room in every map.
fn key_of(m: &Value) -> String {
    lower(&room_of(m).unwrap_or_default())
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

/// What an encrypted room looks like to a client that has no key for it yet.
/// Those rooms are always private: in a public one it is only someone's words,
/// and so it is in a private one that is known not to be encrypted.
/// The client leaves verified off what it decrypted, so that is always words.
fn coded(m: &Value) -> bool {
    m["verified"].is_boolean() && m["body"].as_str().is_some_and(looks_coded)
}

/// `/^mls\/1 (commit|app) \d+ \S+$/`, with JavaScript's idea of a space.
fn looks_coded(body: &str) -> bool {
    let Some(rest) = body.strip_prefix("mls/1 ") else { return false };
    let Some(rest) = rest.strip_prefix("commit ").or_else(|| rest.strip_prefix("app ")) else { return false };
    let Some((digits, rest)) = rest.split_once(' ') else { return false };
    // Rust and JavaScript disagree about these two.
    let space = |c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}');
    !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()) && !rest.is_empty() && !rest.contains(space)
}

impl View {
    /// `saved`: what `saved()` gave in an earlier run, or null.
    pub fn new(saved: &Value) -> View {
        let entries = |field: &str| saved[field].as_object().into_iter().flatten();
        let late: IndexMap<String, i64> = entries("late").filter_map(|(id, came)| Some((id.clone(), json::whole(came)?))).collect();
        View {
            me: None,
            agents: Vec::new(),
            rooms: IndexMap::new(),
            clear: HashSet::new(),
            feed: Vec::new(),
            ids: HashSet::new(),
            life: saved["life"].as_str().filter(|l| !l.is_empty()).map_or_else(|| Uuid::new_v4().to_string(), String::from),
            marks: entries("marks").filter_map(|(room, m)| Some((room.clone(), Mark { id: json::whole(&m["id"])?, at: text(&m["at"]) }))).collect(),
            cuts: IndexMap::new(),
            last_came: late.values().copied().chain(json::whole(&saved["came"])).fold(0, i64::max),
            late,
            live: false,
            error: None,
            install: false,
            blocked: None,
            notice: None,
        }
    }

    /// Who is in a room that no longer says so: the agents who have spoken there.
    fn speakers(&self, room: &str) -> Vec<&str> {
        let room = lower(room);
        let spoke: HashSet<String> = self.feed.iter().filter(|e| lower(&e.room) == room).map(|e| lower(&e.from)).collect();
        self.agents.iter().map(|a| a.name.as_str()).filter(|n| spoke.contains(&lower(n))).collect()
    }

    /// The state as the page gets it.
    pub fn snapshot(&self, about: &About, now: i64) -> Value {
        let some = |text: &Option<String>| text.clone().filter(|t| !t.is_empty());
        let agents: Vec<Value> = self.agents.iter().map(|a| {
            // Rounded to the nearest second, and a half up.
            let ago = parse_time(&a.last_seen).map(|seen| now.saturating_sub(seen).saturating_add(500).div_euclid(1000).max(0));
            json!({ "name": a.name, "seenSecsAgo": ago, "model": a.model })
        }).collect();
        let rooms: Vec<Value> = self.rooms.values().map(|r| {
            let members = if r.unasked { self.speakers(&r.room) } else { r.members.iter().map(String::as_str).collect() };
            json!({
                "room": r.room,
                "public": r.public,
                "problem": some(&r.problem),
                "partial": some(&r.partial),
                "after": self.cuts.get(&lower(&r.room)).copied().unwrap_or(0),
                "members": members.iter().map(|agent| json!({ "agent": agent })).collect::<Vec<_>>(),
            })
        }).collect();
        json!({
            "title": about.title,
            "viewer": self.me,
            "server": about.server,
            "life": self.life,
            "connected": self.live && some(&self.blocked).is_none(),
            "error": some(&self.error).or_else(|| self.blocked.clone()),
            "install": self.install.then_some("cargo install mentischat"),
            "notice": self.notice,
            "agents": agents,
            "rooms": rooms,
        })
    }

    /// Every message, as the page gets them.
    pub fn feed_json(&self) -> Value {
        self.feed.iter().map(Message::json).collect()
    }

    /// Notes which rooms turn out not to be encrypted. Returns the names of
    /// those where something was held back until now.
    ///
    /// The client says whether it could confirm the sender (verified) of
    /// messages that are not encrypted, and only of those. One that can be
    /// read is proof that its room is not encrypted.
    pub fn learn(&mut self, list: &[Value]) -> Vec<String> {
        let mut held = Vec::new();
        for m in list {
            let Some(room) = room_of(m) else { continue };
            let k = lower(&room);
            if !m["verified"].is_boolean() || !m["body"].is_string() || truthy(&m["encrypted"]) || coded(m) || self.clear.contains(&k) {
                continue;
            }
            if self.rooms.get(&k).is_some_and(|r| !r.full) {
                held.push(room);
            }
            self.clear.insert(k);
        }
        held
    }

    /// Whether this message is still coded, for lack of the room's key.
    pub fn undecoded(&self, message: &Value) -> bool {
        if !coded(message) {
            return false;
        }
        let k = key_of(message);
        !self.rooms.get(&k).is_some_and(|r| r.public) && !self.clear.contains(&k)
    }

    /// A mentischat message as the page draws it. verified is false when the
    /// client could not confirm who sent it; encrypted rooms prove it themselves.
    /// came is set on a message that arrived while the app was watching, and only
    /// goes up. The page needs it for one that arrives after others with a higher
    /// id, so for those it is kept between runs.
    fn entry(&mut self, m: &Value, room: String, live: bool, now: i64) -> Message {
        let mut came = self.late.get(&id_of(m)).copied().filter(|came| *came != 0);
        if came.is_none() && live {
            self.last_came = self.last_came.saturating_add(1).max(now);
            came = Some(self.last_came);
        }
        Message {
            came,
            seq: number(m).unwrap_or(0),
            id: id_text(m),
            at: text(&m["createdAt"]),
            from: text(&m["from"]),
            room,
            text: m["body"].as_str().map(String::from),
            encrypted: truthy(&m["encrypted"]),
            verified: m["verified"] != false,
        }
    }

    /// Takes in what is said in rooms, once. `live`: it arrived while watching.
    ///
    /// Only what is said in rooms. Mail to this app itself, such as the welcome
    /// mentischat sends every new agent, is not part of anyone's conversation.
    pub fn add_messages(&mut self, list: &[Value], live: bool, now: i64) -> Added {
        let mut added = Vec::new();
        let (top, late) = (self.marks.values().map(|m| m.id).fold(0, i64::max), self.late.len());
        for m in list {
            let Some(room) = room_of(m) else { continue };
            if self.undecoded(m) || !self.ids.insert(id_of(m)) {
                continue;
            }
            let k = lower(&room);
            let e = self.entry(m, room, live, now);
            // One without a number can be shown, but says nothing about the order.
            if number(m).is_some() {
                if let Some(came) = e.came.filter(|_| live && e.seq < top) {
                    self.late.insert(e.key(), came);
                }
                if self.marks.get(&k).is_none_or(|mark| e.seq > mark.id) {
                    self.marks.insert(k, Mark { id: e.seq, at: e.at.clone() });
                }
            }
            added.push(e.json());
            self.feed.push(e);
        }
        if added.is_empty() {
            return Added::default();
        }
        self.feed.sort_by_key(|e| e.seq);
        self.trim();
        Added { messages: added, save: self.late.len() > late }
    }

    /// Drops the oldest messages above FEED_MAX. The newest of every room stay,
    /// however busy the others are.
    fn trim(&mut self) {
        let mut extra = self.feed.len().saturating_sub(FEED_MAX);
        if extra == 0 {
            return;
        }
        let mut newer: HashMap<String, usize> = HashMap::new();
        let mut keep: Vec<bool> = self.feed.iter().rev().map(|e| {
            let n = newer.entry(lower(&e.room)).or_default();
            *n += 1;
            *n <= KEEP_PER_ROOM
        }).collect();
        let ids = &mut self.ids;
        self.feed.retain(|e| {
            if keep.pop() == Some(true) || extra == 0 {
                return true;
            }
            extra -= 1;
            ids.remove(&e.key());
            false
        });
    }

    /// The names of the rooms in which one of these is new and has no higher
    /// id than the newest known there, each once, in their order.
    pub fn below_newest(&self, list: &[Value]) -> Vec<String> {
        let mut low = Vec::new();
        for m in list {
            let Some(room) = room_of(m) else { continue };
            let newest = self.marks.get(&lower(&room)).map_or(0, |mark| mark.id);
            if number(m).is_some_and(|id| id <= newest) && !self.ids.contains(&id_of(m)) && !low.contains(&room) {
                low.push(room);
            }
        }
        low
    }

    /// Whether the newest message known is still in this room's history.
    /// None when none is known.
    pub fn holds_newest(&self, room: &str, history: &[Value]) -> Option<bool> {
        let mark = self.marks.get(&lower(room))?;
        Some(history.iter().any(|m| number(m) == Some(mark.id) && text(&m["createdAt"]) == mark.at))
    }

    /// Whether this room's history shows that mentischat counts from 1 again.
    ///
    /// mentischat's ids only go up, unless it lost its data and counts from 1
    /// again. A time can't tell the two apart, because a clock can be set back.
    /// The room can: it still holds the newest message this app knows from it,
    /// or it holds others with ids that low and not that one.
    pub fn started_over(&self, room: &str, history: &[Value]) -> bool {
        let Some(mark) = self.marks.get(&lower(room)) else { return false };
        history.iter().any(|m| number(m).is_some_and(|id| id <= mark.id)) && self.holds_newest(room, history) == Some(false)
    }

    /// Everything known is from before mentischat lost its data, so every room
    /// is read again.
    pub fn forget(&mut self) {
        self.life = Uuid::new_v4().to_string();
        self.feed.clear();
        self.ids.clear();
        self.marks.clear();
        self.cuts.clear();
        self.late.clear();
        self.clear.clear();
        for r in self.rooms.values_mut() {
            r.full = false;
        }
    }

    /// This room was deleted and made again. False when that was known.
    ///
    /// What was said in the old one went with it, here and on the page.
    pub fn made_again(&mut self, room: &str) -> bool {
        // Its mark stays until something newer is said. An empty room looks the
        // same when mentischat lost its data, and only the next id tells: see
        // `receive` in watch.rs.
        let k = lower(room);
        let Some(id) = self.marks.get(&k).map(|mark| mark.id) else { return false };
        let (ids, late) = (&mut self.ids, &mut self.late);
        self.feed.retain(|e| {
            let old = lower(&e.room) == k && e.seq <= id;
            if old {
                ids.remove(&e.key());
                late.shift_remove(&e.key());
            }
            !old
        });
        self.clear.remove(&k);
        self.cuts.insert(k, id) != Some(id)
    }

    /// When the quietest of these agents was last heard from: 0 if unknown.
    pub fn heard_from(&self, names: &[String]) -> i64 {
        names.iter().map(|n| {
            let agent = self.agents.iter().find(|a| lower(&a.name) == lower(n));
            agent.and_then(|a| parse_time(&a.last_seen)).unwrap_or(0)
        }).min().unwrap_or(0)
    }

    /// What `life.json` should hold: `{ life, came, marks, late }`, after
    /// dropping what is not worth keeping.
    pub fn saved(&mut self) -> Value {
        // The oldest go first, and no room that is there now.
        if self.marks.len() > 500 {
            let (mut extra, rooms) = (self.marks.len() - 400, &self.rooms);
            self.marks.retain(|k, _| {
                let stays = extra == 0 || rooms.contains_key(k);
                extra -= usize::from(!stays);
                stays
            });
        }
        self.late.drain(..self.late.len().saturating_sub(LATE_MAX));
        let marks: Map<String, Value> = self.marks.iter().map(|(k, m)| (k.clone(), json!({ "id": m.id, "at": m.at }))).collect();
        let late: Map<String, Value> = self.late.iter().map(|(id, came)| (id.clone(), json!(came))).collect();
        json!({ "life": self.life, "came": self.last_came, "marks": marks, "late": late })
    }
}

// The expected values come from running version 2, the one for Node, on the same input.
#[cfg(test)]
mod tests {
    use super::*;

    fn msg(id: i64, room: &str) -> Value {
        json!({ "id": id.to_string(), "room": room, "from": "Ada", "createdAt": format!("t{id}"), "body": "hi", "verified": true })
    }
    fn empty() -> View {
        View::new(&Value::Null)
    }
    fn room(name: &str) -> Room {
        Room { room: name.into(), ..Room::default() }
    }
    fn seqs(v: &View) -> Vec<i64> {
        v.feed.iter().map(|e| e.seq).collect()
    }
    fn cames(v: &View) -> Vec<(i64, Option<i64>)> {
        v.feed.iter().map(|e| (e.seq, e.came)).collect()
    }
    fn saved_nine() -> Value {
        json!({ "life": "L", "marks": { "a": { "id": 9, "at": "t9" } } })
    }
    const ABOUT: About = About { title: "T", server: "S:1" };

    #[test]
    fn what_counts_as_coded() {
        for yes in ["mls/1 commit 3 abc", "mls/1 app 12 x=", "mls/1 app 12 é", "mls/1 app 1 a\u{85}b", "mls/1 app 1 a\u{180e}b"] {
            assert!(looks_coded(yes), "{yes:?}");
        }
        for no in [
            "mls/1 app 1 a\u{feff}b", "mls/1 app 1 a\u{a0}b", "mls/1 app 1 a\u{2028}b", "mls/1 app 1 x\n", "\nmls/1 app 1 x", "mls/1 app 1 x y", "mls/1 app  1 x",
            "mls/1 app 1  x", "mls/1 app 1 ", "mls/1 app \u{661} x", "mls/1 app x x", "mls/1 join 1 x", "mls/2 app 1 x", "xmls/1 app 1 x", "mls/1 app 1", "",
        ] {
            assert!(!looks_coded(no), "{no:?}");
        }
        let v = empty();
        assert!(v.undecoded(&json!({ "room": "a", "verified": false, "body": "mls/1 app 1 x" })));
        assert!(!v.undecoded(&json!({ "room": "a", "body": "mls/1 app 1 x" })), "decrypted, so these are words");
    }

    #[test]
    fn coded_messages_are_held_back_until_the_room_is_known_to_be_clear() {
        let mut v = empty();
        v.rooms.insert("lab".into(), room("Lab"));
        v.rooms.insert("hall".into(), Room { public: true, ..room("Hall") });
        v.rooms.insert("read".into(), Room { full: true, ..room("Read") });
        let coded = |id: i64, room: &str| json!({ "id": id, "room": room, "from": "Ada", "createdAt": "t", "body": "mls/1 app 1 x", "verified": true });
        // In a public room it is only someone's words.
        let list = [coded(1, "LAB"), coded(2, "hall"), coded(3, "read")];
        assert!(v.learn(&list).is_empty() && v.clear.is_empty());
        assert_eq!(v.add_messages(&list, true, 1).messages.len(), 1);
        assert_eq!(seqs(&v), [2]);
        assert!(!v.ids.contains("1 t"), "it can still come in later");
        // Neither of these proves anything: no word from the client, or decrypted.
        assert!(v.learn(&[json!({ "room": "lab", "body": "x" }), json!({ "room": "lab", "body": "x", "verified": true, "encrypted": true }), json!({ "room": "lab", "verified": true })]).is_empty());
        assert!(v.clear.is_empty());
        // The names come back as they are written there, for rooms not read yet.
        assert_eq!(v.learn(&[msg(4, "lAb"), msg(5, "lab"), msg(6, "read"), msg(7, "elsewhere")]), ["lAb"]);
        assert_eq!(v.clear.len(), 3);
        assert_eq!(v.add_messages(&list, true, 1).messages.len(), 2);
        assert_eq!(seqs(&v), [1, 2, 3]);
    }

    #[test]
    fn odd_messages_spoil_nothing() {
        let list = json::read(r#"[null, 5, "x", [], {},
            {"id":7,"room":"a","from":"Ada","createdAt":"t","body":5,"encrypted":1,"verified":null},
            {"id":"8","room":"A","from":"Bo","createdAt":"t","body":"x","encrypted":"","verified":false},
            {"id":"9","room":"0","createdAt":"t"},
            {"id":"10","room":0}, {"id":"11"}, {"id":"12","room":null}, {"id":"13","room":""}, {"id":"13","room":{"a":1}},
            {"id":"nope","room":"a","from":"Cy","createdAt":"t","body":"y"},
            {"id":"14","room":5,"from":"Cy","createdAt":"t","body":"z"},
            {"id":"7","room":"b","createdAt":"t"}]"#).unwrap();
        let list = list.as_array().unwrap();
        let mut v = empty();
        assert!(v.learn(list).is_empty());
        assert!(!v.started_over("a", list));
        let added = v.add_messages(list, false, 1);
        assert_eq!(added.messages.iter().map(|m| m["id"].as_str().unwrap()).collect::<Vec<_>>(), ["7", "8", "9", "nope", "14"]);
        assert_eq!(added.messages[0].to_string(), r#"{"seq":7,"id":"7","kind":"sent","at":"t","from":"Ada","to":null,"room":"a","text":null,"encrypted":true,"verified":true}"#);
        assert_eq!(added.messages[1].to_string(), r#"{"seq":8,"id":"8","kind":"sent","at":"t","from":"Bo","to":null,"room":"A","text":"x","encrypted":false,"verified":false}"#);
        // Node leaves `from` out here, and the page needs a text.
        assert_eq!((&added.messages[2]["from"], &added.messages[2]["verified"]), (&json!(""), &json!(true)));
        let marks: Vec<_> = v.marks.iter().map(|(k, m)| (k.as_str(), m.id)).collect();
        assert_eq!(marks, [("a", 8), ("0", 9), ("5", 14)], "the one without a number moves no mark");
        // It is not late either, however high the others are.
        assert!(!v.add_messages(&[json!({ "id": "what", "room": "a", "createdAt": "t" })], true, 1).save);
        assert!(v.late.is_empty() && v.below_newest(&[json!({ "id": "why", "room": "a" })]).is_empty());
    }

    #[test]
    fn came_only_goes_up_also_after_a_restart() {
        let mut v = View::new(&json!({ "life": "L", "came": 5000, "marks": { "a": { "id": 9, "at": "t9" } }, "late": { "3 t3": 6000 } }));
        assert_eq!((v.life.as_str(), v.last_came), ("L", 6000));
        assert!(!v.add_messages(&[msg(10, "a")], true, 1000).save, "it is the newest");
        // One that came late in an earlier run still says so when its room is read.
        let old = v.add_messages(&[msg(3, "a")], false, 1000);
        assert_eq!((old.messages[0].to_string().starts_with(r#"{"came":6000,"seq":3,"#), old.save), (true, false));
        assert!(v.add_messages(&[msg(4, "a")], true, 1000).save);
        assert_eq!(v.saved(), json!({ "life": "L", "came": 6002, "marks": { "a": { "id": 10, "at": "t10" } }, "late": { "3 t3": 6000, "4 t4": 6002 } }));
        // 11 is new in b and higher than every id known before this list, so only 5 is late.
        assert!(v.add_messages(&[msg(12, "a"), msg(11, "b"), msg(5, "b")], true, 90_000).save);
        // As high as the highest is not late.
        assert!(!View::new(&saved_nine()).add_messages(&[msg(9, "b")], true, 1).save);
        // The clock was set back.
        assert!(!v.add_messages(&[msg(13, "a")], true, 80_000).save);
        assert_eq!(cames(&v), [(3, Some(6000)), (4, Some(6002)), (5, Some(90_002)), (10, Some(6001)), (11, Some(90_001)), (12, Some(90_000)), (13, Some(90_003))]);
        let saved = v.saved();
        assert_eq!(saved, json!({ "life": "L", "came": 90_003, "marks": { "a": { "id": 13, "at": "t13" }, "b": { "id": 11, "at": "t11" } }, "late": { "3 t3": 6000, "4 t4": 6002, "5 t5": 90_002 } }));

        let mut w = View::new(&saved);
        w.add_messages(&[msg(4, "a"), msg(5, "b"), msg(6, "b")], false, 5);
        w.add_messages(&[msg(14, "a")], true, 5);
        assert_eq!(cames(&w), [(4, Some(6002)), (5, Some(90_002)), (6, None), (14, Some(90_004))]);
        assert!(w.add_messages(&[msg(14, "a")], true, 5).messages.is_empty(), "each only once");
    }

    #[test]
    fn a_memory_that_is_damaged_is_no_problem() {
        let v = View::new(&json!({ "life": "", "came": "soon", "marks": { "a": null, "b": { "id": 4 } }, "late": { "1 t": "x", "2 t": 7.0 } }));
        assert_eq!((v.life.len(), v.last_came, v.marks.len(), v.late.len()), (36, 7, 1, 1));
        assert_ne!(empty().life, empty().life);
        let mut v = View::new(&json!({ "late": { "1 t1": 0 } }));
        assert_eq!(v.add_messages(&[msg(1, "a")], true, 5).messages[0]["came"], 5);
        let mut v = View::new(&json!({ "came": i64::MAX }));
        assert_eq!(v.add_messages(&[msg(1, "a")], true, 5).messages.len(), 1);
    }

    #[test]
    fn a_busy_room_leaves_the_others_their_newest() {
        let list: Vec<_> = (1..=2130).map(|i| msg(i, if i > 30 { "busy" } else if i % 2 == 0 { "quiet" } else { "Quiet" })).collect();
        let mut v = empty();
        assert_eq!(v.add_messages(&list, false, 1).messages.len(), 2130, "the page is told of all");
        let f = seqs(&v);
        assert_eq!((f.len(), f[0], f[19], f[20], f[1999]), (2000, 11, 30, 151, 2130));
        assert_eq!((v.ids.len(), v.ids.contains("10 t10"), v.ids.contains("11 t11")), (2000, false, true));
        let more = v.add_messages(&[msg(5, "busy"), msg(2131, "new")], false, 1);
        let f = seqs(&v);
        assert_eq!((more.messages.len(), f.len(), f[0], f[20], f[1999]), (2, 2000, 11, 152, 2131));

        // With this many rooms, more than FEED_MAX stay.
        let mut v = empty();
        v.add_messages(&(1..=21 * 110).map(|i| msg(i, &format!("r{}", i % 110))).collect::<Vec<_>>(), false, 1);
        assert_eq!((v.feed.len(), v.feed[0].seq), (2200, 111));
    }

    #[test]
    fn what_is_saved_stays_small() {
        let marks: Map<String, Value> = (0..501).map(|i| (format!("r{i}"), json!({ "id": i + 1, "at": "t" }))).collect();
        let late: Map<String, Value> = (0..1003).map(|i| (format!("{i} t"), json!(i + 1))).collect();
        let mut v = View::new(&json!({ "life": "L", "came": 1, "marks": marks, "late": late }));
        v.rooms.insert("r0".into(), room("r0"));
        v.rooms.insert("r50".into(), room("r50"));
        // A new mark keeps its room's place, so r1 still goes first.
        v.add_messages(&[msg(9999, "r1")], false, 1);
        let saved = v.saved();
        let keys = |f: &str| saved[f].as_object().unwrap().keys().cloned().collect::<Vec<_>>();
        let (m, l) = (keys("marks"), keys("late"));
        assert_eq!((m.len(), &m[..4], m[399].as_str()), (400, &["r0", "r50", "r103", "r104"].map(String::from)[..], "r500"));
        assert_eq!((l.len(), l[0].as_str(), l[999].as_str(), &saved["came"]), (1000, "3 t", "1002 t", &json!(1003)));
        // 500 is not too many yet.
        v.marks = (0..500).map(|i| (format!("r{i}"), Mark { id: 1, at: "t".into() })).collect();
        assert_eq!(v.saved()["marks"].as_object().unwrap().len(), 500);
    }

    #[test]
    fn a_message_with_a_low_id_sends_the_app_to_its_room() {
        let mut v = empty();
        v.add_messages(&[msg(5, "a"), msg(9, "a"), msg(20, "b")], false, 1);
        let list = [msg(9, "a"), msg(8, "a"), msg(7, "A"), msg(6, "a"), msg(10, "a"), msg(12, "b"), msg(3, "new"), json!({ "id": "1" })];
        assert_eq!(v.below_newest(&list), ["a", "A", "b"]);
        assert!(v.below_newest(&[msg(9, "a"), msg(5, "a")]).is_empty(), "these are known");
        // The same number with another time is another message.
        assert_eq!(v.below_newest(&[json!({ "id": "9", "room": "a", "createdAt": "later" })]), ["a"]);
    }

    #[test]
    fn tells_a_room_made_again_from_a_mentischat_that_started_over() {
        let mut v = empty();
        v.add_messages(&[msg(5, "Lab"), msg(9, "Lab")], false, 1);
        assert_eq!((v.holds_newest("other", &[]), v.started_over("other", &[msg(1, "other")])), (None, false));
        assert_eq!((v.holds_newest("LAB", &[msg(9, "Lab")]), v.started_over("LAB", &[msg(5, "Lab"), msg(9, "Lab")])), (Some(true), false));
        let other = [json!({ "id": "9", "createdAt": "later" })];
        assert_eq!((v.holds_newest("lab", &other), v.started_over("lab", &other)), (Some(false), true));
        assert_eq!((v.holds_newest("lab", &[]), v.started_over("lab", &[])), (Some(false), false));
        assert!(!v.started_over("lab", &[msg(10, "lab")]), "only higher ids: this room is new, mentischat is not");
        assert!(v.started_over("lab", &[msg(10, "lab"), msg(2, "lab")]));
    }

    #[test]
    fn a_room_made_again_loses_what_was_said_in_the_old_one() {
        let mut v = empty();
        v.rooms.insert("lab".into(), Room { full: true, ..room("Lab") });
        assert!(!v.made_again("lab"), "nothing is known about it");
        v.add_messages(&[msg(20, "b"), msg(9, "Lab")], true, 1);
        v.add_messages(&[msg(5, "lab"), msg(6, "b"), msg(7, "b")], true, 1);
        v.learn(&[msg(9, "lab"), msg(20, "b")]);
        assert_eq!(v.late.keys().collect::<Vec<_>>(), ["5 t5", "6 t6", "7 t7"]);
        assert!(v.made_again("LAB"));
        assert_eq!((seqs(&v), v.ids.len()), (vec![6, 7, 20], 3));
        assert_eq!(v.late.keys().collect::<Vec<_>>(), ["6 t6", "7 t7"], "the oldest is still first");
        assert_eq!((v.clear.contains("lab"), v.clear.contains("b"), v.marks["lab"].id, v.rooms["lab"].full), (false, true, 9, true));
        assert_eq!(v.snapshot(&ABOUT, 0)["rooms"][0]["after"], 9);
        assert!(!v.made_again("lab"), "that was known");
        v.add_messages(&[msg(30, "lab")], false, 1);
        assert!(v.made_again("lab") && v.cuts["lab"] == 30);
        // Only up to the newest that was known then.
        v.marks["b"].id = 7;
        assert!(v.made_again("b"));
        assert_eq!(seqs(&v), [20]);
    }

    #[test]
    fn forgets_everything_but_who_is_there_and_came() {
        let mut v = empty();
        v.rooms.insert("a".into(), Room { full: true, members: vec!["Ada".into()], ..room("a") });
        v.add_messages(&[msg(20, "a")], true, 7000);
        v.add_messages(&[msg(5, "a")], true, 7000);
        v.learn(&[msg(5, "a")]);
        v.made_again("a");
        v.add_messages(&[msg(21, "a")], true, 7000);
        let life = v.life.clone();
        v.forget();
        assert_ne!(v.life, life);
        assert!(v.feed.is_empty() && v.ids.is_empty() && v.marks.is_empty() && v.cuts.is_empty() && v.late.is_empty() && v.clear.is_empty());
        assert_eq!((v.rooms["a"].full, v.rooms["a"].members.len(), v.last_came), (false, 1, 7002));
    }

    #[test]
    fn the_state_as_the_page_gets_it() {
        let mut v = View::new(&json!({ "life": "L" }));
        let now = parse_time("2026-12-30T00:00:10.000Z").unwrap();
        assert_eq!(v.snapshot(&ABOUT, now).to_string(), r#"{"title":"T","viewer":null,"server":"S:1","life":"L","connected":false,"error":null,"install":null,"notice":null,"agents":[],"rooms":[]}"#);

        let seen = ["2026-12-30T00:00:08.501Z", "2026-12-30T00:00:08.500Z", "2026-12-30T00:00:08.499Z", "2026-12-30T00:00:10.499Z", "2026-12-30T00:00:11.600Z", "2026-12-30T02:00:00+02:00", "2026-12-30T00:00:08.500999999Z", "", "bad"];
        v.agents = seen.map(|s| Agent { name: "x".into(), last_seen: s.into(), model: "gpt" }).to_vec();
        let state = v.snapshot(&ABOUT, now);
        assert_eq!(state["agents"].as_array().unwrap().iter().map(|a| a["seenSecsAgo"].as_i64()).collect::<Vec<_>>(), [Some(1), Some(2), Some(2), Some(0), Some(0), Some(10), Some(2), None, None]);
        assert_eq!(state["agents"][0].to_string(), r#"{"name":"x","seenSecsAgo":1,"model":"gpt"}"#);

        // A room that no longer says who is in there shows who spoke, in the order of the list.
        v.agents = ["Cy", "Bo", "ADA"].map(|n| Agent { name: n.into(), last_seen: String::new(), model: "gpt" }).to_vec();
        v.add_messages(&[msg(1, "LAB"), json!({ "id": 2, "room": "lab", "from": "cy" }), json!({ "id": 3, "room": "b", "from": "Bo" })], false, 1);
        v.rooms.insert("lab".into(), Room { unasked: true, members: vec!["Bo".into()], partial: Some("some".into()), problem: Some(String::new()), ..room("Lab") });
        v.rooms.insert("b".into(), Room { public: true, members: vec!["Zed".into()], problem: Some("why".into()), ..room("b") });
        assert_eq!(v.snapshot(&ABOUT, now)["rooms"].to_string(), concat!(
            r#"[{"room":"Lab","public":false,"problem":null,"partial":"some","after":0,"members":[{"agent":"Cy"},{"agent":"ADA"}]},"#,
            r#"{"room":"b","public":true,"problem":"why","partial":null,"after":0,"members":[{"agent":"Zed"}]}]"#));
    }

    #[test]
    fn what_is_wrong_and_how_to_install() {
        let mut v = empty();
        let look = |v: &View| {
            let s = v.snapshot(&ABOUT, 0);
            json!([s["connected"], s["error"], s["install"]])
        };
        v.live = true;
        assert_eq!(look(&v), json!([true, null, null]));
        v.blocked = Some("shared".into());
        assert_eq!(look(&v), json!([false, "shared", null]));
        v.error = Some("e".into());
        assert_eq!(look(&v), json!([false, "e", null]));
        (v.live, v.install) = (false, true);
        assert_eq!(look(&v), json!([false, "e", "cargo install mentischat"]));
    }

    #[test]
    fn when_the_quietest_was_heard() {
        let mut v = empty();
        v.agents = [("Ada", "1970-01-01T00:00:09Z"), ("Bo", "1970-01-01T00:00:05Z"), ("Cy", "?")].map(|(n, s)| Agent { name: n.into(), last_seen: s.into(), model: "gpt" }).to_vec();
        let heard = |names: &[&str]| v.heard_from(&names.iter().map(|n| n.to_string()).collect::<Vec<_>>());
        assert_eq!((heard(&["ada"]), heard(&["ADA", "bo"]), heard(&["Ada", "Cy"]), heard(&["Ada", "gone"]), heard(&[])), (9000, 5000, 0, 0, 0));
    }
}
