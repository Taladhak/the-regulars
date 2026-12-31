//! One plain HTTP request on this computer: to mentischat's own address, or to
//! another copy of this app. Servers elsewhere are only reached through
//! mentischat's client.

use std::time::Duration;

use bytes::Bytes;
use http_body_util::{BodyExt, Full, Limited};
use hyper::{header, Method, Request};
use hyper_util::rt::TokioIo;
use tokio::net::TcpStream;
use url::Url;

const MAX_ANSWER: usize = 8 * 1024 * 1024;

/// The status and the text of the answer. `accept` is only sent when given.
pub async fn fetch(method: Method, url: &str, body: Option<String>, accept: Option<&str>, within: Duration) -> Result<(u16, String), String> {
    let work = async {
        let url = Url::parse(url).map_err(|e| e.to_string())?;
        let host = url.host_str().unwrap_or("").to_string();
        let stream = TcpStream::connect((host.trim_matches(['[', ']']), url.port_or_known_default().unwrap_or(80))).await.map_err(|e| e.to_string())?;
        let (mut sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(stream)).await.map_err(|e| e.to_string())?;
        let connection = tokio::spawn(connection);
        let mut request = Request::builder().method(method).uri(url.path()).header(header::HOST, &url[url::Position::BeforeHost..url::Position::AfterPort]);
        if body.is_some() {
            request = request.header(header::CONTENT_TYPE, "application/json");
        }
        if let Some(accept) = accept {
            request = request.header(header::ACCEPT, accept);
        }
        let request = request.body(Full::new(Bytes::from(body.unwrap_or_default()))).map_err(|e| e.to_string())?;
        let answer = async {
            let reply = sender.send_request(request).await.map_err(|e| e.to_string())?;
            let status = reply.status().as_u16();
            let bytes = Limited::new(reply.into_body(), MAX_ANSWER).collect().await.map_err(|e| e.to_string())?.to_bytes();
            Ok((status, String::from_utf8_lossy(&bytes).into_owned()))
        }.await;
        connection.abort();
        answer
    };
    tokio::time::timeout(within, work).await.unwrap_or_else(|_| Err("it did not answer in time".into()))
}
