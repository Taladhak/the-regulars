//! Serving the page to a browser on this machine.
//!
//! Every open page has a queue of its own, without waiting for anyone: what is
//! told goes into each queue while the app's lock is held, and each connection
//! empties its own. So a page that reads slowly holds nobody up.

use std::convert::Infallible;
use std::future::Future;
use std::io;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;

use http_body_util::{Either, Full};
use hyper::body::{Body, Bytes, Frame};
use hyper::header::{HeaderValue, CACHE_CONTROL, CONNECTION, CONTENT_TYPE, HOST};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode, Uri, Version};
use hyper_util::rt::{TokioIo, TokioTimer};
use serde_json::{json, Value};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver, UnboundedSender};
use tokio::sync::Notify;
use tokio::time::{interval_at, sleep, Instant, Interval, MissedTickBehavior};
use url::Url;

use crate::app::App;
use crate::config::Config;
use crate::tools;
use crate::view::{About, View};

const PING: Duration = Duration::from_secs(25);
/// A connection that asks nothing for this long is closed.
const HEAD_TIMEOUT: Duration = Duration::from_secs(60);
/// A page with this much waiting for it has stopped reading. It never loses a
/// part of it silently: its stream ends, so it connects again and gets everything.
const MAX_WAITING: usize = 64 * 1024 * 1024;

// ---- The pages that are open -----------------------------------------------

/// The pages that are open, each with an event stream.
#[derive(Default)]
pub struct Pages {
    open: Vec<Page>,
    next: u64,
    last_state: String,
}

struct Page {
    id: u64,
    queue: UnboundedSender<Bytes>,
    /// How many bytes are in the queue.
    waiting: Arc<AtomicUsize>,
    /// Ends the page's connection.
    cut: Arc<Notify>,
}

impl Pages {
    /// Sends an event to every open page.
    pub fn send(&mut self, event: &str, data: &Value) {
        if !self.open.is_empty() {
            self.tell(event, &data.to_string());
        }
    }
    /// Sends the state, unless it is what they were sent last.
    pub fn publish_state(&mut self, state: &Value) {
        let now = state.to_string();
        if now != self.last_state {
            self.tell("state", &now);
            self.last_state = now;
        }
    }
    fn tell(&mut self, event: &str, json: &str) {
        let text = Bytes::from(as_event(event, json));
        self.open.retain(|page| {
            // Counted before this one, so that one big event alone ends nothing.
            if page.waiting.load(Ordering::Relaxed) >= MAX_WAITING {
                page.cut.notify_one();
                return false;
            }
            page.waiting.fetch_add(text.len(), Ordering::Relaxed);
            // This fails when the page has just gone. It is taken off the list in a moment.
            let _ = page.queue.send(text.clone());
            true
        });
    }

    fn add(&mut self, cut: Arc<Notify>) -> (u64, UnboundedReceiver<Bytes>, Arc<AtomicUsize>) {
        let (queue, events) = unbounded_channel();
        let waiting = Arc::new(AtomicUsize::new(0));
        self.next += 1;
        self.open.push(Page { id: self.next, queue, waiting: waiting.clone(), cut });
        (self.next, events, waiting)
    }
}

fn as_event(event: &str, json: &str) -> String {
    format!("event: {event}\ndata: {json}\n\n")
}

// ---- What serving needs from the app ----------------------------------------

/// The app, as far as this part needs it. The tests have one of their own.
trait Source: Send + Sync + 'static {
    fn cfg(&self) -> &Config;
    /// Runs `how` while the app is locked, so `how` must not lock it again.
    fn locked<T>(&self, how: impl FnOnce(&mut Pages, &dyn Known) -> T) -> T;
}

/// What is known about mentischat at one moment.
trait Known {
    fn state(&self) -> Value;
    fn feed(&self) -> Value;
    fn messages(&self) -> usize;
}

struct Seen<'a>(&'a View, About<'a>);

impl Known for Seen<'_> {
    fn state(&self) -> Value {
        self.0.snapshot(&self.1, tools::now_ms())
    }
    fn feed(&self) -> Value {
        self.0.feed_json()
    }
    fn messages(&self) -> usize {
        self.0.feed.len()
    }
}

impl Source for App {
    fn cfg(&self) -> &Config {
        &self.cfg
    }
    fn locked<T>(&self, how: impl FnOnce(&mut Pages, &dyn Known) -> T) -> T {
        let state = &mut *self.lock();
        how(&mut state.pages, &Seen(&state.view, self.about()))
    }
}

// ---- One page's event stream ------------------------------------------------

struct Events<S: Source> {
    first: Option<Bytes>,
    queue: UnboundedReceiver<Bytes>,
    waiting: Arc<AtomicUsize>,
    ping: Interval,
    _seat: Seat<S>,
}

/// A page's place on the list. It is dropped with the connection, however that
/// ends. Only the connection's own task does that, never one that tells the
/// pages something, so the app is not locked by the same thread then.
struct Seat<S: Source> {
    source: Arc<S>,
    id: u64,
}

impl<S: Source> Drop for Seat<S> {
    fn drop(&mut self) {
        self.source.locked(|pages, _| pages.open.retain(|page| page.id != self.id));
    }
}

impl<S: Source> Events<S> {
    /// What is known now, and from then on every change: both under one lock,
    /// so that nothing is missed, doubled or early in between. The first events
    /// are always sent, whatever the other pages were sent last.
    fn open(source: &Arc<S>, cut: &Arc<Notify>, every: Duration) -> Events<S> {
        let (first, (id, queue, waiting)) = source.locked(|pages, known| {
            let mut first = as_event("state", &known.state().to_string());
            first += &as_event("messages", &known.feed().to_string());
            (first, pages.add(cut.clone()))
        });
        let _seat = Seat { source: source.clone(), id };
        let mut ping = interval_at(Instant::now() + every, every);
        ping.set_missed_tick_behavior(MissedTickBehavior::Delay);
        Events { first: Some(first.into()), queue, waiting, ping, _seat }
    }
}

impl<S: Source> Body for Events<S> {
    type Data = Bytes;
    type Error = Infallible;

    fn poll_frame(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Result<Frame<Bytes>, Infallible>>> {
        let me = self.get_mut();
        if let Some(first) = me.first.take() {
            return Poll::Ready(Some(Ok(Frame::data(first))));
        }
        match me.queue.poll_recv(cx) {
            Poll::Ready(Some(event)) => {
                me.waiting.fetch_sub(event.len(), Ordering::Relaxed);
                return Poll::Ready(Some(Ok(Frame::data(event))));
            }
            // Taken off the list, because too much was waiting.
            Poll::Ready(None) => return Poll::Ready(None),
            Poll::Pending => {}
        }
        me.ping.poll_tick(cx).map(|_| Some(Ok(Frame::data(Bytes::from_static(b": ping\n\n")))))
    }
}

// ---- Answering --------------------------------------------------------------

/// Everything the browser may ask for: address, type, content. Any other path
/// is not found.
const FILES: [(&str, &str, &[u8]); 11] = [
    ("/", "text/html; charset=utf-8", include_bytes!("../public/index.html")),
    ("/regulars.css", "text/css; charset=utf-8", include_bytes!("../public/regulars.css")),
    ("/icon.svg", "image/svg+xml; charset=utf-8", include_bytes!("../public/icon.svg")),
    ("/words.js", SCRIPT, include_bytes!("../public/words.js")),
    ("/people.js", SCRIPT, include_bytes!("../public/people.js")),
    ("/companions.js", SCRIPT, include_bytes!("../public/companions.js")),
    ("/places.js", SCRIPT, include_bytes!("../public/places.js")),
    ("/world.js", SCRIPT, include_bytes!("../public/world.js")),
    ("/rooms.js", SCRIPT, include_bytes!("../public/rooms.js")),
    ("/talk.js", SCRIPT, include_bytes!("../public/talk.js")),
    ("/regulars.js", SCRIPT, include_bytes!("../public/regulars.js")),
];
const SCRIPT: &str = "text/javascript; charset=utf-8";

/// The page has no login, so only this machine's own addresses may ask for it:
/// a website that points its own name at 127.0.0.1 gets nothing.
fn allowed_host(asked: &str, host: &str) -> bool {
    let name = match asked.rsplit_once(':') {
        Some((name, port)) if !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()) => name,
        _ => asked,
    };
    ["0.0.0.0", "::"].contains(&host) || ["127.0.0.1", "localhost", "[::1]", host].contains(&name)
}

/// The path of an address, as `new URL(address, 'http://x')` understands it.
/// None when it is no address.
fn path_of(uri: &Uri) -> Option<String> {
    // `GET events` or `GET host:80`, which Node refuses before it gets here.
    if uri.scheme().is_none() && uri.authority().is_some() {
        return None;
    }
    // More than two slashes are as good as two. The url crate says so only for a full address.
    let (text, slashes) = (uri.to_string(), ['/', '\\']);
    let rest = text.trim_start_matches(slashes);
    let text = if text.len() - rest.len() > 2 { format!("//{rest}") } else { text };
    let url = Url::parse("http://x").ok()?.join(&text).ok()?;
    Some(url.path().to_string())
}

type Answer<S> = Response<Either<Full<Bytes>, Events<S>>>;

fn answer<S: Source>(status: StatusCode, kind: Option<&'static str>, body: impl Into<Bytes>) -> Answer<S> {
    let mut answer = Response::new(Either::Left(Full::new(body.into())));
    *answer.status_mut() = status;
    if let Some(kind) = kind {
        answer.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_static(kind));
    }
    answer
}

/// What may be different the next time.
fn fresh<S: Source>(kind: &'static str, body: impl Into<Bytes>) -> Answer<S> {
    let mut answer = answer(StatusCode::OK, Some(kind), body);
    answer.headers_mut().insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    answer
}

fn respond<S: Source, B>(source: &Arc<S>, asked: &Request<B>, port: u16, every: Duration, cut: &Arc<Notify>) -> Answer<S> {
    let (cfg, host) = (source.cfg(), asked.headers().get(HOST));
    // Node does this by itself, before anything else.
    if host.is_none() && asked.version() == Version::HTTP_11 {
        return answer(StatusCode::BAD_REQUEST, None, "");
    }
    if !allowed_host(host.and_then(|h| h.to_str().ok()).unwrap_or(""), &cfg.host) {
        let text = format!("This page only answers at its own address. Open http://{}:{port} instead.\n", cfg.host);
        return answer(StatusCode::FORBIDDEN, Some("text/plain; charset=utf-8"), text);
    }
    if asked.method() != Method::GET {
        return answer(StatusCode::METHOD_NOT_ALLOWED, None, "");
    }
    let Some(path) = path_of(asked.uri()) else {
        return answer(StatusCode::BAD_REQUEST, None, "");
    };
    match path.as_str() {
        "/events" => {
            let mut answer = Response::new(Either::Right(Events::open(source, cut, every)));
            for (name, value) in [(CONTENT_TYPE, "text/event-stream"), (CACHE_CONTROL, "no-store"), (CONNECTION, "keep-alive")] {
                answer.headers_mut().insert(name, HeaderValue::from_static(value));
            }
            answer
        }
        "/api/health" => {
            let body = json!({ "app": "the-regulars", "version": env!("CARGO_PKG_VERSION"), "server": cfg.watched.url, "shared": cfg.shared });
            fresh("application/json", body.to_string())
        }
        "/api/state" => {
            let (mut body, messages) = source.locked(|_, known| (known.state(), known.messages()));
            if let Some(body) = body.as_object_mut() {
                body.insert("messages".into(), messages.into());
            }
            fresh("application/json", body.to_string())
        }
        path => match FILES.iter().find(|(address, ..)| *address == path) {
            Some((_, kind, body)) => fresh(kind, *body),
            None => answer(StatusCode::NOT_FOUND, None, "not found"),
        },
    }
}

/// Answers requests until the program ends.
pub async fn serve(app: Arc<App>, listener: TcpListener) -> io::Result<()> {
    let port = listener.local_addr()?.port();
    accept_all(app, || listener.accept(), port, PING).await;
    Ok(())
}

async fn accept_all<S: Source, F>(source: Arc<S>, mut accept: impl FnMut() -> F, port: u16, every: Duration)
where
    F: Future<Output = io::Result<(TcpStream, SocketAddr)>>,
{
    loop {
        match accept().await {
            // Each in a task of its own, so that one that fails or hangs is alone with it.
            Ok((stream, _)) => drop(tokio::spawn(talk(source.clone(), stream, port, every))),
            // Too many open files, for example. That passes.
            Err(_) => sleep(Duration::from_millis(50)).await,
        }
    }
}

async fn talk<S: Source>(source: Arc<S>, stream: TcpStream, port: u16, every: Duration) {
    // An event is on the page at once, not when the next one comes.
    let _ = stream.set_nodelay(true);
    let cut = Arc::new(Notify::new());
    let service = service_fn(|asked| {
        let answer = respond(&source, &asked, port, every, &cut);
        async move { Ok::<_, Infallible>(answer) }
    });
    let connection = http1::Builder::new().timer(TokioTimer::new()).header_read_timeout(HEAD_TIMEOUT).serve_connection(TokioIo::new(stream), service);
    // A browser that goes away in the middle is an error here, and nobody's problem.
    tokio::select! {
        _ = connection => {}
        _ = cut.notified() => {}
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{Mutex, PoisonError};

    use serde_json::Map;
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    use tokio::time::timeout;

    use super::*;
    use crate::home::parse_server;

    const SOON: Duration = Duration::from_secs(20);

    /// An app that knows only what a test tells it.
    struct Made {
        cfg: Config,
        inside: Mutex<Inside>,
    }
    struct Inside {
        pages: Pages,
        now: Now,
    }
    #[derive(Default)]
    struct Now {
        state: Value,
        feed: Vec<Value>,
    }
    impl Known for Now {
        fn state(&self) -> Value {
            self.state.clone()
        }
        fn feed(&self) -> Value {
            self.feed.clone().into()
        }
        fn messages(&self) -> usize {
            self.feed.len()
        }
    }
    impl Source for Made {
        fn cfg(&self) -> &Config {
            &self.cfg
        }
        fn locked<T>(&self, how: impl FnOnce(&mut Pages, &dyn Known) -> T) -> T {
            let out = self.change(|pages, now| how(pages, now));
            // Time for a change in between, so that two locks where one is needed show.
            std::thread::sleep(Duration::from_millis(3));
            out
        }
    }
    impl Made {
        /// Locked twice by one thread, this hangs or panics, as the app's own lock does.
        fn change<T>(&self, how: impl FnOnce(&mut Pages, &mut Now) -> T) -> T {
            let inside = &mut *self.inside.lock().unwrap_or_else(PoisonError::into_inner);
            how(&mut inside.pages, &mut inside.now)
        }
        fn open(&self) -> usize {
            self.change(|pages, _| pages.open.len())
        }
    }

    fn made(host: &str) -> Arc<Made> {
        let cfg = Config {
            watched: parse_server("127.0.0.1:1", None).unwrap(),
            name: None,
            host: host.into(),
            port: None,
            title: "Made up".into(),
            open: false,
            shared: false,
        };
        let now = Now { state: json!({ "n": 0, "title": "Made up" }), feed: vec![] };
        Arc::new(Made { cfg, inside: Mutex::new(Inside { pages: Pages::default(), now }) })
    }

    async fn start(source: &Arc<Made>, every: Duration) -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let (port, source) = (listener.local_addr().unwrap().port(), source.clone());
        tokio::spawn(async move { accept_all(source, || listener.accept(), port, every).await });
        port
    }

    struct Reply {
        status: u16,
        /// The type and the cache-control, as sent.
        kind: String,
        cache: String,
        body: Vec<u8>,
    }
    impl Reply {
        fn text(&self) -> String {
            String::from_utf8(self.body.clone()).unwrap()
        }
    }

    /// One request in exactly these bytes, on a connection of its own.
    async fn raw(port: u16, request: impl AsRef<[u8]>) -> Reply {
        let mut c = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        c.write_all(request.as_ref()).await.unwrap();
        let mut page = Page::read_head(c).await;
        let mut body = vec![];
        if page.head.contains("text/event-stream") {
            body = page.chunk().await.unwrap();
        } else {
            timeout(SOON, page.from.read_to_end(&mut body)).await.expect("the end").unwrap();
        }
        Reply { status: page.status(), kind: page.header("content-type"), cache: page.header("cache-control"), body }
    }
    async fn get(port: u16, address: &str) -> Reply {
        raw(port, format!("GET {address} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n")).await
    }

    /// A browser's side of an answer that goes on.
    struct Page {
        from: BufReader<TcpStream>,
        head: String,
        text: String,
    }
    impl Page {
        async fn open(port: u16) -> Page {
            let mut c = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            c.write_all(format!("GET /events HTTP/1.1\r\nHost: localhost:{port}\r\n\r\n").as_bytes()).await.unwrap();
            let page = Page::read_head(c).await;
            assert_eq!(page.status(), 200);
            page
        }
        async fn read_head(c: TcpStream) -> Page {
            let mut page = Page { from: BufReader::new(c), head: String::new(), text: String::new() };
            while !page.head.ends_with("\r\n\r\n") {
                assert_ne!(timeout(SOON, page.from.read_line(&mut page.head)).await.expect("a head").unwrap(), 0, "closed after {:?}", page.head);
            }
            page
        }
        fn status(&self) -> u16 {
            self.head.split(' ').nth(1).unwrap().parse().unwrap()
        }
        fn header(&self, name: &str) -> String {
            self.head.lines().find_map(|l| l.strip_prefix(&format!("{name}: "))).unwrap_or("").to_string()
        }
        /// None when the stream has ended, well or not.
        async fn chunk(&mut self) -> Option<Vec<u8>> {
            let mut size = String::new();
            if timeout(SOON, self.from.read_line(&mut size)).await.expect("more").unwrap_or(0) == 0 {
                return None;
            }
            let mut body = vec![0; usize::from_str_radix(size.trim(), 16).unwrap() + 2];
            timeout(SOON, self.from.read_exact(&mut body)).await.expect("the rest").ok()?;
            body.truncate(body.len() - 2);
            (!body.is_empty()).then_some(body)
        }
        /// The next event, or comment as ("", its text).
        async fn block(&mut self) -> Option<(String, String)> {
            loop {
                if let Some((block, rest)) = self.text.split_once("\n\n") {
                    let found = match block.strip_prefix("event: ") {
                        Some(event) => event.split_once("\ndata: ").map(|(name, data)| (name.to_string(), data.to_string())).unwrap(),
                        None => (String::new(), block.to_string()),
                    };
                    self.text = rest.to_string();
                    return Some(found);
                }
                let more = self.chunk().await?;
                self.text += &String::from_utf8(more).unwrap();
            }
        }
        async fn event(&mut self) -> (String, Value) {
            let (name, data) = self.block().await.expect("an event");
            (name, serde_json::from_str(&data).unwrap())
        }
        async fn events(&mut self, n: usize) -> Vec<(String, Value)> {
            let mut all = vec![];
            for _ in 0..n {
                all.push(self.event().await);
            }
            all
        }
    }
    fn said(events: &[(&str, Value)]) -> Vec<(String, Value)> {
        events.iter().map(|(name, data)| (name.to_string(), data.clone())).collect()
    }

    async fn until(what: &str, is: impl Fn() -> bool) {
        // Far less than a ping takes, so only the end of the connection itself can have told.
        for _ in 0..500 {
            if is() {
                return;
            }
            sleep(Duration::from_millis(10)).await;
        }
        panic!("never {what}");
    }

    #[tokio::test]
    async fn serves_the_files_byte_for_byte_and_nothing_else() {
        let port = start(&made("127.0.0.1"), PING).await;
        let folder = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("public");
        let mut names: Vec<_> = std::fs::read_dir(&folder).unwrap().map(|f| f.unwrap().file_name().into_string().unwrap()).collect();
        names.sort();
        assert_eq!(names.len(), 11);
        for name in names {
            let address = if name == "index.html" { "/".to_string() } else { format!("/{name}") };
            let kind = match name.rsplit_once('.').unwrap().1 {
                "html" => "text/html",
                "css" => "text/css",
                "svg" => "image/svg+xml",
                _ => "text/javascript",
            };
            let r = get(port, &address).await;
            assert_eq!((r.status, r.kind, r.cache), (200, format!("{kind}; charset=utf-8"), "no-store".to_string()), "{name}");
            assert!(r.body == std::fs::read(folder.join(&name)).unwrap(), "{name} is another file");
        }
        for address in ["/send_message", "/api/send_message", "/api/call?tool=deregister", "/lib/client.mjs", "/keys", "/..%2fserver.mjs", "/name.json", "/index.html", "/server.mjs", "/claude.js", "/favicon.ico"] {
            let r = get(port, address).await;
            assert_eq!((r.status, r.kind.as_str(), r.cache.as_str(), r.text().as_str()), (404, "", "", "not found"), "{address}");
        }
    }

    // What version 2, the one for Node, answered to the same bytes.
    #[tokio::test]
    async fn odd_addresses_mean_what_they_mean_to_node() {
        let port = start(&made("127.0.0.1"), PING).await;
        for (address, status, kind) in [
            ("/?x=1", 200, "text/html"),
            ("/#x", 200, "text/html"),
            ("/a/../", 200, "text/html"),
            ("/a/..", 200, "text/html"),
            ("/./", 200, "text/html"),
            ("/%2e%2e/", 200, "text/html"),
            ("/%2E/regulars.js", 200, "text/javascript"),
            ("/../../server.mjs", 404, ""),
            ("//", 400, ""),
            ("///", 400, ""),
            ("//evil/events", 200, "text/event-stream"),
            ("//evil", 200, "text/html"),
            ("///events", 200, "text/html"),
            ("/\\/evil/events", 200, "text/event-stream"),
            ("//\\/", 400, ""),
            ("//evil/api/health", 200, "application/json"),
            ("//evil:99999/", 400, ""),
            ("//%zz/", 400, ""),
            ("//[", 400, ""),
            ("//user@", 400, ""),
            ("/\\evil/", 200, "text/html"),
            ("/api\\health", 200, "application/json"),
            ("/api/health?x", 200, "application/json"),
            ("/api/health#x", 200, "application/json"),
            ("/api/health/", 404, ""),
            ("/api//health", 404, ""),
            ("/API/health", 404, ""),
            ("/api/health;x", 404, ""),
            ("/regulars.js/", 404, ""),
            ("http://x/api/health", 200, "application/json"),
            ("http://evil.example/api/health", 200, "application/json"),
            ("HTTP://EVIL/api/health", 200, "application/json"),
            ("ftp://evil/api/health", 200, "application/json"),
            ("foo://evil/api/health", 200, "application/json"),
            ("http://evil", 200, "text/html"),
            ("http://evil:x/api/health", 400, ""),
            ("http://", 400, ""),
            ("events", 400, ""),
            ("evil:80", 400, ""),
            ("*", 404, ""),
            ("?x", 400, ""),
            ("/\"", 404, ""),
            ("/{", 404, ""),
            ("/|", 404, ""),
            ("/^", 404, ""),
            ("/%", 404, ""),
            ("/%00", 404, ""),
            ("/?%", 200, "text/html"),
        ] {
            let r = get(port, address).await;
            assert_eq!((r.status, r.kind.split(';').next().unwrap()), (status, kind), "{address}");
        }
    }

    #[tokio::test]
    async fn answers_only_to_its_own_names() {
        let port = start(&made("127.0.0.1"), PING).await;
        for (host, status) in [
            ("127.0.0.1", 200),
            ("127.0.0.1:1", 200),
            ("localhost", 200),
            ("localhost:9495", 200),
            (" localhost ", 200),
            ("[::1]", 200),
            ("[::1]:9495", 200),
            ("[::1]:", 403),
            ("LOCALHOST", 403),
            ("localhost.", 403),
            ("::1", 403),
            ("::1:80", 403),
            ("127.0.0.1:", 403),
            ("127.0.0.1:x", 403),
            ("127.0.0.1:1:2", 403),
            ("localhost:1é", 403),
            ("", 403),
            ("evil.example", 403),
            ("evil.example:9495", 403),
        ] {
            let r = raw(port, format!("GET /api/state HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n")).await;
            assert_eq!(r.status, status, "{host:?}");
            if status == 403 {
                assert_eq!(r.text(), format!("This page only answers at its own address. Open http://127.0.0.1:{port} instead.\n"));
                assert_eq!((r.kind.as_str(), r.cache.as_str()), ("text/plain; charset=utf-8", ""));
            }
        }
        let bare = |rest: &str| format!("GET /api/health {rest}\r\n\r\n");
        for (request, status) in [
            (bare("HTTP/1.1\r\nConnection: close"), 400),
            (bare("HTTP/1.0"), 403),
            (bare("HTTP/1.0\r\nHost: localhost"), 200),
            (bare("HTTP/1.1\r\nHost: localhost\r\nHost: evil\r\nConnection: close"), 200),
            (bare("HTTP/1.1\r\nHost: evil\r\nHost: localhost\r\nConnection: close"), 403),
        ] {
            assert_eq!(raw(port, &request).await.status, status, "{request}");
        }

        // Another name of its own, and a page that is open to everyone.
        for (own, asked, status) in [("studio.local", "studio.local:80", 200), ("studio.local", "evil", 403), ("::1", "[::1]:80", 200), ("0.0.0.0", "evil", 200), ("::", "evil", 200)] {
            let port = start(&made(own), PING).await;
            let r = raw(port, format!("GET / HTTP/1.1\r\nHost: {asked}\r\nConnection: close\r\n\r\n")).await;
            assert_eq!(r.status, status, "{asked} at {own}");
            if status == 403 {
                assert!(r.text().contains(&format!(" http://{own}:{port} ")));
            }
        }
    }

    #[tokio::test]
    async fn checks_the_host_then_the_method_then_the_address() {
        let source = made("127.0.0.1");
        let port = start(&source, PING).await;
        for method in ["HEAD", "POST", "PUT", "DELETE", "OPTIONS", "PATCH"] {
            for (host, address, status) in [("evil", "//", 403), ("localhost", "//", 405), ("localhost", "/api/state", 405), ("localhost", "/events", 405), ("localhost", "/nothing", 405)] {
                let r = raw(port, format!("{method} {address} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")).await;
                assert_eq!(r.status, status, "{method} {address} at {host}");
                assert_eq!(r.body.is_empty(), status == 405 || method == "HEAD");
            }
        }
        assert_eq!(raw(port, "GET // HTTP/1.1\r\nHost: evil\r\nConnection: close\r\n\r\n").await.status, 403);
        assert_eq!(source.open(), 0);
    }

    #[tokio::test]
    async fn says_who_it_is_and_what_it_knows() {
        let source = made("127.0.0.1");
        source.change(|_, now| now.feed = vec![json!(1), json!(2)]);
        let port = start(&source, PING).await;
        let r = get(port, "/api/health").await;
        assert_eq!((r.status, r.kind.as_str(), r.cache.as_str()), (200, "application/json", "no-store"));
        assert_eq!(r.text(), r#"{"app":"the-regulars","version":"VERSION","server":"http://127.0.0.1:1","shared":false}"#.replace("VERSION", env!("CARGO_PKG_VERSION")));
        let r = get(port, "/api/state").await;
        assert_eq!((r.status, r.kind.as_str(), r.cache.as_str()), (200, "application/json", "no-store"));
        assert_eq!(r.text(), r#"{"n":0,"title":"Made up","messages":2}"#);
    }

    #[tokio::test]
    async fn a_page_first_gets_everything_whatever_was_sent_last() {
        let state = json!({ "n": 0, "title": "Made up" });
        let source = made("127.0.0.1");
        // Nobody was there to hear it, but it was sent.
        source.change(|pages, _| pages.publish_state(&state));
        let port = start(&source, PING).await;
        let mut a = Page::open(port).await;
        assert_eq!((a.header("content-type"), a.header("cache-control"), a.header("connection")), ("text/event-stream".into(), "no-store".into(), "keep-alive".into()));
        let first = said(&[("state", state.clone()), ("messages", json!([]))]);
        assert_eq!(a.events(2).await, first);

        // The same again is not sent, and something else is.
        source.change(|pages, _| {
            pages.publish_state(&state);
            pages.publish_state(&json!(1));
            pages.publish_state(&json!(1));
            pages.publish_state(&state);
            pages.send("messages", &json!([3]));
            pages.send("messages", &json!([3]));
        });
        assert_eq!(a.events(4).await, said(&[("state", json!(1)), ("state", state.clone()), ("messages", json!([3])), ("messages", json!([3]))]));

        // A second page changes nothing for the first.
        let mut b = Page::open(port).await;
        assert_eq!(b.events(2).await, first);
        source.change(|pages, _| pages.send("end", &json!(null)));
        assert_eq!((a.event().await.0, b.event().await.0), ("end".into(), "end".into()));

        let source = made("127.0.0.1");
        source.change(|_, now| now.feed = vec![json!({ "text": "a\n\nb" })]);
        let mut c = Page::open(start(&source, PING).await).await;
        assert_eq!(c.events(2).await, said(&[("state", state), ("messages", json!([{ "text": "a\n\nb" }]))]));
    }

    #[tokio::test]
    async fn a_page_that_goes_is_taken_off_the_list() {
        let source = made("127.0.0.1");
        let port = start(&source, PING).await;
        let (mut a, mut b) = (Page::open(port).await, Page::open(port).await);
        a.events(2).await;
        b.events(2).await;
        drop(b);
        until("one page", || source.open() == 1).await;
        source.change(|pages, _| pages.send("end", &json!(1)));
        assert_eq!(a.event().await.0, "end");
        // The other one goes without a word: a reset, not an end.
        a.from.get_ref().set_zero_linger().unwrap();
        drop(a);
        until("no page", || source.open() == 0).await;
    }

    #[tokio::test]
    async fn a_ping_goes_out_while_nothing_happens() {
        let source = made("127.0.0.1");
        let mut page = Page::open(start(&source, Duration::from_millis(60)).await).await;
        page.events(2).await;
        for _ in 0..3 {
            assert_eq!(page.block().await, Some((String::new(), ": ping".to_string())));
        }
        source.change(|pages, _| pages.send("end", &json!(null)));
        while page.block().await.unwrap().0 != "end" {}
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_page_that_never_reads_holds_nobody_up_and_is_closed_in_the_end() {
        const EACH: usize = 1024 * 1024;
        let source = made("127.0.0.1");
        let port = start(&source, PING).await;
        let mut stuck = Page::open(port).await;
        let mut reader = Page::open(port).await;
        reader.events(2).await;
        let long = "x".repeat(EACH);
        let mut sent = 0;
        while source.open() == 2 {
            sent += 1;
            assert!(sent < 90, "it is never closed");
            let started = std::time::Instant::now();
            source.change(|pages, _| pages.send("messages", &json!([sent, long])));
            assert!(started.elapsed() < Duration::from_secs(2), "it held up whoever told it");
            assert_eq!(reader.event().await.1[0], sent);
        }
        assert!(sent * EACH > MAX_WAITING, "closed after only {sent}");
        source.change(|pages, _| pages.send("end", &json!(null)));
        assert_eq!(reader.event().await.0, "end");

        // What the stuck one got is in order, and then its stream ends.
        stuck.events(2).await;
        let mut next = 1;
        while let Some((_, data)) = stuck.block().await {
            assert_eq!(serde_json::from_str::<Value>(&data).unwrap()[0], next);
            next += 1;
        }
        assert!(next <= sent, "nothing was cut");
        // It connects again and gets everything.
        assert_eq!(Page::open(port).await.events(2).await[0].0, "state");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_stuck_page_that_was_the_only_one_is_closed_too() {
        let source = made("127.0.0.1");
        let _stuck = Page::open(start(&source, PING).await).await;
        let long = json!("x".repeat(8 * 1024 * 1024));
        for _ in 0..12 {
            source.change(|pages, _| pages.send("messages", &long));
        }
        until("closed", || source.open() == 0).await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_page_that_opens_in_the_middle_misses_nothing_and_gets_nothing_twice() {
        const ALL: i64 = 20_000;
        let source = made("127.0.0.1");
        source.change(|_, now| now.state = json!({ "n": 0 }));
        let port = start(&source, PING).await;
        let telling = std::thread::spawn({
            let source = source.clone();
            move || {
                for n in 1..=ALL {
                    source.change(|pages, now| {
                        now.feed.push(n.into());
                        pages.send("messages", &json!([n]));
                        now.state = json!({ "n": n });
                        pages.publish_state(&now.state);
                    });
                    if n % 50 == 0 {
                        std::thread::sleep(Duration::from_millis(1));
                    }
                }
            }
        });
        let mut pages = vec![];
        for _ in 0..40 {
            pages.push(tokio::spawn(async move {
                let mut page = Page::open(port).await;
                let first = page.events(2).await;
                let start = first[0].1["n"].as_i64().unwrap();
                assert_eq!((first[0].0.as_str(), first[1].0.as_str()), ("state", "messages"));
                assert_eq!(first[1].1, json!((1..=start).collect::<Vec<_>>()), "both are from one moment");
                for n in start + 1..=ALL {
                    assert_eq!(page.events(2).await, said(&[("messages", json!([n])), ("state", json!({ "n": n }))]));
                }
                start
            }));
            sleep(Duration::from_millis(5)).await;
        }
        let mut middle = 0;
        for page in pages {
            let start = page.await.unwrap();
            middle += usize::from(start > 0 && start < ALL);
        }
        telling.join().unwrap();
        assert!(middle > 10, "only {middle} opened while it went on");
    }

    #[tokio::test]
    async fn a_connection_that_fails_or_hangs_is_alone_with_it() {
        let source = made("127.0.0.1");
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let mut fail = 3;
        let serving = tokio::spawn({
            let source = source.clone();
            async move {
                let accept = || {
                    fail -= 1;
                    let failed = fail >= 0;
                    let listener = &listener;
                    async move { if failed { Err(io::Error::other("too many open files")) } else { listener.accept().await } }
                };
                accept_all(source, accept, port, PING).await;
            }
        });
        let mut hanging = vec![];
        for start in ["", "GET", "GET / HTTP/1.1\r\nHost: loc", "POST / HTTP/1.1\r\nHost: localhost\r\nContent-Length: 99\r\n\r\nx"] {
            let mut c = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            c.write_all(start.as_bytes()).await.unwrap();
            hanging.push(c);
        }
        for bad in ["\0\u{1}\u{2}\r\n\r\n", "GET / HTTP/9.9\r\n\r\n", "GET /\r\n\r\n"] {
            let mut c = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            c.write_all(bad.as_bytes()).await.unwrap();
        }
        assert_eq!(get(port, "/api/health").await.status, 200);
        assert!(!serving.is_finished());

        // One connection can ask more than once.
        let mut c = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let ask = |address: &str| format!("GET {address} HTTP/1.1\r\nHost: localhost\r\n\r\n");
        c.write_all((ask("/nothing") + &ask("/events")).as_bytes()).await.unwrap();
        let mut page = Page::read_head(c).await;
        assert_eq!(page.status(), 404);
        let mut body = [0; 9];
        page.from.read_exact(&mut body).await.unwrap();
        assert_eq!(&body, b"not found");
        let head = std::mem::take(&mut page.head);
        assert!(head.contains("content-length: 9"), "{head}");
        while !page.head.ends_with("\r\n\r\n") {
            page.from.read_line(&mut page.head).await.unwrap();
        }
        assert_eq!(page.events(2).await[1], ("messages".to_string(), Value::Array(vec![])));
    }

    #[test]
    fn a_state_with_other_words_is_another_state() {
        let mut pages = Pages::default();
        let (_, mut events, waiting) = pages.add(Arc::default());
        let one: Map<_, _> = [("a".to_string(), json!("1"))].into_iter().collect();
        for state in [json!(one), json!({ "a": 1 }), json!({ "a": 1 }), json!({ "a": 1, "b": null })] {
            pages.publish_state(&state);
        }
        let mut got = vec![];
        while let Ok(event) = events.try_recv() {
            got.push(String::from_utf8(event.to_vec()).unwrap());
        }
        assert_eq!(got, ["event: state\ndata: {\"a\":\"1\"}\n\n", "event: state\ndata: {\"a\":1}\n\n", "event: state\ndata: {\"a\":1,\"b\":null}\n\n"]);
        assert_eq!(waiting.load(Ordering::Relaxed), got.iter().map(String::len).sum::<usize>());
    }
}
