import { describe, expect, it } from "vitest";
import {
  normalizeMemoryFilePath,
  normalizeMemoryPath,
  parseTriggerYaml,
  scanMemorySecrets,
  validateCompanionDirectoryCandidate,
  validateTriggerYamlSecrets,
} from "./index.ts";

describe("@ramulus/companion security regression — directory collisions & aliases", () => {
  const baseConstraints = {
    otherCompanionPaths: ["/Users/tester/.ramulus/companions/ramulus"],
    workspacePaths: ["/Users/tester/dev/app"],
    dataDir: "/Users/tester/.ramulus/host",
    homeDir: "/Users/tester",
    caseInsensitive: process.platform === "darwin" || process.platform === "win32",
  };

  it("blocks exact, parent, child, trailing-slash, and case-variant collisions", () => {
    expect(validateCompanionDirectoryCandidate("/Users/tester/.ramulus/companions/ramulus/", baseConstraints).ok).toBe(
      false,
    );
    expect(
      validateCompanionDirectoryCandidate("/Users/tester/.ramulus/companions/ramulus/nested", baseConstraints).ok,
    ).toBe(false);
    expect(validateCompanionDirectoryCandidate("/Users/tester/.ramulus/companions", baseConstraints).ok).toBe(false);
    expect(validateCompanionDirectoryCandidate("/Users/tester/dev/app", baseConstraints).ok).toBe(false);
    expect(validateCompanionDirectoryCandidate("/Users/tester/dev/app/subdir", baseConstraints).ok).toBe(false);
    expect(validateCompanionDirectoryCandidate("/Users/tester/dev", baseConstraints).ok).toBe(false);
    expect(validateCompanionDirectoryCandidate("/Users/tester/.ramulus/host", baseConstraints).ok).toBe(false);
    expect(
      validateCompanionDirectoryCandidate("/Users/tester/.ramulus/host/state/companions", baseConstraints).ok,
    ).toBe(false);
    expect(validateCompanionDirectoryCandidate("/Users/tester/.ramulus", baseConstraints).ok).toBe(false);
    expect(validateCompanionDirectoryCandidate("/Users/tester", baseConstraints).ok).toBe(false);
    expect(validateCompanionDirectoryCandidate("/", baseConstraints).ok).toBe(false);
    expect(validateCompanionDirectoryCandidate("/System", baseConstraints).ok).toBe(false);

    if (baseConstraints.caseInsensitive) {
      expect(validateCompanionDirectoryCandidate("/users/tester/DEV/APP", baseConstraints).ok).toBe(false);
    }
  });

  it("blocks macOS canonical symlink targets for /tmp, /var, and /etc (/private/tmp, /private/var, /private/etc) while allowing subdirectories", () => {
    expect(validateCompanionDirectoryCandidate("/private/tmp", baseConstraints).ok).toBe(false);
    expect(validateCompanionDirectoryCandidate("/private/var", baseConstraints).ok).toBe(false);
    expect(validateCompanionDirectoryCandidate("/private/etc", baseConstraints).ok).toBe(false);
    // Subdirectories under /private/tmp (e.g., isolated test/temp folders) remain valid
    expect(validateCompanionDirectoryCandidate("/private/tmp/isolated-companion-dir", baseConstraints).ok).toBe(true);
  });
});

describe("@ramulus/companion security regression — memory & trigger YAML secret scanner", () => {
  it("blocks known credential formats (OpenAI, Anthropic, GitHub, AWS, Slack, Google, Stripe, Bearer, JWT, PEM)", () => {
    const samples = [
      "key sk-proj-abcdefghijklmnopqrstuvwxyz123456",
      "legacy sk-1234567890abcdefghijklmnop",
      "claude sk-ant-api03-1234567890abcdef",
      "gh ghp_1234567890abcdef1234567890abcdef1234",
      "ghpat github_pat_11AAAAAA0123456789abcdef_0123456789",
      "aws AKIAIOSFODNN7EXAMPLE",
      "slack xoxb-1234567890-1234567890123-abcdefghijklmnop",
      "gcp AIzaSyA1234567890abcdefghijklmnopqrstuv",
      "stripe rk_live_1234567890abcdefghijklmn",
      "header Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sig1234567890",
      "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
      "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQE\n-----END PRIVATE KEY-----",
      "-----BEGIN OPENSSH PRIVATE KEY-----",
      "https://admin:s3cr3tPass!@internal.example.com/repo",
    ];
    for (const sample of samples) {
      expect(scanMemorySecrets(sample).ok, `expected secret rejection for: ${sample}`).toBe(false);
    }
  });

  it("blocks high-entropy secrets near key/secret/token/password/cookie labels including plain key & compound tokens", () => {
    // Existing working labels
    expect(scanMemorySecrets("api_key: X9kP2mQ8zL4wR7vN3bT6yH1cF5jD0sA").ok).toBe(false);
    expect(scanMemorySecrets("secret = X9kP2mQ8zL4wR7vN3bT6yH1cF5jD0sA").ok).toBe(false);
    expect(scanMemorySecrets("password: X9kP2mQ8zL4wR7vN3bT6yH1cF5jD0sA").ok).toBe(false);
    expect(scanMemorySecrets("cookie=X9kP2mQ8zL4wR7vN3bT6yH1cF5jD0sA").ok).toBe(false);

    // Bypasses: plain "key" / "signing_key", underscore-joined prefixes, dot-separated high-entropy tokens, alg:none JWT
    expect(scanMemorySecrets("key: X9kP2mQ8zL4wR7vN3bT6yH1cF5jD0sA").ok).toBe(false);
    expect(scanMemorySecrets("signing_key=X9kP2mQ8zL4wR7vN3bT6yH1cF5jD0sA").ok).toBe(false);
    expect(scanMemorySecrets("token: v1.9kP2mQ8zL4wR.7vN3bT6yH1cF5jD0s").ok).toBe(false);
    expect(scanMemorySecrets("prefix_sk-proj-abcdefghijklmnopqrstuvwxyz123456").ok).toBe(false);
    expect(scanMemorySecrets("alg none jwt eyJhbGciOiJub25lIn0.eyJzdWIiOiIxMjM0NTY3ODkwIn0.").ok).toBe(false);
  });

  it("blocks plaintext secrets in triggers/*.yaml across compound key names and nested/JSON structures", () => {
    const baseHeader = [
      "slug: test-hook",
      "title: Test Hook",
      "enabled: true",
      "source:",
      "  type: webhook",
      "  authKind: hmac_sha256",
      '  secretCredentialId: "cred_vault_ok"',
    ].join("\n");

    expect(validateTriggerYamlSecrets(baseHeader).ok).toBe(true);
    expect(validateTriggerYamlSecrets(`${baseHeader}\nsecret: "inline-plain-secret"`).ok).toBe(false);
    expect(validateTriggerYamlSecrets(`${baseHeader}\nwebhook_secret: "inline-plain-secret"`).ok).toBe(false);
    expect(validateTriggerYamlSecrets(`${baseHeader}\nsigning_secret: "inline-plain-secret"`).ok).toBe(false);
    expect(validateTriggerYamlSecrets(`${baseHeader}\nclient_secret: "inline-plain-secret"`).ok).toBe(false);
    expect(validateTriggerYamlSecrets(`${baseHeader}\naccess_token: "inline-plain-token"`).ok).toBe(false);
    expect(parseTriggerYaml(`${baseHeader}\nfilter:\n  secret:\n    value: "inline-plain-secret"\n`).ok).toBe(false);
    expect(parseTriggerYaml(`${baseHeader}\nfilter: {"secret": "inline-plain-secret"}\n`).ok).toBe(false);
  });

  it("rejects traversal and unsafe characters in memory path normalization", () => {
    expect(normalizeMemoryPath("../SOUL")).toBeNull();
    expect(normalizeMemoryPath("memory/../AGENTS.md")).toBeNull();
    expect(normalizeMemoryPath("memory\\evil.md")).toBeNull();
    expect(normalizeMemoryPath("a/b.md")).toBeNull();
    expect(normalizeMemoryFilePath("memory/.archive/../secret.md")).toBeNull();
    expect(normalizeMemoryFilePath("memory/.archive/2026-12/extra.md")).toBeNull();
  });
});
