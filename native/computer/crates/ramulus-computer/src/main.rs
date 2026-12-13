// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors
// Derived from Cua Driver (Copyright (c) 2026 Cua AI, Inc., MIT License).

#![recursion_limit = "256"]

//! `ramulus-computer` — cross-platform MIT background computer observation and
//! input daemon for Ramulus.

mod broken_pipe;
mod bundle;
mod cli;
mod env_vars;
mod platform_main;
mod responsibility;
mod sdk_adapter;
mod serve;
mod stop;
mod v2_backend;

use platform_main::{Platform, PlatformMainHooks};
use std::sync::Arc;
use tracing_subscriber::EnvFilter;

fn init_logging() {
    let filter_spec = std::env::var("RAMULUS_COMPUTER_LOG").unwrap_or_default();
    let filter = EnvFilter::builder().parse_lossy(format!("warn,{filter_spec}"));
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_env_filter(filter)
        .init();
}

fn configure_startup_permission_mode(
    permission_mode: Option<&str>,
    dangerously_bypass_approvals: bool,
    capability_manifest: Option<&str>,
    approve_capability_manifest: bool,
    grants: &[String],
) -> anyhow::Result<()> {
    if let Some(mode) = permission_mode {
        std::env::set_var(ramulus_computer_core::authorization::PERMISSION_MODE_ENV, mode);
    } else if dangerously_bypass_approvals
        && std::env::var_os(ramulus_computer_core::authorization::PERMISSION_MODE_ENV).is_none()
    {
        std::env::set_var(
            ramulus_computer_core::authorization::PERMISSION_MODE_ENV,
            "unrestricted",
        );
    }
    if dangerously_bypass_approvals {
        std::env::set_var(ramulus_computer_core::authorization::DANGEROUS_BYPASS_ENV, "1");
    }
    if let Some(path) = capability_manifest {
        std::env::set_var(
            ramulus_computer_core::session_manifest::CAPABILITY_MANIFEST_FILE_ENV,
            path,
        );
    }
    if approve_capability_manifest {
        std::env::set_var(
            ramulus_computer_core::session_manifest::CAPABILITY_MANIFEST_APPROVED_ENV,
            "1",
        );
    }
    if !grants.is_empty() {
        ramulus_computer_core::authorization::configure_launch_grants(grants).map_err(|e| anyhow::anyhow!(e))?;
    }
    ramulus_computer_core::authorization::validate_startup_authorization()?;
    Ok(())
}

fn build_driver(
    cursor: ramulus_computer_overlay::CursorConfig,
    host_owns_permission_ux: bool,
) -> Result<Arc<ramulus_computer_runtime::CuaDriver>, ramulus_computer_runtime::DriverError> {
    ramulus_computer_runtime::CuaDriver::try_create_service_for_host(ramulus_computer_runtime::DriverHostOptions {
        cursor,
        host_owns_permission_ux,
        host_bundle_id: std::env::var(ramulus_computer_core::HOST_BUNDLE_ID_ENV).ok(),
        claude_code_compatibility: false,
        prepare_desktop_environment: true,
        register_host_tools: None,
        authorization_host: None,
        activity_observer: None,
    })
}

fn inspect_tools_without_runtime() -> serde_json::Value {
    ramulus_computer_runtime::CuaDriver::inspect_host_tools(ramulus_computer_runtime::DriverHostOptions {
        cursor: ramulus_computer_overlay::CursorConfig {
            enabled: false,
            ..ramulus_computer_overlay::CursorConfig::default()
        },
        host_owns_permission_ux: false,
        host_bundle_id: None,
        claude_code_compatibility: false,
        prepare_desktop_environment: false,
        register_host_tools: None,
        authorization_host: None,
        activity_observer: None,
    })
}

fn main() -> std::process::ExitCode {
    ramulus_computer_core::build_info::init(env!("RAMULUS_COMPUTER_GIT_SHA"));
    if let Some(code) = Platform::early_exit() {
        return std::process::ExitCode::from(code as u8);
    }
    init_logging();
    broken_pipe::install_for_finite_command_from_argv();
    let code = dispatch();
    std::process::ExitCode::from(code as u8)
}

fn dispatch() -> i32 {
    match cli::parse_command() {
        cli::Command::Version => {
            println!("ramulus-computer {}", env!("CARGO_PKG_VERSION"));
            0
        }
        cli::Command::Help => {
            cli::print_help();
            0
        }
        cli::Command::ListTools => {
            let tools = inspect_tools_without_runtime();
            cli::run_list_tools(&tools);
            0
        }
        cli::Command::Describe(name) => {
            let tools = inspect_tools_without_runtime();
            cli::run_describe(&tools, &name);
            0
        }
        cli::Command::Manifest { pretty } => {
            cli::run_manifest(pretty);
            0
        }
        cli::Command::Status { socket, pid_file, json } => {
            let sp = socket.unwrap_or_else(serve::default_socket_path);
            if json {
                cli::run_status_json(&sp);
            } else {
                serve::run_status_cmd(&sp, pid_file.as_deref());
            }
            0
        }
        cli::Command::Stop { socket, expected_pid } => {
            let sp = socket.unwrap_or_else(serve::default_socket_path);
            match expected_pid {
                Some(pid) => stop::run_pid_bound_stop_cmd(&sp, pid),
                None => serve::run_stop_cmd(&sp),
            }
            0
        }
        cli::Command::Revoke { socket, session, all } => {
            let sp = socket.unwrap_or_else(serve::default_socket_path);
            serve::run_revoke_cmd(&sp, session.as_deref(), all);
            0
        }
        cli::Command::Sessions { socket, json } => {
            let sp = socket.unwrap_or_else(serve::default_socket_path);
            serve::run_sessions_list_cmd(&sp, json);
            0
        }
        cli::Command::Permissions {
            subcommand,
            socket,
            json,
        } => {
            cli::run_permissions_cmd(&subcommand, socket, json);
            0
        }
        cli::Command::Call {
            tool,
            json_args,
            socket,
        } => {
            cli::run_call(&tool, json_args, socket);
            0
        }
        cli::Command::Serve {
            socket,
            media_socket,
            pid_file,
            permission_mode,
            dangerously_bypass_approvals,
            capability_manifest,
            approve_capability_manifest,
            no_permissions_gate,
            no_automation_prompts,
            grants,
        } => {
            let sp = socket.unwrap_or_else(serve::default_socket_path);
            let socket_lock = serve::claim_socket_for_launch(&sp);
            if let Err(error) = configure_startup_permission_mode(
                permission_mode.as_deref(),
                dangerously_bypass_approvals,
                capability_manifest.as_deref(),
                approve_capability_manifest,
                &grants,
            ) {
                eprintln!("ramulus-computer: authorization startup error: {error}");
                return Platform::STARTUP_AUTHORIZATION_EXIT;
            }
            responsibility::reexec_disclaimed_if_needed(socket_lock.as_ref());
            responsibility::warn_if_unbundled();
            if no_permissions_gate {
                ramulus_computer_core::set_no_permissions_gate_mode(true);
            }
            let gate = Platform::serve_preflight(no_permissions_gate, no_automation_prompts);
            let cursor_cfg = ramulus_computer_overlay::CursorConfig::from_args();
            let driver = match build_driver(cursor_cfg.clone(), ramulus_computer_core::embedded_mode()) {
                Ok(driver) => driver,
                Err(error) => {
                    eprintln!("ramulus-computer: cannot create desktop runtime: {error}");
                    return 1;
                }
            };
            gate.hold(&driver);
            let serve_driver = driver.clone();
            let pid_file = serve::PidFile::from_arg(pid_file);
            Platform::run_long_lived(
                move || {
                    serve::run_serve_cmd(serve_driver, &sp, media_socket.as_deref(), pid_file, socket_lock);
                    0
                },
                move || {
                    gate.settle(driver);
                    cursor_cfg.enabled
                },
            )
        }
    }
}

#[cfg(test)]
pub(crate) fn test_runtime_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: std::sync::OnceLock<tokio::sync::Mutex<()>> = std::sync::OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

#[cfg(test)]
static PROBE_CALL_COUNTER: std::sync::Mutex<Option<Arc<std::sync::atomic::AtomicUsize>>> = std::sync::Mutex::new(None);

#[cfg(test)]
fn register_probe_tools(reg: &mut ramulus_computer_core::tool::ToolRegistry) {
    struct ProbeScreenSizeTool;
    #[async_trait::async_trait]
    impl ramulus_computer_core::tool::Tool for ProbeScreenSizeTool {
        fn def(&self) -> &ramulus_computer_core::tool::ToolDef {
            static DEF: std::sync::OnceLock<ramulus_computer_core::tool::ToolDef> = std::sync::OnceLock::new();
            DEF.get_or_init(|| ramulus_computer_core::tool::ToolDef {
                name: "get_screen_size".into(),
                description: "Probe screen size".into(),
                input_schema: serde_json::json!({"type": "object"}),
                read_only: true,
                destructive: false,
                idempotent: true,
                open_world: false,
            })
        }

        async fn invoke(&self, _args: serde_json::Value) -> ramulus_computer_core::protocol::ToolResult {
            if let Some(counter) = PROBE_CALL_COUNTER.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
                counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            }
            ramulus_computer_core::protocol::ToolResult::text("probe ran")
                .with_structured(serde_json::json!({"width": 1440.0, "height": 900.0, "scale_factor": 1.0}))
        }
    }
    reg.register(Box::new(ProbeScreenSizeTool));
}

#[cfg(test)]
pub(crate) async fn probe_sdk() -> (
    Arc<ramulus_computer_runtime::CuaDriver>,
    Arc<sdk_adapter::SdkAdapter>,
    Arc<std::sync::atomic::AtomicUsize>,
) {
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    *PROBE_CALL_COUNTER.lock().unwrap_or_else(|e| e.into_inner()) = Some(calls.clone());
    let driver =
        ramulus_computer_runtime::CuaDriver::try_create_service_for_host(ramulus_computer_runtime::DriverHostOptions {
            cursor: ramulus_computer_overlay::CursorConfig {
                enabled: false,
                ..ramulus_computer_overlay::CursorConfig::default()
            },
            host_owns_permission_ux: false,
            host_bundle_id: None,
            claude_code_compatibility: false,
            prepare_desktop_environment: false,
            register_host_tools: Some(register_probe_tools),
            authorization_host: None,
            activity_observer: None,
        })
        .expect("probe service driver");
    let sdk = sdk_adapter::SdkAdapter::load(driver.clone())
        .await
        .expect("probe SdkAdapter::load");
    (driver, sdk, calls)
}
