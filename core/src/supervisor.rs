//! Supervisor runs one child process: a crash restarts it after an exponential backoff, which resets once a run has
//! lasted `STABLE_AFTER`. Stop asks gracefully, then terminates, then kills.
//!
//! It can also adopt a process it did not start (a backend that outlived the previous agent run, found by its run
//! token: `adopt`): it watches the pid instead of waiting on a child, signals it by pid, and treats its end like a
//! child's (its exit status is unknown, so an end it did not ask for counts as a crash and restarts the backend as a
//! child of this agent).
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, watch};

const STABLE_AFTER: Duration = Duration::from_secs(15);
const TERM_AFTER: Duration = Duration::from_millis(1500);
const KILL_AFTER: Duration = Duration::from_secs(3);
/// How often an adopted process's pid is checked (Windows asks tasklist, so less often).
const PID_POLL: Duration = if cfg!(windows) { Duration::from_secs(2) } else { Duration::from_millis(500) };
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
    /// The graceful step (a shutdown message naming the process).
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

    /// Takes over a running process this supervisor did not start (it outlived the previous hub): `pid` is then
    /// watched, stopped and killed like a child, and restarted as a child when it ends unasked.
    pub fn adopt(self: &Arc<Self>, pid: u32) {
        let (ctl_tx, ctl_rx) = mpsc::unbounded_channel();
        let (exit_tx, exit_rx) = watch::channel(false);
        {
            let mut st = self.st.lock().unwrap();
            if st.pid.is_some() || st.timer.is_some() || st.launching {
                return;
            }
            st.stopping = false;
            st.pid = Some(pid);
            st.ctl = Some(ctl_tx);
            st.exited = Some(exit_rx);
            st.started_at = Some(Instant::now());
        }
        let me = self.clone();
        tokio::spawn(async move { me.watch_pid(pid, ctl_rx, exit_tx).await });
    }

    async fn watch_pid(self: Arc<Self>, pid: u32, mut ctl: mpsc::UnboundedReceiver<Ctl>, exit_tx: watch::Sender<bool>) {
        let mut tick = tokio::time::interval(PID_POLL);
        loop {
            tokio::select! {
                _ = tick.tick() => if !pid_alive(pid).await { break },
                Some(c) = ctl.recv() => signal_pid(pid, matches!(c, Ctl::Kill)).await,
            }
        }
        // Not our child: its exit status is unknown, so an end nobody asked for counts as a crash.
        let info = ExitInfo { code: -1, signal: String::new(), reason: Reason::Clean, delay: Duration::ZERO, error: String::new() };
        self.exited(info, exit_tx);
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
        let info = ExitInfo { code, signal, reason: Reason::Clean, delay: Duration::ZERO, error: status.err().map(|e| e.to_string()).unwrap_or_default() };
        self.exited(info, exit_tx);
    }

    /// The process ended: classify the end, schedule a restart after a crash, and tell the owner.
    fn exited(self: Arc<Self>, mut info: ExitInfo, exit_tx: watch::Sender<bool>) {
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

/// The machine's current boot, a new id after every restart; None where the system names none (Windows).
#[cfg(target_os = "macos")]
pub fn boot_id() -> Option<String> {
    let mut buf = [0u8; 64];
    let mut len = buf.len();
    // SAFETY: the name is NUL-terminated, and sysctlbyname writes at most `len` bytes into `buf`.
    let rc = unsafe { libc::sysctlbyname(c"kern.bootsessionuuid".as_ptr(), buf.as_mut_ptr().cast(), &mut len, std::ptr::null_mut(), 0) };
    let id = std::str::from_utf8(buf.get(..len)?).ok()?.trim_end_matches('\0').trim();
    (rc == 0 && !id.is_empty()).then(|| id.to_string())
}

#[cfg(target_os = "linux")]
pub fn boot_id() -> Option<String> {
    let id = std::fs::read_to_string("/proc/sys/kernel/random/boot_id").ok()?;
    Some(id.trim().to_string()).filter(|id| !id.is_empty())
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
pub fn boot_id() -> Option<String> {
    None
}

/// Whether a process with this pid exists (a process of another user counts).
#[cfg(unix)]
pub async fn pid_alive(pid: u32) -> bool {
    let Ok(pid) = i32::try_from(pid) else { return false };
    // SAFETY: signal 0 only checks that the process exists and may be signalled.
    if unsafe { libc::kill(pid, 0) } == 0 {
        return true;
    }
    std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

#[cfg(not(unix))]
pub async fn pid_alive(pid: u32) -> bool {
    let out = tokio::process::Command::new("tasklist").args(["/FI", &format!("PID eq {pid}"), "/NH", "/FO", "CSV"]).output().await;
    out.is_ok_and(|o| String::from_utf8_lossy(&o.stdout).contains(&format!("\"{pid}\"")))
}

/// SIGTERM, or SIGKILL with `kill`, to a process by pid (an adopted one: not our child).
#[cfg(unix)]
async fn signal_pid(pid: u32, kill: bool) {
    if let Ok(pid) = i32::try_from(pid) {
        // SAFETY: signalling the pid of a backend whose run token named it when it was adopted.
        unsafe {
            libc::kill(pid, if kill { libc::SIGKILL } else { libc::SIGTERM });
        }
    }
}

/// Windows has no SIGTERM: the graceful steps come first, then this.
#[cfg(not(unix))]
async fn signal_pid(pid: u32, _kill: bool) {
    let _ = tokio::process::Command::new("taskkill").args(["/PID", &pid.to_string(), "/T", "/F"]).output().await;
}

/// Children get their own process group: Ctrl+C in the terminal reaches only the agent, which then stops them in
/// order, and a crashed agent takes none of them with it.
pub fn detach(cmd: &mut Command) {
    #[cfg(unix)]
    cmd.process_group(0);
    #[cfg(windows)]
    cmd.creation_flags(0x0000_0200); // CREATE_NEW_PROCESS_GROUP
}
