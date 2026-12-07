//! studio patch: coalesced WebSocket writes.
//!
//! Upstream forwards the connection's queue to the socket and flushes whenever the queue is empty. In a fan-out
//! every subscriber connection gets one message per routed sample, so that was one `send` syscall per delivery,
//! most of the hub's CPU under load.
//!
//! Here the writer of a connection sleeps on a `Notify` and, once woken, writes everything queued and flushes once.
//! A wake-up normally happens at once. While a connection's incoming loop handles a message it already had
//! buffered, the wake-ups that message causes are held (zenoh routes a put to the in-process sessions of the other
//! connections synchronously, on the same thread). They are released when that input runs dry, when the handler
//! really suspends, or after `HOLD` at the latest. That is the NATS server's scheme, one flush per subscriber per
//! read of the publisher's socket, and it costs a lone message nothing.

use std::{
    cell::RefCell,
    future::Future,
    pin::Pin,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    task::{Context, Poll},
    time::{Duration, Instant},
};

use flume::{SendError, Sender};
use tokio::sync::Notify;

use crate::interface::{OutRemoteMessage, SequenceId};

pub(crate) type Item = (OutRemoteMessage, Option<SequenceId>);

/// The longest a held wake-up waits for the rest of its burst.
pub(crate) const HOLD: Duration = Duration::from_micros(200);

/// Wakes one connection's writer.
#[derive(Default)]
pub(crate) struct Wake {
    notify: Notify,
    held: AtomicBool,
}

impl Wake {
    pub(crate) async fn wait(&self) {
        self.notify.notified().await
    }

    fn signal(self: &Arc<Self>) {
        HELD.with(|h| match h.borrow_mut().as_mut() {
            Some(list) => {
                if !self.held.swap(true, Ordering::AcqRel) {
                    list.push(self.clone());
                }
            }
            None => self.notify.notify_one(),
        })
    }
}

/// The connection's queue: a send also wakes (or holds a wake-up for) its writer.
#[derive(Clone)]
pub(crate) struct WsTx {
    tx: Sender<Item>,
    wake: Arc<Wake>,
}

impl WsTx {
    pub(crate) fn new(tx: Sender<Item>, wake: Arc<Wake>) -> Self {
        Self { tx, wake }
    }

    pub(crate) fn send(&self, item: Item) -> Result<(), SendError<Item>> {
        self.tx.send(item)?;
        self.wake.signal();
        Ok(())
    }
}

thread_local! {
    static HELD: RefCell<Option<Vec<Arc<Wake>>>> = const { RefCell::new(None) };
}

/// The wake-ups one incoming loop holds.
#[derive(Default)]
pub(crate) struct Held {
    list: Vec<Arc<Wake>>,
    since: Option<Instant>,
}

impl Held {
    pub(crate) fn release(&mut self) {
        for w in self.list.drain(..) {
            w.held.store(false, Ordering::Release);
            w.notify.notify_one();
        }
        self.since = None;
    }

    /// Releases when the oldest held wake-up has waited `HOLD`.
    pub(crate) fn release_if_due(&mut self) {
        match self.since {
            Some(t) if t.elapsed() >= HOLD => self.release(),
            None if !self.list.is_empty() => self.since = Some(Instant::now()),
            _ => {}
        }
    }

    /// Runs `fut` with the wake-ups it causes on this thread held here (released at once if it suspends).
    pub(crate) fn hold<'a, F: Future + Unpin>(&'a mut self, fut: F) -> Holding<'a, F> {
        Holding { fut, held: self }
    }
}

impl Drop for Held {
    fn drop(&mut self) {
        self.release();
    }
}

pub(crate) struct Holding<'a, F> {
    fut: F,
    held: &'a mut Held,
}

impl<F: Future + Unpin> Future for Holding<'_, F> {
    type Output = F::Output;

    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<F::Output> {
        let this = self.get_mut();
        let outer = HELD.with(|h| h.replace(Some(std::mem::take(&mut this.held.list))));
        let out = Pin::new(&mut this.fut).poll(cx);
        this.held.list = HELD.with(|h| h.replace(outer)).unwrap_or_default();
        if out.is_pending() {
            this.held.release();
        }
        out
    }
}
