const env = process.env;
const locale = env.LC_ALL || env.LC_MESSAGES || env.LANG || Intl.DateTimeFormat().resolvedOptions().locale;
const zh = /^zh/i.test(locale);
const args = process.argv.slice(2);
const host = env.RAMULUS_RELAY_HOST ?? "127.0.0.1";
const master = env.RAMULUS_RELAY_MASTER_SECRET?.trim();
const enrollment = env.RAMULUS_RELAY_ENROLLMENT_KEY?.trim();
function fail(en, cn) {
  console.error(zh ? cn : en);
  process.exitCode = 1;
}

if (args.length === 1 && ["-h", "--help"].includes(args[0])) {
  console.log(
    zh
      ? "设置 RAMULUS_RELAY_MASTER_SECRET 和 RAMULUS_RELAY_ENROLLMENT_KEY，或设置 RAMULUS_RELAY_ROUTES_FILE，然后运行 ramulus-relay。默认监听 127.0.0.1:4318。"
      : "Set RAMULUS_RELAY_MASTER_SECRET and RAMULUS_RELAY_ENROLLMENT_KEY or RAMULUS_RELAY_ROUTES_FILE, then run ramulus-relay. The default listener is 127.0.0.1:4318.",
  );
} else if (args.length || env.RAMULUS_RELAY_WEB_DIST?.trim() === "auto") {
  fail(
    "Use environment variables and an explicit Web directory. See --help.",
    "请使用环境变量并显式指定 Web 目录。详见 --help。",
  );
} else if (
  master
    ? master.length < 32 || !enrollment || enrollment.length < 32 || enrollment === master
    : !env.RAMULUS_RELAY_ROUTES_FILE?.trim()
) {
  fail(
    "Set distinct master and enrollment keys of at least 32 characters each or supply a static routes file.",
    "请设置两个不同且各至少 32 个字符的主密钥和注册密钥，或指定静态路由文件。",
  );
} else if (!["127.0.0.1", "::1"].includes(host) && !(env.RAMULUS_RELAY_TLS_CERT && env.RAMULUS_RELAY_TLS_KEY)) {
  fail("A network listener requires a TLS certificate and key.", "通过网络监听需要 TLS 证书和密钥。");
} else {
  try {
    await import("../../../../apps/relay/src/main.ts");
  } catch {
    // A JSON parser may include route credentials in its exception message.
    fail(
      "Relay startup failed. Check the routes, TLS, Web directory and port.",
      "中继启动失败。请检查路由、TLS、Web 目录和端口。",
    );
  }
}
