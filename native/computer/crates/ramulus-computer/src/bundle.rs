// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors
// Derived from Cua Driver (Copyright (c) 2026 Cua AI, Inc., MIT License).

//! Installed-product identity for Ramulus Computer.

use std::path::Path;

use ramulus_computer_core::paths::{AppPaths, LOCAL_NAMESPACE, RELEASE_NAMESPACE};

const NIGHTLY_NAMESPACE: &str = "ramulus-computer-nightly";

pub(crate) fn path_is_local(path: &Path) -> bool {
    let file_name = path.file_name().and_then(|name| name.to_str()).unwrap_or_default();
    file_name == LOCAL_NAMESPACE
        || file_name == format!("{LOCAL_NAMESPACE}.exe")
        || path
            .components()
            .any(|component| component.as_os_str().to_str() == Some("RamulusLocal.app"))
}

// Desktop and Host pass explicit endpoints. Standalone commands must also
// resolve the same default endpoint for serve, status, permissions and stop.
// Prefer the build stamp over the caller's environment. Source installations
// may invoke an unstamped binary through the channel-specific global symlink.
fn state_namespace(executable: &Path, invocation: &Path, distribution: Option<&str>) -> &'static str {
    if path_is_local(executable) {
        return LOCAL_NAMESPACE;
    }
    let command = invocation.file_stem().and_then(|name| name.to_str());
    if distribution == Some("nightly") || (distribution.is_none() && command == Some(NIGHTLY_NAMESPACE)) {
        return NIGHTLY_NAMESPACE;
    }
    RELEASE_NAMESPACE
}

pub fn app_paths() -> AppPaths {
    let executable = std::env::current_exe()
        .and_then(std::fs::canonicalize)
        .unwrap_or_default();
    let invocation = std::env::args_os().next().unwrap_or_default();
    let namespace = state_namespace(&executable, Path::new(&invocation), option_env!("RAMULUS_DISTRIBUTION"));
    AppPaths::from_env(namespace, &crate::env_vars::var_os)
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
    fn standalone_endpoints_follow_the_build_stamp_or_unstamped_nightly_shim() {
        let binary = Path::new("ramulus-computer");
        let shim = Path::new("ramulus-computer-nightly");
        let nightly = state_namespace(binary, binary, Some("nightly"));
        assert_eq!(nightly, NIGHTLY_NAMESPACE);
        assert_eq!(state_namespace(binary, shim, None), nightly);
        assert_eq!(
            state_namespace(binary, Path::new("ramulus-computer-nightly.exe"), None),
            nightly
        );
        assert_eq!(state_namespace(binary, binary, None), RELEASE_NAMESPACE);
        for channel in ["stable", "beta"] {
            assert_eq!(state_namespace(binary, shim, Some(channel)), RELEASE_NAMESPACE);
        }
        assert_eq!(
            state_namespace(Path::new("ramulus-computer-local"), shim, Some("nightly")),
            LOCAL_NAMESPACE
        );
        let official = AppPaths::from_env(RELEASE_NAMESPACE, &|_| None);
        let preview = AppPaths::from_env(nightly, &|_| None);
        assert_ne!(official.socket, preview.socket);
        assert_ne!(official.pid_file, preview.pid_file);
    }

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
