// Browser side of scripts/bench-peer-relay.ts --browser. Use the SDK and
// the browser's native ICE/DTLS/SCTP stack. Keep STUN inside this fixture.
import {
  createRemoteHostConnection,
  defaultRouteFetch,
  inspectHostInvitation,
  prepareDeviceRedemption,
  redeemHostInvitation,
} from "../packages/client/src/remote-host.ts";
import { DIRECT_STUN_URLS } from "../packages/core/src/index.ts";
import { measureDownloads } from "./peer-download-fixture.ts";
import { measureUploads } from "./peer-upload-fixture.ts";

async function until(ready: () => boolean) {
  const deadline = performance.now() + 18_000;
  while (!ready()) {
    if (performance.now() > deadline) throw new Error("Path transition timed out");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function report(path: string, data: Record<string, unknown> = {}) {
  const res = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(data),
  });
  if (!res.ok) throw new Error("Trial failed");
}

let stage = 0;
async function run() {
  Reflect.set(DIRECT_STUN_URLS, "length", 0);
  const {
    invitation,
    stunUrls,
    blip,
    duplex,
    dip,
    repeatDirect,
    mode,
    workspaceId,
    hash,
    renew,
    resume,
    cold,
    roam,
    remoteWake,
    previews,
    fixedCadence,
    parallel,
    projectId,
  } = await (await fetch("/invite")).json();
  for (const [index, url] of stunUrls.entries()) Reflect.set(DIRECT_STUN_URLS, index, url);
  const inspected = await inspectHostInvitation(invitation, defaultRouteFetch);
  const pending = await prepareDeviceRedemption(inspected, "Browser pilot");
  const binding = await redeemHostInvitation(invitation, pending, defaultRouteFetch);
  const network = (navigator as Navigator & { connection?: EventTarget }).connection;
  let changes = 0;
  network?.addEventListener("change", () => changes++);
  const conn = createRemoteHostConnection(binding, defaultRouteFetch);
  conn.setNatTraversal(false);
  conn.start();
  try {
    const snapshot = await conn.client.snapshot();
    if (snapshot.host.id !== binding.hostId) throw new Error("Host mismatch");
    const read = async () => {
      const start = performance.now();
      if ((await conn.client.deviceGrant?.())?.id !== binding.grant.id) throw new Error("Grant mismatch");
      return Math.round(performance.now() - start);
    };
    const p95 = async () => {
      const timings: number[] = [];
      for (let i = 0; i < 20; i++) timings.push(await read());
      return timings.sort((a, b) => a - b)[18];
    };
    const preview = async () => {
      const file = await conn.client.readFilePreview(workspaceId, "fixture.png", AbortSignal.timeout(25_000));
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", await file.arrayBuffer()));
      if (hash !== Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join(""))
        throw new Error("File mismatch");
      return file;
    };
    const wsP95 = await p95();
    if (mode === "parallel" || mode === "upload") {
      let hidden = document.hidden;
      const onVisibility = () => {
        hidden ||= document.hidden;
      };
      document.addEventListener("visibilitychange", onVisibility);
      if (mode === "upload") {
        const metrics = await measureUploads(
          conn.client,
          workspaceId,
          projectId,
          snapshot.seq,
          parallel,
          read,
          1,
          duplex,
          previews,
          dip ? () => report("/arm-dip") : undefined,
        ).finally(() => document.removeEventListener("visibilitychange", onVisibility));
        return { wsP95, hidden, ...metrics };
      }
      const { files, metrics } = await measureDownloads<{ name: string; hash: string }>(
        previews,
        ({ name }, signal) => conn.client.readFilePreview(workspaceId, name, signal),
        read,
        fixedCadence,
      ).finally(() => document.removeEventListener("visibilitychange", onVisibility));
      for (const { blob, item } of files) {
        const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer()));
        if (item.hash !== Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join(""))
          throw new Error("File mismatch");
      }
      return { wsP95, hidden, ...metrics };
    }
    const fileTimes: number[] = [];
    const measurePreview = async () => {
      const start = performance.now();
      await preview();
      fileTimes.push(Math.round(performance.now() - start));
    };
    if (repeatDirect) await measurePreview();
    if (mode === "bulk" && !cold) await preview();
    const started = performance.now();
    conn.setNatTraversal(true);
    await until(() =>
      mode === "direct"
        ? conn.directState() === "active"
        : conn.peerRelayState() === (mode === "equal" ? "retrying" : "active"),
    );
    stage = 1;
    const setup = Math.round(performance.now() - started);
    const pathP95 = await p95();
    if (mode === "bulk") {
      const start = performance.now();
      const rescued = await preview();
      const resumeMs = Math.round(performance.now() - start);
      await report("/resume");
      await preview();
      await read();
      return { wsP95, pathP95, setup, resumeMs, verifiedBytes: rescued.size };
    }
    let downloading: Promise<Blob> | undefined;
    let hints = 0;
    let restoreMs: number | undefined;
    if (mode === "reclaim") {
      const stream = new AbortController();
      let waiting: Promise<unknown> | undefined;
      try {
        if (remoteWake) {
          let opened = false;
          const events = conn.client.observe(
            snapshot.seq,
            stream.signal,
            () => {
              opened = true;
            },
            {
              onPathHint: () => {
                hints++;
              },
            },
          );
          waiting = events.next();
          void waiting.catch(() => {});
          await until(() => opened);
        }
        downloading = preview();
        void downloading.catch(() => {});
        await report("/direct");
        const start = performance.now();
        if (!remoteWake) await conn.retryDirect();
        await until(() => conn.directState() === "active" && !conn.peerRelayState());
        restoreMs = Math.round(performance.now() - start);
      } finally {
        stream.abort();
        await waiting?.catch(() => {});
      }
    }
    if (mode === "direct" || mode === "reclaim") {
      if (conn.directDiagnostics()?.natProfile === "udp_blocked") throw new Error("Stale NAT profile");
      if (roam) {
        const attempts = conn.directDiagnostics()?.attemptCount;
        conn.setNetworkType("wifi");
        conn.setNetworkType("cellular");
        conn.notifyNetworkChange();
        // Wait beyond the debounce and usual Peer Relay discovery window.
        await new Promise((done) => setTimeout(done, 1600));
        if (
          conn.directState() !== "active" ||
          conn.peerRelayState() ||
          conn.directDiagnostics()?.attemptCount !== attempts
        )
          throw new Error("A healthy Direct channel was replaced after notification");
      }
      let fallbackMs: number | undefined;
      let recoveredMs: number | undefined;
      if (blip) {
        await report("/blip");
        const began = performance.now();
        fallbackMs = await read();
        await new Promise((done) => setTimeout(done, Math.max(0, 2000 - (performance.now() - began))));
        await until(() => conn.directState() === "active");
        await read();
        recoveredMs = Math.round(performance.now() - began);
        if (conn.directDiagnostics()?.attemptCount !== 1) throw new Error("Direct mapping was replaced");
      }
      if (repeatDirect) {
        for (let i = 0; i < 4; i++) await measurePreview();
        await read();
        if (conn.directState() !== "active") throw new Error("Direct path changed during file reads");
      }
      const text = "x".repeat(48_000);
      await conn.client.createFile(workspaceId, "large.txt", "file", { text, signal: AbortSignal.timeout(5000) });
      const file = await conn.client.readFile(workspaceId, "large.txt", AbortSignal.timeout(5000));
      if (file.text !== text || conn.directState() !== "active") throw new Error("Direct write failed");
      if (downloading) await report("/resume");
      const drainedBytes = (await downloading)?.size;
      return {
        wsP95,
        pathP95,
        setup,
        verifiedBytes: text.length,
        ...(blip ? { fallbackMs, recoveredMs } : {}),
        ...(repeatDirect ? { fileTimes } : {}),
        drainedBytes,
        ...(remoteWake ? { hints, restoreMs } : {}),
      };
    }
    if (mode === "peer") {
      await report("/loss");
      const file = await preview();
      stage = 2;
      if (resume) conn.setBackgroundIdle(true);
      await report("/drop");
      const fallbackMs = await read();
      stage = 3;
      await until(() => conn.peerRelayState() !== "active");
      stage = 4;
      await report("/restore");
      if (resume) {
        await new Promise((done) => setTimeout(done, 4000));
        if (conn.peerRelayState() !== "retrying") throw new Error("Unexpected discovery in background");
        conn.setBackgroundIdle(false);
      }
      const recoverAt = performance.now();
      await until(() => conn.peerRelayState() === "active");
      const recoveryMs = Math.round(performance.now() - recoverAt);
      await read();
      // Keep the recovered connection beyond its first registration. The
      // browser may become hidden during this wait and pause new discovery.
      const restoredAt = performance.now();
      if (renew) {
        network?.dispatchEvent(new Event("change"));
        if (conn.peerRelayState() !== "active") throw new Error("Quality-only change interrupted a healthy route");
        while (performance.now() - restoredAt < 66000) {
          await new Promise((done) => setTimeout(done, 2000));
          if (conn.peerRelayState() !== "active") throw new Error("Unexpected path change");
          await read();
        }
      }
      const sustainedMs = Math.round(performance.now() - restoredAt);
      stage = 5;
      await report("/revoke");
      try {
        await read();
        throw new Error("Stale authorization");
      } catch (error) {
        if ((error as { status?: number }).status !== 401) throw error;
      }
      return {
        wsP95,
        pathP95,
        setup,
        changes,
        fallbackMs,
        recoveryMs,
        sustainedMs,
        verifiedBytes: file.size,
        revoked: 401,
      };
    }
    return { wsP95, pathP95, setup };
  } catch (error) {
    const d = conn.directDiagnostics();
    await report("/failure", {
      stage,
      changes,
      hidden: document.hidden,
      elapsed: Math.round(performance.now()),
      attempts: d?.attemptCount,
      direct: d?.state,
      reason: d?.reason,
      peer: conn.peerRelayState(),
      timeout: error instanceof Error && error.message === "Path transition timed out",
    });
    return;
  } finally {
    conn.stop();
  }
}

void run().then(
  (data) => (data ? report("/complete", data) : undefined),
  () => report("/failure", { stage }),
);
