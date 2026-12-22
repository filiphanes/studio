//! What differs between the systems: where CEF is, the private copy of stdout, the way out.

use std::fs::File;
use std::path::Path;

#[cfg(target_os = "macos")]
const FRAMEWORK: &str = "Chromium Embedded Framework.framework";

/// Loads CEF. macOS only: it finds the framework beside the executable at run time. The others link it.
#[cfg(target_os = "macos")]
pub fn load() {
    use std::os::unix::ffi::OsStrExt;
    let library = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.canonicalize().ok())
        .map(|exe| exe.with_file_name(FRAMEWORK).join("Chromium Embedded Framework"));
    let loaded = library.as_ref().is_some_and(|library| {
        let path = std::ffi::CString::new(library.as_os_str().as_bytes()).unwrap_or_default();
        // SAFETY: a C string that outlives the call.
        unsafe { cef::load_library(Some(&*path.as_ptr().cast())) == 1 }
    });
    if !loaded {
        eprintln!("gst-page: cannot load {library:?}");
        std::process::exit(3);
    }
}

#[cfg(not(target_os = "macos"))]
pub fn load() {}

/// Names the files that CEF would look for in an app bundle, and this executable as the one for its other processes.
#[cfg(target_os = "macos")]
pub fn locate(folder: &Path, settings: &mut cef::Settings) {
    let path = |path: &Path| cef::CefString::from(path.to_string_lossy().as_ref());
    settings.framework_dir_path = path(&folder.join(FRAMEWORK));
    settings.main_bundle_path = path(folder);
    settings.browser_subprocess_path = path(&std::env::current_exe().unwrap_or_default());
}

#[cfg(not(target_os = "macos"))]
pub fn locate(_folder: &Path, _settings: &mut cef::Settings) {}

/// macOS: the application object must be one that answers CEF's questions, and must exist before CEF starts.
#[cfg(target_os = "macos")]
pub fn prepare() {
    mac::Application::make();
}

#[cfg(not(target_os = "macos"))]
pub fn prepare() {}

/// Takes stdout for the pictures. Whatever else writes to it (a driver, a library) goes to the log from now on.
#[cfg(unix)]
pub fn take_stdout() -> File {
    use std::os::fd::AsFd;
    let pipe = std::io::stdout().as_fd().try_clone_to_owned().expect("a copy of stdout");
    // SAFETY: both are open standard streams.
    unsafe { libc::dup2(libc::STDERR_FILENO, libc::STDOUT_FILENO) };
    File::from(pipe)
}

#[cfg(windows)]
pub fn take_stdout() -> File {
    use std::os::windows::io::AsHandle;
    use windows_sys::Win32::System::Console::{GetStdHandle, STD_ERROR_HANDLE, STD_OUTPUT_HANDLE, SetStdHandle};
    let pipe = std::io::stdout().as_handle().try_clone_to_owned().expect("a copy of stdout");
    // SAFETY: plain calls on the process's own standard handles.
    unsafe { SetStdHandle(STD_OUTPUT_HANDLE, GetStdHandle(STD_ERROR_HANDLE)) };
    File::from(pipe)
}

/// Ends the process at once, without Chromium's shutdown (which waits for the page); its other processes follow.
#[cfg(unix)]
pub fn exit(code: i32) -> ! {
    // SAFETY: ends the process.
    unsafe { libc::_exit(code) }
}

#[cfg(windows)]
pub fn exit(code: i32) -> ! {
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, TerminateProcess};
    // SAFETY: ends the process.
    unsafe { TerminateProcess(GetCurrentProcess(), code as u32) };
    std::process::exit(code)
}

#[cfg(target_os = "macos")]
mod mac {
    use std::cell::Cell;

    use cef::application_mac::{CefAppProtocol, CrAppControlProtocol, CrAppProtocol};
    use objc2::runtime::Bool;
    use objc2::{DefinedClass, MainThreadMarker, define_class, msg_send, rc::Retained};
    use objc2_app_kit::{NSApplication, NSApplicationActivationPolicy, NSEvent};

    define_class!(
        #[unsafe(super(NSApplication))]
        #[ivars = Cell<bool>]
        #[name = "GstPageApplication"]
        pub struct Application;

        impl Application {
            #[unsafe(method(sendEvent:))]
            unsafe fn send_event(&self, event: &NSEvent) {
                let before = self.ivars().replace(true);
                let _: () = unsafe { msg_send![super(self), sendEvent: event] };
                self.ivars().set(before);
            }
        }

        unsafe impl CrAppProtocol for Application {
            #[unsafe(method(isHandlingSendEvent))]
            unsafe fn is_handling_send_event(&self) -> Bool {
                self.ivars().get().into()
            }
        }

        unsafe impl CrAppControlProtocol for Application {
            #[unsafe(method(setHandlingSendEvent:))]
            unsafe fn set_handling_send_event(&self, handling: Bool) {
                self.ivars().set(handling.as_bool());
            }
        }

        unsafe impl CefAppProtocol for Application {}
    );

    impl Application {
        pub fn make() {
            let _main = MainThreadMarker::new().expect("the main thread");
            // SAFETY: `sharedApplication` makes the application of the class it is sent to.
            let app: Retained<Application> = unsafe { msg_send![<Application as objc2::ClassType>::class(), sharedApplication] };
            // No Dock icon, no menu bar.
            app.setActivationPolicy(NSApplicationActivationPolicy::Prohibited);
        }
    }
}
