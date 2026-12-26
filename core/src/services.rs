//! Services on Zenoh queryables, the Rust half of public/services.js: every endpoint is a plain queryable on its key
//! expression, and a service is only a name for one session: the liveliness token svc/<name>/<session zid>. The
//! router's admin space lists every queryable with the session that declared it (@/*/router/queryable/**), so the
//! token is all a listing needs to name the endpoints (endpoints under a verbatim `@` chunk are not listed there:
//! public/services.js `@endpoints`). Nothing else is announced, and nothing is counted. The endpoints serve from
//! `Service::new`; the name follows with `Service::name`, so a service can answer before it says it is up.
//!
//! Replies are JSON; a failure is a Zenoh error reply whose payload is { message, code } (code: one of the words in
//! public/codes.js; only the HTTP gateway turns it into a status). Every queryable serves broadcast-style: all matching endpoints receive a request, the first reply wins.
//!
//! A query on a wildcard key (GET /** on the REST port, hub/ext/*) is a read of whatever is there, so it runs only the
//! endpoints that say they only read (`serve_read`). The others (`serve`) leave it unanswered: they run for a key
//! without wildcards.
use crate::payload;
use anyhow::{Result, anyhow};
use serde_json::{Value, json};
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use zenoh::bytes::Encoding;
use zenoh::query::Query;

/// The error codes of the bus and their HTTP statuses (public/codes.js is the same table).
pub const CODES: &[(&str, u16)] = &[
    ("invalid", 400),
    ("unsupported", 400),
    ("read-only", 403),
    ("not-found", 404),
    ("exists", 409),
    ("busy", 409),
    ("not-leader", 409),
    ("too-large", 413),
    ("failed", 500),
    ("offline", 503),
    ("timeout", 504),
];

/// The HTTP status of a bus code: 500 for one that is not in CODES.
pub fn http_status(code: &str) -> u16 {
    CODES.iter().find(|(c, _)| *c == code).map_or(500, |(_, s)| *s)
}

/// The bus code of an HTTP status, for an error that was born on the HTTP side (a file operation's).
pub fn code_of_status(status: u16) -> &'static str {
    match status {
        400 => "invalid",
        403 => "read-only",
        404 => "not-found",
        409 => "exists",
        413 => "too-large",
        _ => "failed",
    }
}

/// A service error: one of CODES and a message.
#[derive(Debug)]
pub struct Failure {
    pub code: &'static str,
    pub message: String,
}

impl Failure {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Failure { code, message: message.into() }
    }
}

/// An error that answers `not-found` when it reaches a service reply (an unknown extension, for one).
#[derive(Debug)]
pub struct NotFound(pub String);

impl std::fmt::Display for NotFound {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for NotFound {}

/// An error that sends no reply: the request is about something another session answers for (a backend another
/// agent runs). Every agent receives a request and the first reply wins, so an error from an agent with nothing to
/// do could beat the one that acts; with no reply here, the caller gets that agent's answer, or "no responders"
/// when no agent has one.
#[derive(Debug)]
pub struct NotHere(pub String);

impl std::fmt::Display for NotHere {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for NotHere {}

/// The code of a `NotHere` failure: never sent (not in CODES).
const NOT_HERE: &str = "not-here";

impl From<anyhow::Error> for Failure {
    fn from(e: anyhow::Error) -> Self {
        let code = if e.downcast_ref::<NotFound>().is_some() {
            "not-found"
        } else if e.downcast_ref::<NotHere>().is_some() {
            NOT_HERE
        } else {
            "failed"
        };
        Failure::new(code, e.to_string())
    }
}

/// A request: the decoded payload (JSON; text and bytes as JSON strings) and the key it was sent to.
pub struct Request {
    #[allow(dead_code)]
    pub key: String,
    pub data: Value,
    pub text: String,
}

pub type Reply = std::result::Result<Value, Failure>;
type Handler = Arc<dyn Fn(Request) -> Pin<Box<dyn Future<Output = Reply> + Send>> + Send + Sync>;

pub struct Service {
    session: zenoh::Session,
    queryables: Mutex<Vec<zenoh::query::Queryable<()>>>,
    token: Mutex<Option<zenoh::liveliness::LivelinessToken>>,
}

impl Service {
    /// The endpoints of this session, not named yet (`name`).
    pub fn new(session: zenoh::Session) -> Arc<Service> {
        Arc::new(Service { session, queryables: Mutex::new(Vec::new()), token: Mutex::new(None) })
    }

    /// Names this session's endpoints `name`: the liveliness token svc/<name>/<session zid>.
    pub async fn name(&self, name: &str) -> Result<()> {
        let token = self.session.liveliness().declare_token(format!("svc/{name}/{}", self.session.zid())).await.map_err(|e| anyhow!("{e}"))?;
        *self.token.lock().unwrap() = Some(token);
        Ok(())
    }

    /// Adds an endpoint: `handler` answers the queries on `key`, but no wildcard query, since it may act.
    pub async fn serve<F, Fut>(self: &Arc<Self>, key: &str, handler: F) -> Result<()>
    where
        F: Fn(Request) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Reply> + Send + 'static,
    {
        self.declare(key, handler, false).await
    }

    /// Adds an endpoint that only reads: it answers wildcard queries too.
    pub async fn serve_read<F, Fut>(self: &Arc<Self>, key: &str, handler: F) -> Result<()>
    where
        F: Fn(Request) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Reply> + Send + 'static,
    {
        self.declare(key, handler, true).await
    }

    async fn declare<F, Fut>(self: &Arc<Self>, key: &str, handler: F, reads: bool) -> Result<()>
    where
        F: Fn(Request) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Reply> + Send + 'static,
    {
        let handler: Handler = Arc::new(move |r| Box::pin(handler(r)));
        let own = key.to_string();
        let q = self
            .session
            .declare_queryable(key)
            .callback(move |query| {
                if !reads && query.key_expr().as_str().contains('*') {
                    return; // dropped unanswered: the query's final reply says so
                }
                let handler = handler.clone();
                let own = own.clone();
                tokio::spawn(async move { handle(query, handler, own).await });
            })
            .await
            .map_err(|e| anyhow!("{e}"))?;
        self.queryables.lock().unwrap().push(q);
        Ok(())
    }
}

async fn handle(query: Query, handler: Handler, own: String) {
    let (data, text) = match query.payload() {
        Some(p) => {
            let bytes = p.to_bytes();
            let enc = query.encoding().cloned().unwrap_or_default();
            (payload::json(&bytes, &enc), payload::text(&bytes, &enc))
        }
        None => (Value::Null, String::new()),
    };
    let req = Request { key: query.key_expr().as_str().to_string(), data, text };
    // A wildcard query (get hub/ext/*) is answered on the endpoint's own key when that one is concrete.
    let reply_key = if req.key.contains('*') && !own.contains('*') { own } else { req.key.clone() };
    let _ = match handler(req).await {
        Ok(v) => query.reply(reply_key, v.to_string()).encoding(Encoding::APPLICATION_JSON).await,
        Err(f) if f.code == NOT_HERE => return, // dropped unanswered: the query's final reply says so
        Err(f) => query.reply_err(json!({ "message": f.message, "code": f.code }).to_string()).encoding(Encoding::APPLICATION_JSON).await,
    };
}
