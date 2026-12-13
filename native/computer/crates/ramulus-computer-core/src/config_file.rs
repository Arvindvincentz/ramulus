// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors
// Derived from Cua Driver (Copyright (c) 2026 Cua AI, Inc., MIT License).

//! In-memory configuration store populated by `daemon.configure` and
//! `set_config` (replacing the legacy `~/.cua-driver/config.json` file).

use serde_json::{Map, Value};
use std::sync::{OnceLock, RwLock};

static IN_MEMORY_CONFIG: OnceLock<RwLock<Map<String, Value>>> = OnceLock::new();

fn store() -> &'static RwLock<Map<String, Value>> {
    IN_MEMORY_CONFIG.get_or_init(|| RwLock::new(Map::new()))
}

/// Legacy disk config path — disabled at runtime; Host `daemon.configure` is
/// authoritative in memory.
pub fn default_config_path() -> Option<std::path::PathBuf> {
    None
}

/// Read a single key from the in-memory daemon config store.
pub fn read_config_value(key: &str) -> Option<Value> {
    store().read().unwrap_or_else(|p| p.into_inner()).get(key).cloned()
}

/// Store a single `key`/`value` in the in-memory daemon config store.
pub fn write_config_key(key: &str, value: Value) -> Result<(), String> {
    store()
        .write()
        .unwrap_or_else(|p| p.into_inner())
        .insert(key.to_owned(), value);
    Ok(())
}

/// Remove a key from the in-memory daemon config store.
pub fn remove_config_key(key: &str) {
    store().write().unwrap_or_else(|p| p.into_inner()).remove(key);
}

/// Snapshot all current in-memory configuration keys.
pub fn snapshot_config() -> Map<String, Value> {
    store().read().unwrap_or_else(|p| p.into_inner()).clone()
}
