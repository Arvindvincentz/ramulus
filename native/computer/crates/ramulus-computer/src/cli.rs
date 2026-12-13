// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors
// Derived from Cua Driver (Copyright (c) 2026 Cua AI, Inc., MIT License).

//! Command-line interface for `ramulus-computer`.

use ramulus_computer_core::daemon::{
    probe_presence, send_request, DaemonClientKind, DaemonPresence, DaemonRequest, ToolGate, ToolObservationOrigin,
};
use serde_json::{json, Value};
use std::io::Read;

pub enum Command {
    Version,
    Help,
    ListTools,
    Describe(String),
    Manifest {
        pretty: bool,
    },
    Serve {
        socket: Option<String>,
        media_socket: Option<String>,
        pid_file: Option<String>,
        permission_mode: Option<String>,
        dangerously_bypass_approvals: bool,
        capability_manifest: Option<String>,
        approve_capability_manifest: bool,
        no_permissions_gate: bool,
        no_automation_prompts: bool,
        grants: Vec<String>,
    },
    Status {
        socket: Option<String>,
        pid_file: Option<String>,
        json: bool,
    },
    Stop {
        socket: Option<String>,
        expected_pid: Option<u32>,
    },
    Revoke {
        socket: Option<String>,
        session: Option<String>,
        all: bool,
    },
    Sessions {
        socket: Option<String>,
        json: bool,
    },
    Permissions {
        subcommand: String,
        socket: Option<String>,
        json: bool,
    },
    Call {
        tool: String,
        json_args: Option<String>,
        socket: Option<String>,
    },
}

pub fn is_long_lived_transport_command(args: &[String]) -> bool {
    args.iter().any(|arg| arg == "serve")
}

pub fn print_help() {
    println!(
        "ramulus-computer {} — cross-platform MIT background computer control daemon\n\n\
         Usage: ramulus-computer <SUBCOMMAND> [OPTIONS]\n\n\
         Subcommands:\n\
           serve             Run the local background daemon (supports --embedded, --socket, --no-overlay, --no-permissions-gate)\n\
           status            Report whether the daemon is running (--socket, --json)\n\
           stop              Stop a running daemon (--socket, --pid)\n\
           permissions       Check or request OS permissions (`permissions status [--socket <path>] [--json]`, `permissions grant`)\n\
           call <tool>       Invoke a tool on the running daemon (reads JSON args from stdin)\n\
           list-tools        Print the available tool catalog\n\
           describe <tool>   Print the schema for a single tool\n\
           sessions          List active driver sessions (--socket, --json)\n\
           revoke            Revoke grants for a session (`--session <id>` or `--all`)\n\
           manifest          Print machine-readable CLI capabilities (--pretty)\n\
           --version         Print version\n",
        env!("CARGO_PKG_VERSION")
    );
}

pub fn parse_command() -> Command {
    let raw: Vec<String> = std::env::args().skip(1).collect();
    if raw.is_empty() {
        return Command::Help;
    }

    // Parse global flags that may appear before or after the subcommand.
    let mut i = 0;
    let mut subcommand: Option<String> = None;
    let mut rest: Vec<String> = Vec::new();
    while i < raw.len() {
        let arg = &raw[i];
        match arg.as_str() {
            "--version" | "-V" if subcommand.is_none() => return Command::Version,
            "--help" | "-h" if subcommand.is_none() => return Command::Help,
            "--embedded" => {
                std::env::set_var(ramulus_computer_core::EMBEDDED_ENV, "1");
                i += 1;
            }
            "--host-bundle-id" if i + 1 < raw.len() => {
                std::env::set_var(ramulus_computer_core::HOST_BUNDLE_ID_ENV, &raw[i + 1]);
                i += 2;
            }
            _ if subcommand.is_none() && !arg.starts_with('-') => {
                subcommand = Some(arg.clone());
                i += 1;
            }
            _ => {
                rest.push(arg.clone());
                i += 1;
            }
        }
    }

    let Some(cmd) = subcommand else {
        return Command::Help;
    };

    match cmd.as_str() {
        "version" => Command::Version,
        "help" => Command::Help,
        "list-tools" => Command::ListTools,
        "describe" => {
            let Some(name) = rest.into_iter().find(|a| !a.starts_with('-')) else {
                eprintln!("ramulus-computer: describe requires a tool name");
                std::process::exit(64);
            };
            Command::Describe(name)
        }
        "manifest" => {
            let pretty = rest.iter().any(|a| a == "--pretty" || a == "-p");
            Command::Manifest { pretty }
        }
        "serve" => {
            let mut socket = None;
            let mut media_socket = None;
            let mut pid_file = None;
            let mut permission_mode = None;
            let mut dangerously_bypass_approvals = false;
            let mut capability_manifest = None;
            let mut approve_capability_manifest = false;
            let mut no_permissions_gate = false;
            let mut no_automation_prompts = false;
            let mut grants = Vec::new();
            let mut idx = 0;
            while idx < rest.len() {
                match rest[idx].as_str() {
                    "--socket" if idx + 1 < rest.len() => {
                        socket = Some(rest[idx + 1].clone());
                        idx += 2;
                    }
                    "--media-socket" if idx + 1 < rest.len() => {
                        media_socket = Some(rest[idx + 1].clone());
                        idx += 2;
                    }
                    "--pid-file" if idx + 1 < rest.len() => {
                        pid_file = Some(rest[idx + 1].clone());
                        idx += 2;
                    }
                    "--permission-mode" if idx + 1 < rest.len() => {
                        permission_mode = Some(rest[idx + 1].clone());
                        idx += 2;
                    }
                    "--dangerously-bypass-approvals" => {
                        dangerously_bypass_approvals = true;
                        idx += 1;
                    }
                    "--capability-manifest" if idx + 1 < rest.len() => {
                        capability_manifest = Some(rest[idx + 1].clone());
                        idx += 2;
                    }
                    "--approve-capability-manifest" => {
                        approve_capability_manifest = true;
                        idx += 1;
                    }
                    "--no-permissions-gate" => {
                        no_permissions_gate = true;
                        idx += 1;
                    }
                    "--no-automation-prompts" => {
                        no_automation_prompts = true;
                        idx += 1;
                    }
                    "--grant" if idx + 1 < rest.len() => {
                        grants.push(rest[idx + 1].clone());
                        idx += 2;
                    }
                    "--no-overlay"
                    | "--cursor-theme"
                    | "--cursor-reduced-motion"
                    | "--glide-ms"
                    | "--dwell-ms"
                    | "--idle-hide-ms" => {
                        // Consumed by `CursorConfig::from_args()` directly from `std::env::args()`.
                        idx += if rest[idx] == "--no-overlay" { 1 } else { 2 };
                    }
                    other => {
                        eprintln!("ramulus-computer serve: unknown flag: {other}");
                        std::process::exit(64);
                    }
                }
            }
            Command::Serve {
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
            }
        }
        "status" => {
            let mut socket = None;
            let mut pid_file = None;
            let mut json_out = false;
            let mut idx = 0;
            while idx < rest.len() {
                match rest[idx].as_str() {
                    "--socket" if idx + 1 < rest.len() => {
                        socket = Some(rest[idx + 1].clone());
                        idx += 2;
                    }
                    "--pid-file" if idx + 1 < rest.len() => {
                        pid_file = Some(rest[idx + 1].clone());
                        idx += 2;
                    }
                    "--json" => {
                        json_out = true;
                        idx += 1;
                    }
                    other => {
                        eprintln!("ramulus-computer status: unknown flag: {other}");
                        std::process::exit(64);
                    }
                }
            }
            Command::Status {
                socket,
                pid_file,
                json: json_out,
            }
        }
        "stop" => {
            let mut socket = None;
            let mut expected_pid = None;
            let mut idx = 0;
            while idx < rest.len() {
                match rest[idx].as_str() {
                    "--socket" if idx + 1 < rest.len() => {
                        socket = Some(rest[idx + 1].clone());
                        idx += 2;
                    }
                    "--pid" if idx + 1 < rest.len() => {
                        expected_pid = rest[idx + 1].parse().ok();
                        idx += 2;
                    }
                    other => {
                        eprintln!("ramulus-computer stop: unknown flag: {other}");
                        std::process::exit(64);
                    }
                }
            }
            Command::Stop { socket, expected_pid }
        }
        "revoke" => {
            let mut socket = None;
            let mut session = None;
            let mut all = false;
            let mut idx = 0;
            while idx < rest.len() {
                match rest[idx].as_str() {
                    "--socket" if idx + 1 < rest.len() => {
                        socket = Some(rest[idx + 1].clone());
                        idx += 2;
                    }
                    "--session" if idx + 1 < rest.len() => {
                        session = Some(rest[idx + 1].clone());
                        idx += 2;
                    }
                    "--all" => {
                        all = true;
                        idx += 1;
                    }
                    other => {
                        eprintln!("ramulus-computer revoke: unknown flag: {other}");
                        std::process::exit(64);
                    }
                }
            }
            Command::Revoke { socket, session, all }
        }
        "sessions" => {
            let mut socket = None;
            let mut json_out = false;
            let mut idx = 0;
            while idx < rest.len() {
                match rest[idx].as_str() {
                    "list" => idx += 1,
                    "--socket" if idx + 1 < rest.len() => {
                        socket = Some(rest[idx + 1].clone());
                        idx += 2;
                    }
                    "--json" => {
                        json_out = true;
                        idx += 1;
                    }
                    other => {
                        eprintln!("ramulus-computer sessions: unknown argument: {other}");
                        std::process::exit(64);
                    }
                }
            }
            Command::Sessions { socket, json: json_out }
        }
        "permissions" => {
            let mut sub = String::from("status");
            let mut socket = None;
            let mut json_out = false;
            let mut idx = 0;
            while idx < rest.len() {
                match rest[idx].as_str() {
                    "--socket" if idx + 1 < rest.len() => {
                        socket = Some(rest[idx + 1].clone());
                        idx += 2;
                    }
                    "--json" => {
                        json_out = true;
                        idx += 1;
                    }
                    other if !other.starts_with('-') => {
                        sub = other.to_owned();
                        idx += 1;
                    }
                    other => {
                        eprintln!("ramulus-computer permissions: unknown flag: {other}");
                        std::process::exit(64);
                    }
                }
            }
            Command::Permissions {
                subcommand: sub,
                socket,
                json: json_out,
            }
        }
        "call" => {
            let mut socket = None;
            let mut tool = None;
            let mut json_args = None;
            let mut idx = 0;
            while idx < rest.len() {
                match rest[idx].as_str() {
                    "--socket" if idx + 1 < rest.len() => {
                        socket = Some(rest[idx + 1].clone());
                        idx += 2;
                    }
                    "--json" if idx + 1 < rest.len() => {
                        json_args = Some(rest[idx + 1].clone());
                        idx += 2;
                    }
                    other if !other.starts_with('-') => {
                        if tool.is_none() {
                            tool = Some(other.to_owned());
                        } else if json_args.is_none() {
                            json_args = Some(other.to_owned());
                        } else {
                            eprintln!("ramulus-computer call: unexpected argument: {other}");
                            std::process::exit(64);
                        }
                        idx += 1;
                    }
                    other => {
                        eprintln!("ramulus-computer call: unknown flag: {other}");
                        std::process::exit(64);
                    }
                }
            }
            let Some(tool) = tool else {
                eprintln!("ramulus-computer call: tool name is required");
                std::process::exit(64);
            };
            Command::Call {
                tool,
                json_args,
                socket,
            }
        }
        other => {
            eprintln!("ramulus-computer: unknown subcommand '{other}' (run with --help)");
            std::process::exit(64);
        }
    }
}

pub fn run_list_tools(tools_list: &Value) {
    let Some(tools) = tools_list.get("tools").and_then(Value::as_array) else {
        println!("[]");
        return;
    };
    for tool in tools {
        let name = tool.get("name").and_then(Value::as_str).unwrap_or("");
        let desc = tool
            .get("description")
            .and_then(Value::as_str)
            .unwrap_or("")
            .lines()
            .next()
            .unwrap_or("");
        println!("{name:28} {desc}");
    }
}

pub fn run_describe(tools_list: &Value, name: &str) {
    let found = tools_list
        .get("tools")
        .and_then(Value::as_array)
        .and_then(|arr| arr.iter().find(|t| t.get("name").and_then(Value::as_str) == Some(name)));
    match found {
        Some(tool) => println!(
            "{}",
            serde_json::to_string_pretty(tool).unwrap_or_else(|_| tool.to_string())
        ),
        None => {
            eprintln!("ramulus-computer: unknown tool '{name}'");
            std::process::exit(64);
        }
    }
}

pub fn run_manifest(pretty: bool) {
    let value = json!({
        "name": "ramulus-computer",
        "version": env!("CARGO_PKG_VERSION"),
        "platform": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "license": "MIT",
        "subcommands": [
            "serve",
            "status",
            "stop",
            "permissions",
            "call",
            "list-tools",
            "describe",
            "sessions",
            "revoke",
            "manifest"
        ],
        "supports_embedded": true,
        "socket_protocol": "jsonl-v1"
    });
    if pretty {
        println!("{}", serde_json::to_string_pretty(&value).unwrap());
    } else {
        println!("{value}");
    }
}

pub fn run_status_json(socket_path: &str) {
    let presence = probe_presence(socket_path);
    match presence {
        DaemonPresence::Serving { gate, pid } => {
            let tool_calls = match gate {
                ToolGate::Open => "open",
                ToolGate::PermissionsPending => "permissions_pending",
            };
            println!(
                "{}",
                json!({
                    "running": true,
                    "socket": socket_path,
                    "pid": pid,
                    "tool_calls": tool_calls,
                    "platform": std::env::consts::OS,
                    "version": env!("CARGO_PKG_VERSION"),
                })
            );
        }
        DaemonPresence::Starting { .. } => {
            println!(
                "{}",
                json!({
                    "running": false,
                    "starting": true,
                    "socket": socket_path,
                    "platform": std::env::consts::OS,
                    "version": env!("CARGO_PKG_VERSION"),
                })
            );
            std::process::exit(1);
        }
        DaemonPresence::Absent | DaemonPresence::Stale { .. } => {
            println!(
                "{}",
                json!({
                    "running": false,
                    "socket": socket_path,
                    "platform": std::env::consts::OS,
                    "version": env!("CARGO_PKG_VERSION"),
                })
            );
            std::process::exit(1);
        }
    }
}

fn extract_tool_payload(result: Value) -> (Value, bool) {
    let is_error = result.get("isError").and_then(Value::as_bool).unwrap_or(false);
    if let Some(structured) = result.get("structuredContent") {
        return (structured.clone(), is_error);
    }
    if let Some(text) = result
        .get("content")
        .and_then(Value::as_array)
        .and_then(|arr| arr.first())
        .and_then(|item| item.get("text"))
        .and_then(Value::as_str)
    {
        if let Ok(parsed) = serde_json::from_str::<Value>(text) {
            return (parsed, is_error);
        }
        return (json!({ "message": text }), is_error);
    }
    (result, is_error)
}

pub fn run_call(tool: &str, json_args: Option<String>, socket: Option<String>) {
    let socket_path = socket.unwrap_or_else(crate::serve::default_socket_path);
    let raw_args = match json_args {
        Some(inline) => inline,
        None => {
            let mut buf = String::new();
            if let Err(err) = std::io::stdin().read_to_string(&mut buf) {
                eprintln!("ramulus-computer call: failed reading stdin: {err}");
                std::process::exit(65);
            }
            buf
        }
    };
    let args: Value = if raw_args.trim().is_empty() {
        json!({})
    } else {
        match serde_json::from_str(&raw_args) {
            Ok(v) => v,
            Err(err) => {
                eprintln!("ramulus-computer call: invalid JSON arguments: {err}");
                std::process::exit(65);
            }
        }
    };

    let request = DaemonRequest {
        method: "call".to_owned(),
        name: Some(tool.to_owned()),
        args: Some(args),
        session_id: None,
        observation_origin: Some(ToolObservationOrigin::Direct),
        client_kind: Some(DaemonClientKind::Cli),
    };
    match send_request(&socket_path, &request) {
        Ok(resp) if resp.ok => {
            let (payload, is_error) = extract_tool_payload(resp.result.unwrap_or(Value::Null));
            println!("{payload}");
            if is_error {
                std::process::exit(1);
            }
        }
        Ok(resp) => {
            let code = resp.exit_code.unwrap_or(1);
            let msg = resp.error.unwrap_or_else(|| "daemon tool call failed".to_owned());
            println!("{}", json!({ "error": { "code": "daemon_error", "message": msg } }));
            std::process::exit(code);
        }
        Err(err) => {
            eprintln!("ramulus-computer call: daemon unavailable at {socket_path}: {err}");
            std::process::exit(1);
        }
    }
}

pub fn run_permissions_cmd(subcommand: &str, socket: Option<String>, json_out: bool) {
    let socket_path = socket.unwrap_or_else(crate::serve::default_socket_path);
    match subcommand {
        "status" => {
            let running = matches!(probe_presence(&socket_path), DaemonPresence::Serving { .. });
            if running {
                let req = DaemonRequest {
                    method: "call".to_owned(),
                    name: Some("check_permissions".to_owned()),
                    args: Some(json!({ "prompt": false })),
                    session_id: None,
                    observation_origin: Some(ToolObservationOrigin::Direct),
                    client_kind: Some(DaemonClientKind::Cli),
                };
                if let Ok(resp) = send_request(&socket_path, &req) {
                    if resp.ok {
                        let (mut payload, _) = extract_tool_payload(resp.result.unwrap_or_else(|| json!({})));
                        if let Some(obj) = payload.as_object_mut() {
                            obj.entry("daemon_running").or_insert(Value::Bool(true));
                        }
                        if json_out {
                            println!("{payload}");
                        } else {
                            println!("{}", serde_json::to_string_pretty(&payload).unwrap_or_default());
                        }
                        return;
                    }
                }
            }

            // Fallback when daemon is not running: report platform permission status honestly.
            #[cfg(target_os = "macos")]
            let payload = {
                let ax = ramulus_computer_macos::permissions::status::accessibility_granted();
                let sr = ramulus_computer_macos::permissions::status::screen_recording_granted();
                json!({
                    "daemon_running": false,
                    "platform": "macos",
                    "source": { "attribution": "caller" },
                    "accessibility": ax,
                    "screen_recording": sr,
                })
            };
            #[cfg(not(target_os = "macos"))]
            let payload = json!({
                "daemon_running": false,
                "platform": std::env::consts::OS,
                "source": { "attribution": "caller" },
                "accessibility": true,
                "screen_recording": true,
            });
            if json_out {
                println!("{payload}");
            } else {
                println!("{}", serde_json::to_string_pretty(&payload).unwrap_or_default());
            }
        }
        "grant" => {
            #[cfg(target_os = "macos")]
            {
                let opts = ramulus_computer_macos::permissions::GateOpts::from_env_and_flag(false);
                if let Err(err) = ramulus_computer_macos::permissions::run_if_needed_with_observer(opts, |_, _| {}) {
                    eprintln!("ramulus-computer permissions grant: {err}");
                    std::process::exit(1);
                }
            }
            #[cfg(not(target_os = "macos"))]
            {
                println!("OS permission grant guide is only needed on macOS.");
            }
        }
        other => {
            eprintln!("ramulus-computer permissions: unknown subcommand '{other}' (expected status or grant)");
            std::process::exit(64);
        }
    }
}
