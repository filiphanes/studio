//! Services on Zenoh queryables, the Rust half of public/services.js: each client is one service, every endpoint a
//! queryable on its key expression, with stats. A service is discoverable at svc/<name>/<instance> (a queryable
//! answering its info and live stats), so `get svc/**` lists every service in the studio.
//!
//! Replies are JSON; a failure is a Zenoh error reply whose payload is { message, code } (code: an HTTP-style
//! status). Every queryable serves broadcast-style: all matching endpoints receive a request, the first reply wins.
use crate::payload;
use anyhow::{Result, anyhow};
use serde_json::{Value, json};
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Instant;
use zenoh::bytes::Encoding;
use zenoh::query::Query;

/// A service error: an HTTP-style code and a message.
#[derive(Debug)]
pub struct Failure {
    pub code: u16,
    pub message: String,
}

impl Failure {
    pub fn new(code: u16, message: impl Into<String>) -> Self {
        Failure { code, message: message.into() }
    }
}

/// An error that answers 404 when it reaches a service reply (an unknown extension, for one).
#[derive(Debug)]
pub struct NotFound(pub String);

impl std::fmt::Display for NotFound {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for NotFound {}

impl From<anyhow::Error> for Failure {
    fn from(e: anyhow::Error) -> Self {
        let code = if e.downcast_ref::<NotFound>().is_some() { 404 } else { 500 };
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

#[derive(Default, Clone)]
struct Stats {
    num_requests: u64,
    num_errors: u64,
    processing_ns: u128,
    last_error: String,
}

struct Endpoint {
    name: String,
    key: String,
    stats: Mutex<Stats>,
}

pub struct Service {
    session: zenoh::Session,
    name: String,
    version: String,
    description: String,
    instance: String,
    endpoints: Mutex<Vec<Arc<Endpoint>>>,
    queryables: Mutex<Vec<zenoh::query::Queryable<()>>>,
}

impl Service {
    pub async fn new(session: zenoh::Session, name: &str, version: &str, description: &str) -> Result<Arc<Service>> {
        let instance = session.zid().to_string();
        let svc = Arc::new(Service {
            session: session.clone(),
            name: name.to_string(),
            version: version.to_string(),
            description: description.to_string(),
            instance: instance.clone(),
            endpoints: Mutex::new(Vec::new()),
            queryables: Mutex::new(Vec::new()),
        });
        let me = Arc::downgrade(&svc);
        let own = format!("svc/{name}/{instance}");
        let q = session
            .declare_queryable(own.clone())
            .callback(move |query| {
                if let Some(svc) = me.upgrade() {
                    let info = svc.info();
                    let own = own.clone();
                    tokio::spawn(async move {
                        let _ = query.reply(own, info.to_string()).encoding(Encoding::APPLICATION_JSON).await;
                    });
                }
            })
            .await
            .map_err(|e| anyhow!("{e}"))?;
        svc.queryables.lock().unwrap().push(q);
        Ok(svc)
    }

    /// The service's info and live stats: { name, id, version, description, endpoints: [{ name, key, num_requests,
    /// num_errors, average_processing_time (ns), last_error }] }.
    pub fn info(&self) -> Value {
        let endpoints: Vec<Value> = self
            .endpoints
            .lock()
            .unwrap()
            .iter()
            .map(|ep| {
                let s = ep.stats.lock().unwrap().clone();
                json!({
                    "name": ep.name, "key": ep.key, "num_requests": s.num_requests, "num_errors": s.num_errors,
                    "average_processing_time": if s.num_requests > 0 { (s.processing_ns / s.num_requests as u128) as u64 } else { 0 },
                    "last_error": s.last_error,
                })
            })
            .collect();
        json!({ "name": self.name, "id": self.instance, "version": self.version, "description": self.description, "endpoints": endpoints })
    }

    /// Adds an endpoint: `handler` answers every query on `key`.
    pub async fn serve<F, Fut>(self: &Arc<Self>, name: &str, key: &str, handler: F) -> Result<()>
    where
        F: Fn(Request) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Reply> + Send + 'static,
    {
        let handler: Handler = Arc::new(move |r| Box::pin(handler(r)));
        let ep = Arc::new(Endpoint { name: name.to_string(), key: key.to_string(), stats: Mutex::new(Stats::default()) });
        self.endpoints.lock().unwrap().push(ep.clone());
        let q = self
            .session
            .declare_queryable(key)
            .callback(move |query| {
                let handler = handler.clone();
                let ep = ep.clone();
                tokio::spawn(async move { handle(query, handler, ep).await });
            })
            .await
            .map_err(|e| anyhow!("{e}"))?;
        self.queryables.lock().unwrap().push(q);
        Ok(())
    }
}

async fn handle(query: Query, handler: Handler, ep: Arc<Endpoint>) {
    let start = Instant::now();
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
    let reply_key = if req.key.contains('*') && !ep.key.contains('*') { ep.key.clone() } else { req.key.clone() };
    let result = handler(req).await;
    {
        let mut s = ep.stats.lock().unwrap();
        s.num_requests += 1;
        s.processing_ns += start.elapsed().as_nanos();
        if let Err(f) = &result {
            s.num_errors += 1;
            s.last_error = format!("{}:{}", f.code, f.message);
        }
    }
    let _ = match result {
        Ok(v) => query.reply(reply_key, v.to_string()).encoding(Encoding::APPLICATION_JSON).await,
        Err(f) => query.reply_err(json!({ "message": f.message, "code": f.code }).to_string()).encoding(Encoding::APPLICATION_JSON).await,
    };
}
