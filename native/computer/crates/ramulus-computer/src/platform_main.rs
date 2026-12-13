// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors
// Derived from Cua Driver (Copyright (c) 2026 Cua AI, Inc., MIT License).

//! Operating-system entry hooks for `ramulus-computer`.

use std::sync::Arc;

pub(crate) struct Platform;

pub(crate) trait PlatformMainHooks {
    const STARTUP_AUTHORIZATION_EXIT: i32;

    fn early_exit() -> Option<i32>;

    fn serve_preflight(no_permissions_gate: bool, no_automation_prompts: bool) -> ServeGate;

    fn run_long_lived(work: impl FnOnce() -> i32 + Send + 'static, on_main: impl FnOnce() -> bool) -> i32;
}

#[cfg(target_os = "macos")]
impl PlatformMainHooks for Platform {
    const STARTUP_AUTHORIZATION_EXIT: i32 = 64;

    fn early_exit() -> Option<i32> {
        // `launch_app` makes its LaunchServices call from a copy of this
        // executable started with only the launch environment, so launched
        // apps never inherit the driver's own variables (#9299). It must run
        // before anything else reads configuration or initializes daemon state.
        if let Some(code) = ramulus_computer_macos::apps::launch_helper::run_launch_helper_if_requested() {
            return Some(code);
        }
        if let Some(code) = ramulus_computer_macos::permissions::gate::run_permission_probe_if_requested() {
            return Some(code);
        }
        if let Some(args) = ramulus_computer_macos::permissions::guide::resume_serve_args() {
            use std::os::unix::process::CommandExt as _;
            if let Ok(exe) = std::env::current_exe() {
                let error = std::process::Command::new(exe).args(&args).exec();
                eprintln!("ramulus-computer: could not reopen after permission guide: {error}");
            }
        }
        None
    }

    fn serve_preflight(no_permissions_gate: bool, no_automation_prompts: bool) -> ServeGate {
        ramulus_computer_macos::apple_events::refuse_ungranted_automation(no_automation_prompts);
        let opts = ramulus_computer_macos::permissions::GateOpts::from_env_and_flag(no_permissions_gate);
        ServeGate { opts }
    }

    fn run_long_lived(work: impl FnOnce() -> i32 + Send + 'static, on_main: impl FnOnce() -> bool) -> i32 {
        let worker = std::thread::Builder::new()
            .name("ramulus-computer-serve".into())
            .spawn(move || {
                let code = std::panic::catch_unwind(std::panic::AssertUnwindSafe(work));
                std::process::exit(code.unwrap_or(101))
            })
            .expect("spawn long-lived worker thread");
        if on_main() {
            ramulus_computer_macos::cursor::overlay::run_on_main_thread();
        }
        let _ = worker.join();
        101
    }
}

#[cfg(target_os = "macos")]
pub(crate) struct ServeGate {
    opts: ramulus_computer_macos::permissions::GateOpts,
}

#[cfg(target_os = "macos")]
impl ServeGate {
    pub(crate) fn hold(&self, driver: &ramulus_computer_runtime::CuaDriver) {
        crate::serve::set_permission_gate_pending(driver, !self.opts.opt_out);
    }

    pub(crate) fn settle(self, driver: Arc<ramulus_computer_runtime::CuaDriver>) {
        use ramulus_computer_macos::permissions::gate;

        let slow_opts = self.opts.after_timeout();
        let gate_result = ramulus_computer_macos::permissions::run_if_needed_with_observer(self.opts, |_, _| {});
        crate::serve::settle_permission_gate(driver, gate_result.is_ok(), move || gate::wait_for_grants(&slow_opts));
        if let Err(e) = gate_result {
            eprintln!("[ramulus-computer] permissions gate: {e}");
            eprintln!(
                "[ramulus-computer] desktop tool calls remain gated until Accessibility and \
                 Screen Recording are granted; still checking in the background."
            );
        }
    }
}

#[cfg(not(target_os = "macos"))]
impl PlatformMainHooks for Platform {
    const STARTUP_AUTHORIZATION_EXIT: i32 = 1;

    fn early_exit() -> Option<i32> {
        #[cfg(target_os = "windows")]
        if let Some(code) = ramulus_computer_windows::standard_user_launch::run_shell_launch_helper_if_requested() {
            return Some(code);
        }
        None
    }

    fn serve_preflight(no_permissions_gate: bool, no_automation_prompts: bool) -> ServeGate {
        let _ = (no_permissions_gate, no_automation_prompts);
        ServeGate
    }

    fn run_long_lived(work: impl FnOnce() -> i32 + Send + 'static, _on_main: impl FnOnce() -> bool) -> i32 {
        std::thread::Builder::new()
            .name("ramulus-computer-serve".into())
            .spawn(work)
            .expect("spawn long-lived worker thread")
            .join()
            .unwrap_or(101)
    }
}

#[cfg(not(target_os = "macos"))]
pub(crate) struct ServeGate;

#[cfg(not(target_os = "macos"))]
impl ServeGate {
    pub(crate) fn hold(&self, _driver: &ramulus_computer_runtime::CuaDriver) {}

    pub(crate) fn settle(self, _driver: Arc<ramulus_computer_runtime::CuaDriver>) {}
}
