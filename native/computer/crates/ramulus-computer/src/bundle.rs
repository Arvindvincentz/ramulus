// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors
// Derived from Cua Driver (Copyright (c) 2026 Cua AI, Inc., MIT License).

//! Installed-product identity for Ramulus Computer.

use std::path::Path;

use ramulus_computer_core::paths::{AppPaths, LOCAL_NAMESPACE, RELEASE_NAMESPACE};

pub const RELEASE_CLI_NAME: &str = "ramulus-computer";
pub const LOCAL_CLI_NAME: &str = "ramulus-computer-local";

#[cfg(target_os = "macos")]
pub const RELEASE_APP_NAME: &str = "Ramulus";
#[cfg(target_os = "macos")]
pub const LOCAL_APP_NAME: &str = "RamulusLocal";
#[cfg(target_os = "macos")]
pub const RELEASE_BUNDLE_ID: &str = "dev.ramulus.desktop";
#[cfg(target_os = "macos")]
pub const LOCAL_BUNDLE_ID: &str = "dev.ramulus.desktop.local";

pub(crate) fn path_is_local(path: &Path) -> bool {
    let file_name = path.file_name().and_then(|name| name.to_str()).unwrap_or_default();
    file_name == LOCAL_CLI_NAME
        || file_name == format!("{LOCAL_CLI_NAME}.exe")
        || path
            .components()
            .any(|component| component.as_os_str().to_str() == Some("RamulusLocal.app"))
}

pub fn is_local_installation() -> bool {
    std::env::current_exe()
        .ok()
        .and_then(|path| std::fs::canonicalize(path).ok())
        .is_some_and(|path| path_is_local(&path))
}

#[allow(dead_code)]
pub fn cli_name() -> &'static str {
    if is_local_installation() {
        LOCAL_CLI_NAME
    } else {
        RELEASE_CLI_NAME
    }
}

pub fn state_namespace() -> &'static str {
    if is_local_installation() {
        LOCAL_NAMESPACE
    } else {
        RELEASE_NAMESPACE
    }
}

pub fn app_paths() -> AppPaths {
    AppPaths::from_env(state_namespace(), &crate::env_vars::var_os)
}

#[cfg(target_os = "macos")]
#[allow(dead_code)]
pub fn app_name() -> &'static str {
    if is_local_installation() {
        LOCAL_APP_NAME
    } else {
        RELEASE_APP_NAME
    }
}

#[cfg(target_os = "macos")]
#[allow(dead_code)]
pub fn app_bundle_path() -> String {
    format!("/Applications/{}.app", app_name())
}

#[cfg(target_os = "macos")]
#[allow(dead_code)]
pub fn bundle_id() -> &'static str {
    if is_local_installation() {
        LOCAL_BUNDLE_ID
    } else {
        RELEASE_BUNDLE_ID
    }
}

/// Whether this executable runs inside a signed macOS app bundle whose own
/// TCC identity already applies (do not disclaim responsibility).
#[cfg(target_os = "macos")]
pub fn is_executable_inside_cuadriver_app() -> bool {
    std::env::current_exe()
        .ok()
        .and_then(|path| std::fs::canonicalize(path).ok())
        .is_some_and(|path| {
            path.to_str()
                .is_some_and(|path| path.contains(".app/Contents/MacOS/") || path.contains(".app/Contents/Resources/"))
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_identity_requires_the_explicit_local_product_name() {
        assert!(path_is_local(Path::new(
            "/Applications/RamulusLocal.app/Contents/MacOS/ramulus-computer-local"
        )));
        assert!(path_is_local(Path::new(
            "/dev/.ramulus-computer-local/ramulus-computer-local.exe"
        )));
        assert!(!path_is_local(Path::new(
            "/Applications/Ramulus.app/Contents/MacOS/ramulus-computer"
        )));
        assert!(!path_is_local(Path::new("/tmp/ramulus-computer-local-test")));
    }
}
