// Generate notices from the installed production dependency closure. Include every
// available optional/peer dependency and all locked crates as a conservative superset.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { isExpressionAllowed } from "./license-policy.mjs";

const root = resolve(import.meta.dirname, "..");
const text = (file) => readFileSync(file, "utf8").trim();
const json = (file) => JSON.parse(text(file));
const supplement = (file) => text(join(import.meta.dirname, "licenses", file));

// Upstream archive tags and license files must move together.
const runtimePins = json(join(import.meta.dirname, "runtime-pins.json"));
export const toolVersions = { uv: runtimePins.uv.version, rg: runtimePins.rg.version };

// Some published archives omit the monorepo license. Keep grants scoped to
// reviewed versions. MIT's permission and warranty text accompanies every build.
const mitCredits = new Map([
  ["werift@0.29.2", "Copyright (c) 2020 shinyoshiaki"],
  ["convert_case@0.4.0", "Copyright (c) David Purdum (rutrum)"],
  ["jsonschema-regex@0.46.10", "Copyright (c) 2020-2026 Dmitry Dygalo"],
  ["jsonschema-regex@0.60.2", "Copyright (c) 2020-2026 Dmitry Dygalo"],
  ["jsonschema-value@0.60.2", "Copyright (c) 2020-2026 Dmitry Dygalo"],
  ["msvc_spectre_libs@0.2.5", "Copyright (c) Microsoft Corporation."],
  ["msvc_spectre_libs_build@0.1.5", "Copyright (c) Microsoft Corporation."],
  ["ohno@0.5.6", "Copyright (c) Microsoft Corporation."],
  ["ohno_macros@0.5.6", "Copyright (c) Microsoft Corporation."],
  ["ohno_macros_impl@0.5.6", "Copyright (c) Microsoft Corporation."],
  ["verus_builtin@0.0.0-2026-09-06-0133", "Copyright (c) 2021 The Verus Contributors"],
  ["verus_builtin_macros@0.0.0-2026-09-06-0133", "Copyright (c) 2021 The Verus Contributors"],
  ["verus_state_machines_macros@0.0.0-2026-09-06-0133", "Copyright (c) 2021 The Verus Contributors"],
  ["vstd@0.0.0-2026-09-06-0133", "Copyright (c) 2021 The Verus Contributors"],
  ["uuid-simd@0.8.0", "Copyright (c) 2021 Nugine"],
  ["vsimd@0.8.0", "Copyright (c) 2021 Nugine"],
  ["valuable@0.1.1", "Copyright (c) 2021 Valuable Contributors"],
  ["rquickjs-core@0.15.0", "Copyright (c) 2020 Mees Delzenne\nCopyright (c) 2025 Rquickjs Contributors"],
  ["rquickjs-sys@0.15.0", "Copyright (c) 2020 Mees Delzenne\nCopyright (c) 2025 Rquickjs Contributors"],
]);

function missingText(pkg, dir) {
  const key = `${pkg.name}@${pkg.version}`;
  const license = pkg.license ?? "";
  if (isExpressionAllowed(license, new Set(["Apache-2.0"]))) return "Apache-2.0 (see LICENSE)";
  if (key === "clipboard-win@5.5.0") return supplement("clipboard-win-5.5.0.txt");
  if (license === "MIT") {
    if (["isarray@1.0.0", "https-proxy-agent@5.0.1", "agent-base@6.0.2"].includes(key)) {
      const readme = text(join(dir, "README.md"));
      const start = readme.indexOf("Copyright (c)");
      if (start >= 0 && readme.slice(start).includes("Permission is hereby granted")) return readme.slice(start);
    }
    if (key.startsWith("@napi-rs/canvas-") && pkg.version === "1.2.1") return "See @napi-rs/canvas@1.2.1.";
    const credit =
      mitCredits.get(key) ??
      (pkg.repository === "https://github.com/madsmtm/objc2" &&
      ["0.2.2", "0.3.5", "0.5.1", "0.5.3", "0.6.2", "0.6.5", "0.3.2", "4.1.0"].includes(pkg.version)
        ? "Copyright (c) Steven Sheldon"
        : null) ??
      (key === "lazy-val@1.0.5" ? `Author: ${pkg.author}` : null);
    if (credit) return `${credit}\nMIT (see shared MIT text in THIRD_PARTY_NOTICES.md)`;
  }
  throw new Error(`No distributable license text for ${key}. Check upstream notices before shipping.`);
}

function collectNotices(pkg, dir) {
  const files = readdirSync(dir)
    .filter(
      (entry) =>
        /^(?:licen[sc]es?|copying|notice|copyright|third[-_]party[-_](?:licenses?|notices?))(?:$|[-_.])/i.test(entry) &&
        statSync(join(dir, entry)).isFile(),
    )
    .sort();
  const parts = [];
  if (!files.some((file) => /^(licen[cs]e|copying)/i.test(file))) parts.push(missingText(pkg, dir));
  if (pkg.name === "werift" && pkg.version === "0.29.2") parts.push(supplement("werift-0.29.2-NOTICE.txt"));
  // Nested copyright files for embedded content in published archives.
  if (pkg.name === "pdfjs-dist") {
    for (const folder of ["cmaps", "iccs", "standard_fonts", "wasm"]) {
      for (const file of readdirSync(join(dir, folder)).sort()) {
        if (/^LICENSE/.test(file)) files.push(`${folder}/${file}`);
      }
    }
  }
  const embedded = {
    "node-pty": ["deps/winpty/LICENSE"],
    "chrono-tz": ["tz/LICENSE"],
    "regex-syntax": ["src/unicode_tables/LICENSE-UNICODE"],
    "rquickjs-sys": ["quickjs/LICENSE"],
    "tracing-core": ["src/spin/LICENSE"],
    "wayland-protocols": ["protocols/COPYING"],
    "zstd-sys": ["zstd/LICENSE"],
  };
  if (Object.hasOwn(embedded, pkg.name)) files.push(...embedded[pkg.name]);
  for (const file of files) {
    const body = text(join(dir, file));
    if (!body) throw new Error(`Empty ${file} for ${pkg.name}`);
    parts.push(file.includes("/") ? `[${file}]\n${body}` : body);
  }
  return parts.join("\n\n");
}

function collectNpm(apps, notices) {
  const visited = new Set();
  function visit(dir) {
    if (visited.has(dir)) return;
    visited.add(dir);
    const pkg = json(join(dir, "package.json"));
    if (!pkg.name.startsWith("@ramulus/")) {
      const id = `${pkg.name}@${pkg.version}`;
      notices.set(
        `npm ${id} · https://registry.npmjs.org/${pkg.name}/-/${pkg.name.split("/").at(-1)}-${pkg.version}.tgz`,
        collectNotices(pkg, dir),
      );
    }
    const deps = { ...pkg.peerDependencies, ...pkg.dependencies, ...pkg.optionalDependencies };
    for (const name of Object.keys(deps)) {
      // Follow pnpm's symlinks, including peers one level above scoped packages.
      let current = dir;
      while (true) {
        const path = join(current, "node_modules", name);
        if (existsSync(join(path, "package.json"))) {
          visit(realpathSync(path));
          break;
        }
        if (current === dirname(current)) {
          if (pkg.dependencies?.[name] && !pkg.optionalDependencies?.[name])
            throw new Error(`Missing dependency ${name} of ${pkg.name}`);
          break;
        }
        current = dirname(current);
      }
    }
  }
  for (const app of apps) visit(realpathSync(join(root, "apps", app)));
}

function desktopFiles(output, notices) {
  const electron = join(root, "apps/desktop/node_modules/electron/dist");
  const manifest = json(join(output, "runtimes/manifest.json"));
  for (const [id, entry] of Object.entries(manifest.runtimes)) {
    const version = toolVersions[id];
    const name = id === "rg" ? "ripgrep" : id;
    if (!version || entry.version?.split(/\s+/)[1] !== version)
      throw new Error(`Unreviewed runtime ${id} ${entry.version}`);
    notices.set(`${name} ${version}`, supplement(`${name}-${version}.txt`));
    if (id === "rg") {
      notices.set(
        "PCRE2 10.43 (ripgrep) · https://github.com/PCRE2Project/pcre2/tree/pcre2-10.43",
        supplement("pcre2-10.43.txt"),
      );
    }
  }
  const version = json(join(electron, "../package.json")).version;
  if (!existsSync(join(electron, "version")) || text(join(electron, "version")).replace(/^v/, "") !== version) {
    throw new Error(`Install Electron ${version} to include its Chromium notices.`);
  }
  notices.set(`Electron ${version}`, text(join(electron, "LICENSE")));
  const files = { "LICENSES.chromium.html": readFileSync(join(electron, "LICENSES.chromium.html")) };
  return { ...files, ...computerFiles(output, notices, false) };
}

function computerFiles(output, notices, bundledSource) {
  const files = {};
  if (["ramulus-computer", "ramulus-computer.exe"].some((name) => existsSync(join(output, "bin", name)))) {
    const cargo = JSON.parse(
      execFileSync(
        "cargo",
        ["metadata", "--locked", "--format-version", "1", "--manifest-path", join(root, "native/computer/Cargo.toml")],
        { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
      ),
    );
    if (json(join(output, "runtimes/manifest.json")).platform === "linux") {
      const plasma = cargo.packages.find((pkg) => pkg.name === "wayland-protocols-plasma");
      if (plasma?.version !== "0.3.12") throw new Error("Review Plasma source archive and protocol notices");
      const dir = join(dirname(plasma.manifest_path), "plasma-wayland-protocols");
      files["LGPL-2.1.txt"] = readFileSync(join(dir, "COPYING.LIB"));
      files["plasma-window-management.xml"] = readFileSync(join(dir, "src/protocols/plasma-window-management.xml"));
      files["linux-driver-rebuild.txt"] = readFileSync(join(import.meta.dirname, "licenses/linux-driver-rebuild.txt"));
      notices.set(
        "Plasma window management protocol · LGPL-2.1-or-later",
        "Copyright (c) 2013–2014 Pier Luigi Fiorini. See LGPL-2.1.txt and plasma-window-management.xml. " +
          (bundledSource
            ? "See the included Ramulus-computer-source.tar.gz for the matching driver source."
            : "Obtain Ramulus-computer-source.tar.gz from the same GitHub release as this installer."),
      );
    }
    for (const pkg of cargo.packages) {
      if (!pkg.source) continue;
      const id = `${pkg.name}@${pkg.version}`;
      notices.set(
        `Cargo ${id} · https://crates.io/crates/${pkg.name}/${pkg.version}`,
        collectNotices(pkg, dirname(pkg.manifest_path)),
      );
    }
  }
  return files;
}

function projectNotices(driverLicense) {
  // Resolve the product checkout even when invoked from another project. A
  // source archive or a new, uncommitted guide has no usable revision link.
  const guide = "docs/en/engineering/publication.md";
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const revision =
    existsSync(join(root, ".git")) && git("ls-tree", "--name-only", "HEAD", "--", guide)
      ? git("rev-parse", "HEAD^{commit}")
      : "main";
  const repo = "https://github.com/ramulus-ai/ramulus";
  const copy = (name) =>
    Buffer.from(
      readFileSync(join(root, name), "utf8")
        .replaceAll("](native/computer/LICENSE.md)", `](${driverLicense})`)
        .replaceAll("](design/assets/brand/)", `](${repo}/tree/${revision}/design/assets/brand)`)
        .replaceAll(`](${guide})`, `](${repo}/blob/${revision}/${guide})`),
    );
  return {
    LICENSE: readFileSync(join(root, "LICENSE")),
    [driverLicense]: readFileSync(join(root, "native/computer/LICENSE.md")),
    "THIRD_PARTY_NOTICES.md": copy("THIRD_PARTY_NOTICES.md"),
    "TRADEMARKS.md": copy("TRADEMARKS.md"),
  };
}

function contents(target, output) {
  if (target === "linux-source") return projectNotices("native/computer/LICENSE.md");
  if (!["desktop", "mobile", "web"].includes(target)) throw new Error(`Unknown distribution ${target}`);
  return bundledNotices(target, output, target === "desktop" ? ["desktop", "web", "host", "cli"] : [target]);
}

function bundledNotices(target, output, packages) {
  const notices = new Map();
  collectNpm(packages, notices);
  const extra =
    target === "desktop"
      ? desktopFiles(output, notices)
      : target === "npm" && packages.includes("host")
        ? computerFiles(output, notices, true)
        : {};
  // Preserve the original notices together and share byte-identical license texts.
  const groups = new Map();
  for (const id of [...notices.keys()].sort()) {
    const body = notices.get(id);
    if (!groups.has(body)) groups.set(body, []);
    groups.get(body).push(id);
  }
  const entries = [...groups].map(([body, ids]) => `${ids.join("\n")}\n\n${body}`);
  return {
    ...projectNotices("computer-LICENSE.md"),
    "dependencies.txt": Buffer.from(
      `Ramulus · ${target} · dependency licenses and notices\nIncludes optional components and build dependencies.\nSource archives and package records are linked beside their versions.\n\n${entries.join("\n\n-----\n\n")}\n`,
    ),
    ...extra,
  };
}

export function distributionNotices(target, output, verifyOnly = false) {
  const dir = target === "linux-source" ? output : join(output, "legal");
  writeNotices(dir, contents(target, output), verifyOnly);
}

/** Bundle only the production closures used by this npm artifact. Paths are relative to apps/. */
export function npmNotices(output, packageDirs, verifyOnly = false) {
  if (packageDirs.some((name) => !/^(?:\.\.\/packages\/)?[a-z][a-z0-9-]*$/.test(name))) {
    throw new Error("Invalid npm notice source");
  }
  const files = bundledNotices("npm", output, packageDirs);
  writeNotices(output, { LICENSE: files.LICENSE }, verifyOnly);
  writeNotices(join(output, "legal"), files, verifyOnly);
}

function writeNotices(dir, expected, verifyOnly) {
  for (const [name, data] of Object.entries(expected)) {
    const path = join(dir, name);
    if (!verifyOnly) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, data);
    }
    if (!data.length || !readFileSync(path).equals(data))
      throw new Error(`Missing or stale distribution notice ${path}`);
  }
}

if (import.meta.main) {
  const [target, output, flag] = process.argv.slice(2);
  if (!target || !output || (flag && flag !== "--verify"))
    throw new Error("Expected web|mobile|desktop|linux-source <output> [--verify]");
  distributionNotices(target, resolve(output), flag === "--verify");
}
