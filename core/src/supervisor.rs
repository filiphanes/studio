//! Supervisor runs one child process: a crash restarts it after an exponential backoff, which resets once a run has
//! lasted `STABLE_AFTER`. Stop asks gracefully, then terminates, then kills.
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, watch};

const STABLE_AFTER: Duration = Duration::from_secs(15);
const TERM_AFTER: Duration = Duration::from_millis(1500);
const KILL_AFTER: Duration = Duration::from_secs(3);
const BACKOFF: [Duration; 6] = [
    Duration::from_millis(500),
    Duration::from_secs(1),
    Duration::from_secs(2),
    Duration::from_secs(5),
    Duration::from_secs(10),
    Duration::from_secs(20),
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reason {
    Stopped,
    Clean,
    Crashed,
    /// The process could not be started.
    Failed,
}

#[derive(Debug, Clone)]
pub struct ExitInfo {
    pub code: i32,
    pub signal: String,
    pub reason: Reason,
    pub delay: Duration,
    pub error: String,
}

pub struct Hooks {
    /// A configured, not yet spawned command.
    pub launch: Box<dyn Fn() -> anyhow::Result<Command> + Send + Sync>,
    /// The child was spawned (take its stdio here); `restart`: after a crash.
    pub on_spawn: Box<dyn Fn(&mut Child, bool) + Send + Sync>,
    /// Called before stop() returns; must not wait for the supervisor.
    pub on_exit: Box<dyn Fn(ExitInfo) + Send + Sync>,
    pub should_restart: Box<dyn Fn() -> bool + Send + Sync>,
    /// The graceful steps (a shutdown message, closing stdin).
    pub graceful: Box<dyn Fn() + Send + Sync>,
}

#[derive(Default)]
struct State {
    pid: Option<u32>,
    ctl: Option<mpsc::UnboundedSender<Ctl>>,
    exited: Option<watch::Receiver<bool>>,
    timer: Option<tokio::task::JoinHandle<()>>,
    launching: bool,
    stopping: bool,
    attempt: usize,
    restarts: u32,
    started_at: Option<Instant>,
    last_crashed: bool,
}

enum Ctl {
    Kill,
    Term,
}

pub struct Supervisor {
    hooks: Hooks,
    st: Mutex<State>,
}

impl Supervisor {
    pub fn new(hooks: Hooks) -> Arc<Self> {
        Arc::new(Supervisor { hooks, st: Mutex::new(State::default()) })
    }

    pub fn running(&self) -> bool {
        self.st.lock().unwrap().pid.is_some()
    }
    pub fn pending(&self) -> bool {
        self.st.lock().unwrap().timer.is_some()
    }
    pub fn restarts(&self) -> u32 {
        self.st.lock().unwrap().restarts
    }
    pub fn reset_backoff(&self) {
        self.st.lock().unwrap().attempt = 0;
    }

    /// Launches the process unless it is running or a restart is scheduled.
    pub fn start(self: &Arc<Self>) {
        {
            let mut st = self.st.lock().unwrap();
            if st.pid.is_some() || st.timer.is_some() || st.launching {
                return;
            }
            st.stopping = false;
            st.launching = true;
        }
        // launch runs unlocked: it may take its owner's locks, and the owner reads our state under them.
        let spawned = (self.hooks.launch)().and_then(|mut c| c.spawn().map_err(anyhow::Error::from));
        let mut child = match spawned {
            Ok(c) => c,
            Err(e) => {
                self.st.lock().unwrap().launching = false;
                (self.hooks.on_exit)(ExitInfo { code: -1, signal: String::new(), reason: Reason::Failed, delay: Duration::ZERO, error: e.to_string() });
                return;
            }
        };
        let (ctl_tx, ctl_rx) = mpsc::unbounded_channel();
        let (exit_tx, exit_rx) = watch::channel(false);
        let restart = {
            let mut st = self.st.lock().unwrap();
            st.launching = false;
            st.pid = child.id();
            st.ctl = Some(ctl_tx);
            st.exited = Some(exit_rx);
            st.started_at = Some(Instant::now());
            st.last_crashed
        };
        (self.hooks.on_spawn)(&mut child, restart);
        let me = self.clone();
        tokio::spawn(async move { me.wait(child, ctl_rx, exit_tx).await });
    }

    async fn wait(self: Arc<Self>, mut child: Child, mut ctl: mpsc::UnboundedReceiver<Ctl>, exit_tx: watch::Sender<bool>) {
        let status = loop {
            tokio::select! {
                s = child.wait() => break s,
                Some(c) = ctl.recv() => match c {
                    Ctl::Kill => { let _ = child.start_kill(); }
                    Ctl::Term => terminate(&mut child),
                },
            }
        };
        let (code, signal) = match &status {
            Ok(s) => (s.code().unwrap_or(-1), exit_signal(s)),
            Err(_) => (-1, String::new()),
        };
        let mut info = ExitInfo { code, signal, reason: Reason::Clean, delay: Duration::ZERO, error: status.err().map(|e| e.to_string()).unwrap_or_default() };
        {
            let mut st = self.st.lock().unwrap();
            st.pid = None;
            st.ctl = None;
            let uptime = st.started_at.map(|t| t.elapsed()).unwrap_or_default();
            if st.stopping {
                st.stopping = false;
                st.last_crashed = false;
                info.reason = Reason::Stopped;
            } else if info.code == 0 && info.signal.is_empty() {
                st.last_crashed = false;
                info.reason = Reason::Clean;
            } else {
                if uptime > STABLE_AFTER {
                    st.attempt = 0;
                }
                info.delay = BACKOFF[st.attempt.min(BACKOFF.len() - 1)];
                st.attempt += 1;
                st.restarts += 1;
                st.last_crashed = true;
                info.reason = Reason::Crashed;
                let me = self.clone();
                let delay = info.delay;
                st.timer = Some(tokio::spawn(async move {
                    tokio::time::sleep(delay).await;
                    me.st.lock().unwrap().timer = None;
                    if (me.hooks.should_restart)() {
                        me.start();
                    }
                }));
            }
        }
        (self.hooks.on_exit)(info);
        let _ = exit_tx.send(true);
    }

    /// SIGKILL (a simulated hard crash: the supervisor restarts it).
    pub fn kill(&self) {
        if let Some(ctl) = &self.st.lock().unwrap().ctl {
            let _ = ctl.send(Ctl::Kill);
        }
    }

    /// Cancels a pending restart and stops the process gracefully; returns once the process has exited.
    pub async fn stop(&self) {
        let (ctl, mut exited) = {
            let mut st = self.st.lock().unwrap();
            if let Some(t) = st.timer.take() {
                t.abort();
            }
            let (Some(ctl), Some(exited)) = (st.ctl.clone(), st.exited.clone()) else { return };
            st.stopping = true;
            (ctl, exited)
        };
        (self.hooks.graceful)();
        let started = Instant::now();
        let mut termed = false;
        loop {
            if *exited.borrow() {
                return;
            }
            let elapsed = started.elapsed();
            let next = if !termed { TERM_AFTER.saturating_sub(elapsed) } else { KILL_AFTER.saturating_sub(elapsed) };
            match tokio::time::timeout(next, exited.changed()).await {
                Ok(Ok(())) => continue,
                Ok(Err(_)) => return,
                Err(_) => {
                    if !termed {
                        termed = true;
                        let _ = ctl.send(Ctl::Term);
                    } else {
                        let _ = ctl.send(Ctl::Kill);
                        let _ = exited.changed().await;
                        return;
                    }
                }
            }
        }
    }
}

#[cfg(unix)]
fn terminate(child: &mut Child) {
    if let Some(pid) = child.id() {
        // SAFETY: sending a signal to our own child's pid.
        unsafe {
            libc::kill(pid as i32, libc::SIGTERM);
        }
    }
}

/// Windows has no SIGTERM: the graceful steps come first, then this.
#[cfg(not(unix))]
fn terminate(child: &mut Child) {
    let _ = child.start_kill();
}

#[cfg(unix)]
fn exit_signal(s: &std::process::ExitStatus) -> String {
    use std::os::unix::process::ExitStatusExt;
    match s.signal() {
        Some(libc::SIGKILL) => "SIGKILL".into(),
        Some(libc::SIGTERM) => "SIGTERM".into(),
        Some(libc::SIGINT) => "SIGINT".into(),
        Some(libc::SIGSEGV) => "SIGSEGV".into(),
        Some(libc::SIGABRT) => "SIGABRT".into(),
        Some(libc::SIGHUP) => "SIGHUP".into(),
        Some(libc::SIGBUS) => "SIGBUS".into(),
        Some(n) => format!("signal {n}"),
        None => String::new(),
    }
}

#[cfg(not(unix))]
fn exit_signal(_: &std::process::ExitStatus) -> String {
    String::new()
}

/// Children get their own process group, so Ctrl+C in the terminal reaches only the hub, which then stops them
/// in order.
pub fn detach(cmd: &mut Command) {
    #[cfg(unix)]
    cmd.process_group(0);
    #[cfg(windows)]
    cmd.creation_flags(0x0000_0200); // CREATE_NEW_PROCESS_GROUP
}
