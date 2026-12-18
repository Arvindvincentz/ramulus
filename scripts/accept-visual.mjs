// Live, disposable Dev H5. Review captured pixels separately from geometry and console assertions.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createCdpBrowserDriver, createRamulusBrowserDriver } from "./accept-tablet.ts";
import { validate } from "./ci/dev-plan.mjs";

import { sizes, themes } from "./ci/visual-review.mjs";

// Preserve CDP frame timing. Never claim that a sampled browser capture proves native responsiveness.
function encode(frames, out) {
  if (frames.length < 2) return { status: "unavailable" };
  const dir = mkdtempSync(join(out, "frames-"));
  try {
    const lines = ["ffconcat version 1.0"];
    for (const [i, f] of frames.entries()) {
      const name = `frame-${i}.jpg`;
      writeFileSync(join(dir, name), f.bytes);
      lines.push(`file ${name}`, `duration ${Math.max(0.001, (frames[i + 1]?.at ?? f.at + 0.4) - f.at)}`);
    }
    lines.push(`file frame-${frames.length - 1}.jpg`, "");
    writeFileSync(join(dir, "frames.txt"), lines.join("\n"));
    execFileSync(
      "ffmpeg",
      [
        "-nostdin",
        "-v",
        "error",
        "-f",
        "concat",
        "-i",
        "frames.txt",
        "-vf",
        "fps=25,scale=trunc(iw/2)*2:trunc(ih/2)*2",
        "-threads",
        "1",
        "-pix_fmt",
        "yuv420p",
        "-c:v",
        "libx264",
        "-y",
        "navigation.mp4",
      ],
      { cwd: dir, timeout: 30000 },
    );
    writeFileSync(join(out, "navigation.mp4"), readFileSync(join(dir, "navigation.mp4")));
    return { status: "sampled", frames: frames.length, file: "navigation.mp4" };
  } catch {
    return { status: "encoder unavailable" };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// document.fonts.ready also resolves when every ideograph has fallen back to the same missing glyph.
export function hasChineseGlyphs(doc) {
  const canvas = doc.createElement("canvas");
  canvas.width = canvas.height = 48;
  const ctx = canvas.getContext("2d");
  if (!ctx) return false;
  ctx.font = `32px ${doc.defaultView.getComputedStyle(doc.body).fontFamily}`;
  const shapes = new Set();
  for (const ch of "中文库") {
    ctx.clearRect(0, 0, 48, 48);
    ctx.fillText(ch, 2, 36);
    shapes.add(canvas.toDataURL());
  }
  return shapes.size === 3;
}

export async function capture(url, out, scenario) {
  validate("visual", scenario);
  mkdirSync(out, { recursive: true });
  const shots = [];
  const start = Date.now();
  let ok = false;
  let replay = { status: "unavailable" };
  const driver = process.env.RAMULUS_CLI_BIN
    ? createRamulusBrowserDriver(process.env.RAMULUS_CLI_BIN, `verify-${process.pid}`, "headless_cdp", false, false)
    : createCdpBrowserDriver(false);
  async function shoot(name, width, height, appearance, locale, tier) {
    const expected = name === "library" ? ".library-page,.lib-mob-nav" : tier === "mobile" ? ".mob-top" : ".composer";
    await driver.waitForSelector(expected, 60000);
    await driver.clearHover?.();
    await driver.eval("document.fonts.ready.then(()=>true)");
    await sleep(550);
    const state = await driver.eval(`(() => {
      const root=document.documentElement;
      return {content:document.body.innerText.trim().length>10,width:innerWidth,height:innerHeight,appearance:root.dataset.appearance,locale:root.lang,tier:root.dataset.tier,overflow:root.scrollWidth-innerWidth,
        library:root.dataset.tier==="mobile"?[...document.querySelectorAll(".library-page,.lib-mob-nav,.lib-mob-scope-pill")].some(e=>e.checkVisibility({visibilityProperty:true,opacityProperty:true})&&!e.closest("[inert]")):Boolean(document.querySelector('.rail [data-dest="library"][aria-current="page"]'))};
    })()`);
    const file = `${[name, `${width}x${height}`, appearance, locale].join("-")}.png`;
    const path = join(out, file);
    await driver.screenshot(path);
    const bytes = readFileSync(path);
    const valid =
      bytes.length > 1024 &&
      state.content &&
      state.width === width &&
      state.height === height &&
      state.locale === locale &&
      state.appearance === appearance &&
      state.tier === tier &&
      state.overflow <= 1 &&
      state.library === (name === "library");
    shots.push({
      elapsedMs: Date.now() - start,
      apiRequests: driver.requestCount?.(),
      file,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      state,
      valid,
    });
    if (!valid) throw new Error(`Unexpected rendered state for ${file} ${JSON.stringify(state)}`);
  }
  try {
    for (const [appearance, locale] of themes) {
      const link = new URL(url);
      link.search = new URLSearchParams({ skipOnboarding: "1", appearance, locale, palette: "ramulus" }).toString();
      if (appearance === "light") await driver.open(link.href, 1440, 900, appearance);
      else {
        await driver.setViewport(1440, 900, appearance);
        await driver.navigate(link.href);
      }
      await driver.waitForSelector(`html[data-appearance="${appearance}"] .app`, 90000);
      await driver.waitForSelector(".sb-dock .avatar.is-dock, .rail .avatar", 15000);
      if (!(await driver.eval('Boolean(document.querySelector(".rail .avatar"))'))) {
        await driver.waitForSelector(".composer", 60000);
        await sleep(500);
        if (driver.beginReplay) await driver.beginReplay();
        await driver.click(".sb-dock .avatar.is-dock");
        await driver.waitForSelector('.pop.avatar-menu [role="switch"]', 10000);
        await sleep(400);
        await driver.click('.pop.avatar-menu [role="switch"]');
        await driver.waitForSelector('.rail .avatar[aria-expanded="true"]', 5000);
        await sleep(500);
        await driver.click(".rail .avatar");
        if (!(await driver.waitForGone(".pop.avatar-menu", 5000))) throw new Error("Navigation menu did not close");
        if (await driver.eval('Boolean(document.querySelector(".dlg.confirm"))'))
          throw new Error("Unexpected confirmation after rail toggle");
        if (driver.endReplay) {
          await sleep(400);
          replay = encode(await driver.endReplay(), out);
        }
      }
      if (locale === "zh-CN") {
        await driver.eval("document.fonts.ready.then(()=>true)");
        if (!(await driver.eval(`(${hasChineseGlyphs.toString()})(document)`))) {
          throw new Error(
            "Chinese text failed the glyph check. Install a Simplified Chinese font before capturing H5.",
          );
        }
      }
      for (const name of ["shell", "library"]) {
        if (scenario !== "all" && scenario !== name) continue;
        await driver.setViewport(1440, 900, appearance);
        const button = `.rail .ritem[data-dest="${name === "shell" ? "workbench" : "library"}"]`;
        await driver.waitForSelector(button, 8000);
        await driver.click(button);
        await driver.waitForSelector(`${button}[aria-current="page"]`, 15000);
        await driver.waitForSelector(name === "library" ? ".library-page" : ".composer", 60000);
        for (const [width, height, tier] of sizes) {
          await driver.setViewport(width, height, appearance);
          await driver.waitForSelector(`html[data-tier="${tier}"]`, 6000);
          await shoot(name, width, height, appearance, locale, tier);
        }
      }
    }
    const errors = await driver.consoleErrors();
    if (errors.length) throw new Error(`${errors.length} browser console errors`);
    ok = true;
  } catch (error) {
    await driver.screenshot(join(out, "failure.png")).catch(() => undefined);
    throw error;
  } finally {
    writeFileSync(
      join(out, "visual.json"),
      JSON.stringify(
        { version: 1, ok, scenario, replay, shots, elapsedMs: Date.now() - start, review: "pending" },
        null,
        2,
      ),
    );
    await driver.close();
  }
}

if (import.meta.main) {
  const [rootArg, scenario = "all"] = process.argv.slice(2);
  if (!rootArg) throw new Error("Pass a private output directory outside the checkout");
  const root = resolve(rootArg);
  if (root === process.cwd() || root.startsWith(process.cwd() + sep))
    throw new Error("Use an external output directory");
  // Native Library discovery also reads the OS home, independently of RAMULUS_HOME.
  const home = join(root, "profile");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const isolated = {
    HOME: home,
    USERPROFILE: home,
    PATH: process.env.PATH,
    TMPDIR: process.env.TMPDIR,
    SystemRoot: process.env.SystemRoot,
    LANG: "en_US.UTF-8",
    GITHUB_ACTIONS: process.env.GITHUB_ACTIONS,
    RAMULUS_VERIFY_DIR: process.env.RAMULUS_VERIFY_DIR,
    RAMULUS_VERIFY_WAIT_MS: process.env.RAMULUS_VERIFY_WAIT_MS,
    RAMULUS_VERIFY_SLOTS: process.env.RAMULUS_VERIFY_SLOTS,
  };
  const env = (verb) =>
    JSON.parse(
      execFileSync(process.execPath, ["scripts/accept-env.ts", verb, "--name", "review", "--root", root, "--json"], {
        encoding: "utf8",
        env: isolated,
      }),
    );
  validate("visual", scenario);
  const started = env("up");
  try {
    await capture(started.webUrl, join(root, "visual"), scenario);
  } finally {
    env("down");
  }
}
