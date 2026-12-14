# Security Policy

Security is foundational to Ramulus because the Host manages local workspaces, terminals, external AI Agents, `SecretVault` credentials, remote device pairing, E2EE Relay tunnels, webhooks, Browser sessions, and native Computer Control.

## Reporting a Vulnerability

**Please do NOT report security vulnerabilities through public GitHub issues, discussions, or pull requests.**

Instead, please report them privately through one of the following channels:

1. **GitHub Private Vulnerability Reporting (preferred):**
   [Report a vulnerability privately on GitHub](https://github.com/ramulus-ai/ramulus/security/advisories/new)
2. **Email:** `security@ramulus.dev`

Please include:
- A clear description of the vulnerability and affected component(s)
- Step-by-step reproduction instructions or a minimal proof of concept
- Affected version / commit SHA and OS platform
- Potential impact (e.g. privilege escalation, unauthorized command execution, credential/token exposure, cross-workspace escape, SSRF, E2EE break)

## Response Expectations

- We aim to acknowledge private reports within **72 hours**.
- We will coordinate disclosure timing with you and credit reporters in the advisory unless you prefer to remain anonymous.

## Security Boundaries in Scope

We treat breaches of the following documented boundaries as security vulnerabilities:

- **Host authorization boundaries:** Local operator (`Ramulus-Host`), paired browser sessions & step-up elevation, scoped `DeviceGrant` tokens, `Ramulus-Agent` / `CompanionTokenPrincipal` redlines, and `read-only` enforcement.
- **Workspace & filesystem containment:** Path traversal outside authorized workspace roots or unintended writes to user homes/repositories when opt-in Native Sync is disabled.
- **Credential & secret isolation:** `SecretVault` encryption, OS Keychain storage, and secret redaction across logs, outputs, history search, and redacted push payloads.
- **Transport & Relay E2EE:** Noise end-to-end encryption in `@ramulus/relay-transport`, Host Ed25519 identity pinning, and webhook ingress isolation.
- **Native Computer & Browser control:** Lease enforcement, sensitive/password-field blocking, `geometryEpoch` guards, and Electron main/preload IPC boundaries.

## Out of Scope

- Intentional execution capabilities explicitly granted by an authorized local operator (e.g., running an Agent in `full` permission mode or granting a paired device `admin` / `terminal` access).
- Vulnerabilities exclusively inside third-party external Agent CLIs (please report those to their respective upstream maintainers).
