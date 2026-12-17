// Lightweight local Host client for Electron main process (zero Zod / zero Workbench projections).
// Keeps main-process bundle lean while honoring ARCHITECTURE.md (all clients reach Host via @ramulus/client).
import type {
  ComputerEmergencyStopResult,
  ComputerSettings,
  HostConnections,
  LocalVoiceStatus,
  Snapshot,
  SystemDoctorReport,
  VoiceTranscribeResult,
} from "@ramulus/core";

export interface DesktopLocalHostClientOptions {
  baseUrl: string;
  token?: string | null | undefined;
}

export interface DesktopLocalHostClient {
  snapshot(signal?: AbortSignal): Promise<Snapshot>;
  readHostConnections?(signal?: AbortSignal): Promise<HostConnections>;
  readHostIdentity(signal?: AbortSignal): Promise<{ hostId: string; dataEpoch: string }>;
  getSystemDoctor(options?: AbortSignal | { fresh?: boolean; signal?: AbortSignal }): Promise<SystemDoctorReport>;
  notifyPowerResume(signal?: AbortSignal): Promise<{ ok: boolean; woken: number; scheduled: number }>;
  notifyPowerSuspend?(signal?: AbortSignal): Promise<{ ok: boolean }>;
  getVoiceStatus?(signal?: AbortSignal): Promise<LocalVoiceStatus>;
  transcribeVoiceAudio?(
    input: { audio: Uint8Array; mime?: string; fileName?: string; language?: string },
    signal?: AbortSignal,
  ): Promise<VoiceTranscribeResult>;
  computer: {
    emergencyStop(
      sessionId?: string | "all",
      reason?: string,
      signal?: AbortSignal,
      requestId?: string,
    ): Promise<ComputerEmergencyStopResult>;
    closeSession(sessionId: string | "all", signal?: AbortSignal): Promise<void>;
    getSettings?(signal?: AbortSignal): Promise<ComputerSettings>;
    triggerBargeIn?(
      sessionId: string,
      reason?: string,
      signal?: AbortSignal,
    ): Promise<{ ok: true; sessionId: string; paused: boolean }>;
  };
}

export function createDesktopHostClient(options: DesktopLocalHostClientOptions): DesktopLocalHostClient {
  let base = options.baseUrl;
  while (base.endsWith("/")) base = base.slice(0, -1);
  const token = options.token ?? "";

  async function requestJson<T>(
    path: string,
    init: {
      method?: "GET" | "POST" | "DELETE";
      body?: string;
      operator?: boolean;
      signal?: AbortSignal | undefined;
    } = {},
  ): Promise<T> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (token) {
      headers.authorization = `${init.operator ? "Ramulus-Host" : "Bearer"} ${token}`;
    }
    if (init.body !== undefined) {
      headers["content-type"] = "application/json";
    }
    const res = await fetch(`${base}${path}`, {
      method: init.method ?? "GET",
      headers,
      ...(init.body !== undefined ? { body: init.body } : {}),
      ...(init.signal ? { signal: init.signal } : {}),
    });
    if (!res.ok) {
      throw new Error(`Host request failed (${res.status} ${path})`);
    }
    return (await res.json()) as T;
  }

  return {
    snapshot: (signal) => requestJson<Snapshot>("/api/snapshot", { signal }),
    async readHostIdentity(signal) {
      const response = await fetch(`${base}/api/health`, {
        ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
        ...(signal ? { signal } : {}),
      });
      const hostId = response.headers.get("x-ramulus-host-id");
      const dataEpoch = response.headers.get("x-ramulus-data-epoch");
      await response.body?.cancel().catch(() => {});
      if (!response.ok || !hostId || !dataEpoch) throw new Error("local_host_identity_unavailable");
      return { hostId, dataEpoch };
    },
    readHostConnections: (signal) => requestJson<HostConnections>("/api/host/connections", { operator: true, signal }),
    getSystemDoctor: (opts) => {
      const isSignal = opts !== undefined && "aborted" in opts;
      const signal = isSignal ? opts : opts?.signal;
      const fresh = !isSignal && Boolean(opts?.fresh);
      return requestJson<SystemDoctorReport>(fresh ? "/api/system/doctor?fresh=1" : "/api/system/doctor", {
        operator: true,
        signal,
      });
    },
    notifyPowerResume: (signal) =>
      requestJson<{ ok: boolean; woken: number; scheduled: number }>("/api/host/power-resume", {
        method: "POST",
        body: "{}",
        signal,
      }),
    notifyPowerSuspend: (signal) =>
      requestJson<{ ok: boolean }>("/api/host/power-suspend", {
        method: "POST",
        body: "{}",
        signal,
      }),
    getVoiceStatus: (signal) => requestJson<LocalVoiceStatus>("/api/voice/status", { operator: true, signal }),
    async transcribeVoiceAudio(input, signal) {
      const headers: Record<string, string> = { accept: "application/json" };
      if (token) headers.authorization = `Ramulus-Host ${token}`;
      const mime = input.mime || "audio/wav";
      const fileName = input.fileName || "dictation.wav";
      const form = new FormData();
      const bytes = new Uint8Array(input.audio.byteLength);
      bytes.set(input.audio);
      form.append("file", new Blob([bytes], { type: mime }), fileName);
      if (input.language) form.append("language", input.language);
      const res = await fetch(`${base}/api/voice/transcribe`, {
        method: "POST",
        headers,
        body: form,
        ...(signal ? { signal } : {}),
      });
      if (!res.ok) {
        let message = `Host request failed (${res.status} /api/voice/transcribe)`;
        try {
          const errBody = (await res.json()) as { error?: unknown; message?: unknown };
          const text =
            typeof errBody?.error === "string"
              ? errBody.error
              : typeof errBody?.message === "string"
                ? errBody.message
                : "";
          if (text) message = text;
        } catch {
          // keep status message
        }
        throw new Error(message);
      }
      return (await res.json()) as VoiceTranscribeResult;
    },
    computer: {
      emergencyStop: (sessionId = "all", reason, signal, requestId) =>
        requestJson<ComputerEmergencyStopResult>(
          `/api/computer/sessions/${encodeURIComponent(sessionId)}/emergency-stop`,
          {
            method: "POST",
            body: JSON.stringify({
              ...(reason !== undefined ? { reason } : {}),
              ...(requestId !== undefined ? { requestId } : {}),
            }),
            signal,
          },
        ),
      async closeSession(sessionId, signal) {
        const headers: Record<string, string> = { accept: "application/json" };
        if (token) headers.authorization = `Bearer ${token}`;
        const res = await fetch(`${base}/api/computer/sessions/${encodeURIComponent(sessionId)}`, {
          method: "DELETE",
          headers,
          ...(signal ? { signal } : {}),
        });
        if (!res.ok && res.status !== 204 && res.status !== 404) {
          throw new Error(`Host request failed (${res.status} closeSession)`);
        }
      },
      getSettings: (signal) => requestJson<ComputerSettings>("/api/computer/settings", { signal }),
      triggerBargeIn: (sessionId, reason, signal) =>
        requestJson<{ ok: true; sessionId: string; paused: boolean }>(
          `/api/computer/sessions/${encodeURIComponent(sessionId)}/barge-in`,
          {
            method: "POST",
            body: JSON.stringify(reason !== undefined ? { reason } : {}),
            signal,
          },
        ),
    },
  };
}
