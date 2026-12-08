//! Timestamped log lines (dim time, ⚠ for warnings, ✖ for errors). Zenoh's own logging goes through `tracing`
//! and is routed here at warning level and above (`init_tracing`).
use std::io::Write;
use std::sync::Mutex;

static LOCK: Mutex<()> = Mutex::new(());

fn stamp() -> String {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
    // Local time of day without a timezone database: the offset comes from libc on unix, UTC elsewhere.
    let secs = now.as_secs() as i64 + local_offset_secs();
    let ms = now.subsec_millis();
    let day = secs.rem_euclid(86_400);
    format!("{:02}:{:02}:{:02}.{:03}", day / 3600, (day / 60) % 60, day % 60, ms)
}

#[cfg(unix)]
fn local_offset_secs() -> i64 {
    // SAFETY: localtime_r writes into the struct we pass; time_t comes from time().
    unsafe {
        let t = libc::time(std::ptr::null_mut());
        let mut tm: libc::tm = std::mem::zeroed();
        if libc::localtime_r(&t, &mut tm).is_null() {
            return 0;
        }
        tm.tm_gmtoff as i64
    }
}

#[cfg(not(unix))]
fn local_offset_secs() -> i64 {
    0
}

pub fn line(err: bool, mark: &str, msg: &str) {
    let _g = LOCK.lock();
    let text = format!("\x1b[2m{}\x1b[0m {}{}\n", stamp(), mark, msg);
    if err {
        let _ = std::io::stderr().write_all(text.as_bytes());
    } else {
        let _ = std::io::stdout().write_all(text.as_bytes());
    }
}

#[macro_export]
macro_rules! info { ($($a:tt)*) => { $crate::log::line(false, "", &format!($($a)*)) } }
#[macro_export]
macro_rules! warn { ($($a:tt)*) => { $crate::log::line(true, "\x1b[33m⚠\x1b[0m ", &format!($($a)*)) } }
#[macro_export]
macro_rules! error { ($($a:tt)*) => { $crate::log::line(true, "\x1b[31m✖\x1b[0m ", &format!($($a)*)) } }

/// Zenoh logs through `tracing`: warnings and errors reach the console in our format (RUST_LOG overrides).
/// The storage manager warns whenever a get names an absent key, which is a normal KV read (a client
/// watching a parameter that was never written), so its query warnings stay off by default.
pub fn init_tracing() {
    use tracing_subscriber::EnvFilter;
    let filter = EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| EnvFilter::new("warn,zenoh_plugin_storage_manager::storages_mgt::service=error"));
    let _ = tracing_subscriber::fmt().with_env_filter(filter).with_target(true).without_time().with_writer(std::io::stderr).try_init();
}
