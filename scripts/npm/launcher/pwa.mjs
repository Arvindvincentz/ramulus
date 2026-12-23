import { spawn } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";
import { t } from "./assets.mjs";

export function installUrl(link) {
  const url = new URL(link);
  url.searchParams.set("shortcut", "install");
  return url.href;
}

// Use the same review and receipt as “service install”. A lost reply must never dispatch a second start.
export async function startForPwa({ home, origin, prefix, request, confirm }) {
  const review = request("review", "start");
  const target = review?.target;
  if (
    !review?.id ||
    review.action !== "start" ||
    target?.home !== home ||
    target.baseUrl !== origin ||
    !target.candidate?.entry ||
    target.startup !== "allowed" ||
    target.connection !== "unreachable" ||
    !["absent", "closed"].includes(target.state)
  )
    throw new Error(`${t("Host target changed. Check", "Host 目标有变，请检查")} ${prefix} status`);
  if (!(await confirm(review))) return false;
  const deadline = Date.now() + 60000;
  let op;
  try {
    op = request("apply", review.id);
  } catch {
    // Recover the same operation below.
  }
  while (!op || (op.id === review.id && op.outcome === "pending" && Date.now() < deadline)) {
    await wait(350);
    try {
      op = request("original", review.id);
      if (!op) break;
    } catch {
      break;
    }
  }
  if (op?.id !== review.id || op.action !== "start" || op.outcome !== "complete" || !op.settled) {
    throw new Error(
      `${t("Cannot confirm startup. Inspect", "未确认启动结果，请查看")} ${prefix} original ${review.id}`,
    );
  }
  return true;
}

// xdg-open may wait until the browser window closes. Keep that process
// independent of the installer terminal, but still report immediate errors.
export function openLinuxBrowser(url, launch = spawn, grace = 1800) {
  return new Promise((resolve) => {
    const child = launch("/usr/bin/xdg-open", [url], { detached: true, stdio: "ignore" });
    const timer = setTimeout(() => {
      child.unref();
      resolve("pending");
    }, grace);
    const done = (code) => {
      clearTimeout(timer);
      resolve(code === 0 ? "opened" : "failed");
    };
    child.once("error", done);
    child.once("exit", done);
  });
}
