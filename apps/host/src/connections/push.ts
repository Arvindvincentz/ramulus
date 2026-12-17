// Redacted Push Notification dispatch service for paired mobile devices & operators.
// Suppresses pushes while the target device holds a live SSE stream, honors DND / quiet hours,
// supports localized redacted status copy, includes live badge counts, prunes invalid tokens,
// and guarantees zero content leakage.
import {
  type DeviceGrant,
  isNotificationSuppressedByDnd,
  type NotificationKind,
  type NotificationLocale,
  type NotificationPushTarget,
  type NotificationRecord,
  notificationKindToPushEvent,
  type PushCategory,
  type PushEventKind,
  type PushPlatform,
  PushTokenRegistration,
  parseRamulusUri,
  QuietHoursSchedule,
  RedactedPushPayload,
} from "@ramulus/core";
import { isLocale, resolveLocalePreference } from "@ramulus/i18n/runtime";
import type { Db } from "../storage/db.ts";
import type { DeviceAccess } from "./devices.ts";

export interface StoredPushToken {
  deviceGrantId: string;
  platform: PushPlatform;
  token: string;
  deviceLabel: string | null;
  mutedEvents: PushEventKind[];
  mutedKinds: NotificationKind[];
  locale: NotificationLocale | null;
  dndUntil: number | null;
  quietHours: QuietHoursSchedule | null;
  updatedAt: number;
}

export interface PushDispatchResult {
  attempted: number;
  delivered: number;
  skippedActive: number;
  skippedMuted: number;
  skippedDnd: number;
  skippedDebounced: number;
  skippedUnauthorized: number;
  prunedTokens: number;
  failed: number;
}

export interface PushNotificationServiceOptions {
  db: Db;
  devices: DeviceAccess;
  getPushGatewayUrl: () => string | null;
  getGatewayAuthToken?: () => string | null;
  resolveAgentWorkspaceId: (agentId: string) => string | null;
  canViewWorkspace: (grant: DeviceGrant, workspaceId: string) => boolean;
  isBrowserSessionActive?: (sessionHash: string) => boolean;
  /** Optional Host-level unread badge count callback attached to APNs/FCM payloads. */
  getUnreadBadgeCount?: () => number;
  /** Optional Host-level DND / quiet-hours / locale fallback from synced user preferences. */
  getHostNotificationPolicy?: () => {
    locale?: NotificationLocale | null;
    dndUntil?: number | null;
    quietHours?: QuietHoursSchedule | null;
  };
  fetch?: typeof fetch;
  now?: () => number;
  requestTimeoutMs?: number;
  debounceMs?: number;
}

const PUSH_COPY: Record<NotificationLocale, Record<PushEventKind, { title: string; body: string }>> = {
  en: {
    needs_approval: { title: "Ramulus · Approval needed", body: "Approval needed" },
    needs_answer: { title: "Ramulus · Input needed", body: "A task is waiting for your answer" },
    completed: { title: "Ramulus · Task finished", body: "Task finished" },
    failed: { title: "Ramulus · Task failed", body: "Task needs your attention" },
  },
  "zh-CN": {
    needs_approval: { title: "Ramulus · 需要审批", body: "有一项操作正在等待你的确认" },
    needs_answer: { title: "Ramulus · 需要回复", body: "有一项任务正在等待你的回答" },
    completed: { title: "Ramulus · 任务已完成", body: "任务执行已完成，点击查看结果" },
    failed: { title: "Ramulus · 任务异常", body: "任务执行失败，需要你的关注" },
  },
  "zh-TW": {
    needs_approval: { title: "Ramulus · 需要核准", body: "有一項操作正在等待你的確認" },
    needs_answer: { title: "Ramulus · 需要回覆", body: "有一項任務正在等待你的回答" },
    completed: { title: "Ramulus · 任務已完成", body: "任務執行已完成，點擊查看結果" },
    failed: { title: "Ramulus · 任務異常", body: "任務執行失敗，需要你的關注" },
  },
  ja: {
    needs_approval: { title: "Ramulus · 承認が必要です", body: "操作の確認待ちです" },
    needs_answer: { title: "Ramulus · 回答が必要です", body: "タスクが回答を待っています" },
    completed: { title: "Ramulus · タスク完了", body: "タスクが完了しました" },
    failed: { title: "Ramulus · タスク失敗", body: "確認が必要なエラーが発生しました" },
  },
  ko: {
    needs_approval: { title: "Ramulus · 승인 필요", body: "확인이 필요한 작업이 있습니다" },
    needs_answer: { title: "Ramulus · 응답 필요", body: "작업이 답변을 기다리고 있습니다" },
    completed: { title: "Ramulus · 작업 완료", body: "작업이 완료되었습니다" },
    failed: { title: "Ramulus · 작업 실패", body: "확인이 필요한 오류가 발생했습니다" },
  },
  es: {
    needs_approval: { title: "Ramulus · Aprobación necesaria", body: "Se requiere tu confirmación" },
    needs_answer: { title: "Ramulus · Respuesta necesaria", body: "Una tarea espera tu respuesta" },
    completed: { title: "Ramulus · Tarea completada", body: "La tarea ha finalizado" },
    failed: { title: "Ramulus · Error en tarea", body: "Una tarea requiere tu atención" },
  },
  fr: {
    needs_approval: { title: "Ramulus · Approbation requise", body: "Une action attend votre confirmation" },
    needs_answer: { title: "Ramulus · Réponse requise", body: "Une tâche attend votre réponse" },
    completed: { title: "Ramulus · Tâche terminée", body: "La tâche est terminée" },
    failed: { title: "Ramulus · Échec de la tâche", body: "Une tâche nécessite votre attention" },
  },
  de: {
    needs_approval: { title: "Ramulus · Freigabe erforderlich", body: "Eine Aktion wartet auf deine Bestätigung" },
    needs_answer: { title: "Ramulus · Eingabe erforderlich", body: "Eine Aufgabe wartet auf deine Antwort" },
    completed: { title: "Ramulus · Aufgabe erledigt", body: "Aufgabe abgeschlossen" },
    failed: { title: "Ramulus · Aufgabe fehlgeschlagen", body: "Eine Aufgabe erfordert deine Aufmerksamkeit" },
  },
  "pt-BR": {
    needs_approval: { title: "Ramulus · Aprovação necessária", body: "Uma ação aguarda sua confirmação" },
    needs_answer: { title: "Ramulus · Resposta necessária", body: "Uma tarefa aguarda sua resposta" },
    completed: { title: "Ramulus · Tarefa concluída", body: "Tarefa finalizada" },
    failed: { title: "Ramulus · Falha na tarefa", body: "Uma tarefa precisa da sua atenção" },
  },
  ru: {
    needs_approval: { title: "Ramulus · Требуется одобрение", body: "Действие ожидает подтверждения" },
    needs_answer: { title: "Ramulus · Нужен ответ", body: "Задача ожидает вашего ответа" },
    completed: { title: "Ramulus · Задача завершена", body: "Задача выполнена" },
    failed: { title: "Ramulus · Ошибка задачи", body: "Задача требует вашего внимания" },
  },
};

function categoryForAgentEvent(eventKind: PushEventKind): PushCategory {
  if (eventKind === "needs_approval") return "approval";
  if (eventKind === "needs_answer") return "question";
  return "task";
}

/**
 * Constructs a strictly redacted push payload containing ONLY generic status text and a deep link.
 * Never includes conversation prose, code, prompts, error details, file paths, or secrets.
 */
export function buildRedactedPushPayload(
  eventKind: PushEventKind,
  input: {
    hostId: string;
    agentId: string;
    agentTitle?: string | undefined;
    deepLink?: string | null | undefined;
    target?: NotificationPushTarget | null | undefined;
    timestamp?: number | undefined;
    locale?: NotificationLocale | null | undefined;
    badge?: number | undefined;
  },
): RedactedPushPayload {
  const loc: NotificationLocale = input.locale && input.locale in PUSH_COPY ? input.locale : "en";
  const copy = PUSH_COPY[loc][eventKind];
  const fallbackDeepLink = `ramulus://agent/${encodeURIComponent(input.hostId)}/${encodeURIComponent(input.agentId)}`;
  const target =
    input.target === null
      ? undefined
      : (input.target ?? { kind: "agent", hostId: input.hostId, agentId: input.agentId });
  return RedactedPushPayload.parse({
    hostId: input.hostId,
    agentId: input.agentId,
    event: eventKind,
    title: copy.title,
    body: copy.body,
    deepLink: input.deepLink?.trim() || fallbackDeepLink,
    timestamp: Math.trunc(input.timestamp ?? Date.now()),
    ...(input.badge !== undefined ? { badge: Math.max(0, Math.min(9999, Math.trunc(input.badge))) } : {}),
    category: categoryForAgentEvent(eventKind),
    ...(target ? { target } : {}),
  });
}

const PLAN_PUSH_COPY: Record<NotificationLocale, { title: string; body: string }> = {
  en: { title: "Ramulus · Plan failed", body: "A scheduled plan failed and needs your attention" },
  "zh-CN": { title: "Ramulus · 定时计划失败", body: "有一项定时计划执行失败，需要你查看" },
  "zh-TW": { title: "Ramulus · 排程計劃失敗", body: "有一項排程計劃執行失敗，需要你查看" },
  ja: { title: "Ramulus · 予定プランが失敗", body: "定期実行プランが失敗しました。確認してください" },
  ko: { title: "Ramulus · 예약 플랜 실패", body: "예약된 플랜 실행이 실패했습니다. 확인이 필요합니다" },
  es: { title: "Ramulus · Plan fallido", body: "Un plan programado falló y requiere tu atención" },
  fr: { title: "Ramulus · Échec d’un plan", body: "Un plan programmé a échoué et nécessite votre attention" },
  de: { title: "Ramulus · Plan fehlgeschlagen", body: "Ein geplanter Ablauf ist fehlgeschlagen" },
  "pt-BR": { title: "Ramulus · Falha no plano", body: "Um plano agendado falhou e precisa da sua atenção" },
  ru: { title: "Ramulus · Сбой расписания", body: "Запланированный запуск завершился с ошибкой" },
};

export function buildRedactedPlanPushPayload(input: {
  hostId: string;
  scheduleId: string;
  agentId?: string | null | undefined;
  timestamp?: number | undefined;
  locale?: NotificationLocale | null | undefined;
  badge?: number | undefined;
}): RedactedPushPayload {
  const loc: NotificationLocale = input.locale && input.locale in PLAN_PUSH_COPY ? input.locale : "en";
  const copy = PLAN_PUSH_COPY[loc];
  const deepLink = input.agentId
    ? `ramulus://agent/${encodeURIComponent(input.hostId)}/${encodeURIComponent(input.agentId)}`
    : `ramulus://plans/${encodeURIComponent(input.scheduleId)}`;
  return RedactedPushPayload.parse({
    hostId: input.hostId,
    agentId: input.scheduleId,
    event: "failed",
    title: copy.title,
    body: copy.body,
    deepLink,
    timestamp: Math.trunc(input.timestamp ?? Date.now()),
    ...(input.badge !== undefined ? { badge: Math.max(0, Math.min(9999, Math.trunc(input.badge))) } : {}),
    category: "plan",
    target: {
      kind: "plan",
      hostId: input.hostId,
      scheduleId: input.scheduleId,
      ...(input.agentId ? { agentId: input.agentId } : {}),
    },
  });
}

/** Returns strictly redacted localized status copy for zero-content-leakage Cloud Web Push / Email fallback. */
export function buildRedactedNotificationCopy(
  kind: NotificationKind,
  opts?: { locale?: NotificationLocale | null | undefined; hasChoices?: boolean | undefined },
): { title: string; body: string } {
  const fallback = resolveLocalePreference("system", undefined, "en");
  const candidate = opts?.locale ?? fallback;
  const loc: NotificationLocale = candidate in PUSH_COPY ? candidate : "en";
  if (kind === "plan.failed") return PLAN_PUSH_COPY[loc];
  if (kind === "companion.message") {
    const ev: PushEventKind = opts?.hasChoices ? "needs_answer" : "completed";
    return COMPANION_PUSH_COPY[loc][ev];
  }
  const ev = notificationKindToPushEvent(kind) ?? "completed";
  return PUSH_COPY[loc][ev];
}

const COMPANION_PUSH_COPY: Record<NotificationLocale, Record<PushEventKind, { title: string; body: string }>> = {
  en: {
    needs_approval: { title: "Ramulus Companion · Approval needed", body: "Your Companion needs your confirmation" },
    needs_answer: { title: "Ramulus Companion · Question", body: "Your Companion has a question waiting for you" },
    completed: { title: "Ramulus Companion · Update", body: "Your Companion posted a new update" },
    failed: { title: "Ramulus Companion · Alert", body: "Your Companion needs your attention" },
  },
  "zh-CN": {
    needs_approval: { title: "Ramulus 伙伴 · 需要确认", body: "你的伙伴有一项操作正在等待确认" },
    needs_answer: { title: "Ramulus 伙伴 · 提问", body: "你的伙伴向你发起了提问" },
    completed: { title: "Ramulus 伙伴 · 新动态", body: "你的伙伴发来一条新消息" },
    failed: { title: "Ramulus 伙伴 · 提醒", body: "你的伙伴有事项需要你关注" },
  },
  "zh-TW": {
    needs_approval: { title: "Ramulus 夥伴 · 需要確認", body: "你的夥伴有一項操作正在等待確認" },
    needs_answer: { title: "Ramulus 夥伴 · 提問", body: "你的夥伴向你發起了提問" },
    completed: { title: "Ramulus 夥伴 · 新動態", body: "你的夥伴發來一則新訊息" },
    failed: { title: "Ramulus 夥伴 · 提醒", body: "你的夥伴有事項需要你關注" },
  },
  ja: {
    needs_approval: { title: "Ramulus Companion · 確認が必要です", body: "Companion が確認を待っています" },
    needs_answer: { title: "Ramulus Companion · 質問", body: "Companion から質問があります" },
    completed: { title: "Ramulus Companion · 新着", body: "Companion から新しいメッセージがあります" },
    failed: { title: "Ramulus Companion · お知らせ", body: "Companion に確認が必要な事項があります" },
  },
  ko: {
    needs_approval: { title: "Ramulus Companion · 확인 필요", body: "Companion이 확인을 기다리고 있습니다" },
    needs_answer: { title: "Ramulus Companion · 질문", body: "Companion이 질문을 보냈습니다" },
    completed: { title: "Ramulus Companion · 새 소식", body: "Companion이 새 메시지를 보냈습니다" },
    failed: { title: "Ramulus Companion · 알림", body: "Companion에 확인이 필요한 사항이 있습니다" },
  },
  es: {
    needs_approval: { title: "Ramulus Companion · Confirmación", body: "Tu Companion necesita tu confirmación" },
    needs_answer: { title: "Ramulus Companion · Pregunta", body: "Tu Companion tiene una pregunta para ti" },
    completed: { title: "Ramulus Companion · Novedad", body: "Tu Companion envió una actualización" },
    failed: { title: "Ramulus Companion · Aviso", body: "Tu Companion necesita tu atención" },
  },
  fr: {
    needs_approval: { title: "Ramulus Companion · Confirmation", body: "Votre Companion attend votre confirmation" },
    needs_answer: { title: "Ramulus Companion · Question", body: "Votre Companion a une question pour vous" },
    completed: { title: "Ramulus Companion · Mise à jour", body: "Votre Companion a envoyé un nouveau message" },
    failed: { title: "Ramulus Companion · Alerte", body: "Votre Companion nécessite votre attention" },
  },
  de: {
    needs_approval: { title: "Ramulus Companion · Bestätigung", body: "Dein Companion wartet auf deine Bestätigung" },
    needs_answer: { title: "Ramulus Companion · Frage", body: "Dein Companion hat eine Frage an dich" },
    completed: { title: "Ramulus Companion · Neuigkeit", body: "Dein Companion hat eine neue Nachricht gesendet" },
    failed: { title: "Ramulus Companion · Hinweis", body: "Dein Companion braucht deine Aufmerksamkeit" },
  },
  "pt-BR": {
    needs_approval: { title: "Ramulus Companion · Confirmação", body: "Seu Companion precisa da sua confirmação" },
    needs_answer: { title: "Ramulus Companion · Pergunta", body: "Seu Companion tem uma pergunta para você" },
    completed: { title: "Ramulus Companion · Novidade", body: "Seu Companion enviou uma atualização" },
    failed: { title: "Ramulus Companion · Alerta", body: "Seu Companion precisa da sua atenção" },
  },
  ru: {
    needs_approval: { title: "Ramulus Companion · Подтверждение", body: "Companion ждёт вашего подтверждения" },
    needs_answer: { title: "Ramulus Companion · Вопрос", body: "У Companion есть вопрос для вас" },
    completed: { title: "Ramulus Companion · Обновление", body: "Companion отправил новое сообщение" },
    failed: { title: "Ramulus Companion · Уведомление", body: "Companion требует вашего внимания" },
  },
};

export function buildRedactedCompanionPushPayload(
  eventKind: PushEventKind,
  input: {
    hostId: string;
    companionId: string;
    timestamp?: number | undefined;
    locale?: NotificationLocale | null | undefined;
    badge?: number | undefined;
  },
): RedactedPushPayload {
  const loc: NotificationLocale = input.locale && input.locale in COMPANION_PUSH_COPY ? input.locale : "en";
  const copy = COMPANION_PUSH_COPY[loc][eventKind];
  return RedactedPushPayload.parse({
    hostId: input.hostId,
    agentId: input.companionId,
    event: eventKind,
    title: copy.title,
    body: copy.body,
    deepLink: `ramulus://companion/${encodeURIComponent(input.hostId)}/${encodeURIComponent(input.companionId)}`,
    timestamp: Math.trunc(input.timestamp ?? Date.now()),
    ...(input.badge !== undefined ? { badge: Math.max(0, Math.min(9999, Math.trunc(input.badge))) } : {}),
    category: "companion",
    target: { kind: "companion", hostId: input.hostId, companionId: input.companionId },
  });
}

interface PushTokenRow {
  device_grant_id: string;
  platform: string;
  token: string;
  device_label: string | null;
  muted_events_json: string;
  locale: string | null;
  dnd_until: number | null;
  quiet_hours_json: string | null;
  updated_at: number;
}

const ALLOWED_PUSH_EVENTS: readonly PushEventKind[] = ["needs_approval", "needs_answer", "completed", "failed"];
const ALLOWED_NOTIFICATION_KINDS: readonly NotificationKind[] = [
  "agent.approval",
  "agent.question",
  "agent.completed",
  "agent.failed",
  "companion.message",
  "plan.failed",
  "host.alert",
];

function parseMutedFlags(raw: string): { mutedEvents: PushEventKind[]; mutedKinds: NotificationKind[] } {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return { mutedEvents: [], mutedKinds: [] };
    const mutedEvents = parsed.filter(
      (item): item is PushEventKind => typeof item === "string" && ALLOWED_PUSH_EVENTS.includes(item as PushEventKind),
    );
    const mutedKinds = parsed.filter(
      (item): item is NotificationKind =>
        typeof item === "string" && ALLOWED_NOTIFICATION_KINDS.includes(item as NotificationKind),
    );
    return { mutedEvents, mutedKinds };
  } catch {
    return { mutedEvents: [], mutedKinds: [] };
  }
}

function parseQuietHours(raw: string | null): QuietHoursSchedule | null {
  if (!raw) return null;
  try {
    const parsed = QuietHoursSchedule.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function parseLocale(raw: string | null): NotificationLocale | null {
  if (isLocale(raw)) return raw;
  return null;
}

function rowToStored(row: PushTokenRow): StoredPushToken | null {
  if (row.platform !== "ios" && row.platform !== "android") return null;
  const { mutedEvents, mutedKinds } = parseMutedFlags(row.muted_events_json);
  return {
    deviceGrantId: row.device_grant_id,
    platform: row.platform,
    token: row.token,
    deviceLabel: row.device_label,
    mutedEvents,
    mutedKinds,
    locale: parseLocale(row.locale),
    dndUntil: typeof row.dnd_until === "number" && Number.isFinite(row.dnd_until) ? row.dnd_until : null,
    quietHours: parseQuietHours(row.quiet_hours_json),
    updatedAt: row.updated_at,
  };
}

function targetFromAgentDeepLink(
  hostId: string,
  agentId: string,
  deepLink: string | null | undefined,
): NotificationPushTarget | null {
  if (!deepLink?.trim()) return { kind: "agent", hostId, agentId };
  const parsed = parseRamulusUri(deepLink);
  if (
    parsed?.kind !== "agent" ||
    parsed.agentId !== agentId ||
    (parsed.hostId !== undefined && parsed.hostId !== hostId)
  ) {
    return null;
  }
  return { kind: "agent", hostId, agentId };
}

function targetForNotification(record: NotificationRecord): NotificationPushTarget | null {
  if (!record.deepLink?.trim()) {
    return record.kind.startsWith("agent.") && record.agentId
      ? { kind: "agent", hostId: record.hostId, agentId: record.agentId }
      : null;
  }
  const parsed = parseRamulusUri(record.deepLink);
  if (parsed?.kind === "agent" && (!parsed.hostId || parsed.hostId === record.hostId)) {
    if (!record.agentId || record.agentId === parsed.agentId) {
      return { kind: "agent", hostId: record.hostId, agentId: parsed.agentId };
    }
  }
  return null;
}

function pushPriorityForEvent(eventKind: PushEventKind): "urgent" | "normal" {
  return eventKind === "needs_approval" || eventKind === "needs_answer" || eventKind === "failed" ? "urgent" : "normal";
}

export class PushNotificationService {
  private readonly db: Db;
  private readonly devices: DeviceAccess;
  private readonly getPushGatewayUrl: () => string | null;
  private readonly getGatewayAuthToken: () => string | null;
  private readonly resolveAgentWorkspaceId: (agentId: string) => string | null;
  private readonly canViewWorkspace: (grant: DeviceGrant, workspaceId: string) => boolean;
  private readonly isBrowserSessionActive: (sessionHash: string) => boolean;
  private readonly getUnreadBadgeCount: (() => number) | null;
  private readonly getHostNotificationPolicy: PushNotificationServiceOptions["getHostNotificationPolicy"];
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly requestTimeoutMs: number;
  private readonly debounceMs: number;
  private readonly activeStreams = new Map<string, number>();
  private readonly lastDispatchedAt = new Map<string, number>();

  constructor(options: PushNotificationServiceOptions) {
    this.db = options.db;
    this.devices = options.devices;
    this.getPushGatewayUrl = options.getPushGatewayUrl;
    this.getGatewayAuthToken =
      options.getGatewayAuthToken ?? (() => process.env.RAMULUS_PUSH_GATEWAY_TOKEN?.trim() || null);
    this.resolveAgentWorkspaceId = options.resolveAgentWorkspaceId;
    this.canViewWorkspace = options.canViewWorkspace;
    this.isBrowserSessionActive = options.isBrowserSessionActive ?? (() => true);
    this.getUnreadBadgeCount = options.getUnreadBadgeCount ?? null;
    this.getHostNotificationPolicy = options.getHostNotificationPolicy;
    this.fetchFn = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 5_000;
    this.debounceMs = options.debounceMs ?? 3_000;
  }

  noteStreamOpen(grantId: string): void {
    if (!grantId) return;
    this.activeStreams.set(grantId, (this.activeStreams.get(grantId) ?? 0) + 1);
  }

  noteStreamClosed(grantId: string): void {
    if (!grantId) return;
    const prev = this.activeStreams.get(grantId) ?? 0;
    if (prev <= 1) this.activeStreams.delete(grantId);
    else this.activeStreams.set(grantId, prev - 1);
  }

  hasActiveStream(grantId: string): boolean {
    return (this.activeStreams.get(grantId) ?? 0) > 0;
  }

  hasAnyActiveStream(): boolean {
    return this.activeStreams.size > 0;
  }

  registerToken(grantId: string, reg: PushTokenRegistration): StoredPushToken {
    const parsed = PushTokenRegistration.parse(reg);
    const updatedAt = Math.trunc(this.now());
    const mutedEvents = [...new Set(parsed.mutedEvents ?? [])];
    const mutedKinds = [...new Set(parsed.mutedKinds ?? [])];
    const storedMuted = [...new Set<string>([...mutedEvents, ...mutedKinds])];
    const deviceLabel = parsed.deviceLabel?.trim() || null;
    const locale = parsed.locale ?? null;
    const dndUntil = parsed.dndUntil ?? null;
    const quietHours = parsed.quietHours ?? null;
    this.db
      .stmt<[string, string, string, string | null, string, string | null, number | null, string | null, number]>(
        `INSERT INTO device_push_tokens (
           device_grant_id, platform, token, device_label, muted_events_json,
           locale, dnd_until, quiet_hours_json, updated_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(device_grant_id, token) DO UPDATE SET
           platform = excluded.platform,
           device_label = excluded.device_label,
           muted_events_json = excluded.muted_events_json,
           locale = COALESCE(excluded.locale, device_push_tokens.locale),
           dnd_until = excluded.dnd_until,
           quiet_hours_json = COALESCE(excluded.quiet_hours_json, device_push_tokens.quiet_hours_json),
           updated_at = excluded.updated_at`,
      )
      .run(
        grantId,
        parsed.platform,
        parsed.token,
        deviceLabel,
        JSON.stringify(storedMuted),
        locale,
        dndUntil,
        quietHours ? JSON.stringify(quietHours) : null,
        updatedAt,
      );
    return {
      deviceGrantId: grantId,
      platform: parsed.platform,
      token: parsed.token,
      deviceLabel,
      mutedEvents,
      mutedKinds,
      locale,
      dndUntil,
      quietHours,
      updatedAt,
    };
  }

  unregisterToken(grantId: string, token: string): boolean {
    const result = this.db
      .stmt<[string, string]>("DELETE FROM device_push_tokens WHERE device_grant_id = ? AND token = ?")
      .run(grantId, token.trim());
    return result.changes > 0;
  }

  removeTokensForGrant(grantId: string): number {
    return this.db.stmt<[string]>("DELETE FROM device_push_tokens WHERE device_grant_id = ?").run(grantId).changes;
  }

  listTokens(grantId?: string): StoredPushToken[] {
    const rows = grantId
      ? this.db
          .stmt<[string], PushTokenRow>(
            "SELECT device_grant_id, platform, token, device_label, muted_events_json, locale, dnd_until, quiet_hours_json, updated_at FROM device_push_tokens WHERE device_grant_id = ? ORDER BY updated_at DESC",
          )
          .all(grantId)
      : this.db
          .stmt<[], PushTokenRow>(
            "SELECT device_grant_id, platform, token, device_label, muted_events_json, locale, dnd_until, quiet_hours_json, updated_at FROM device_push_tokens ORDER BY updated_at DESC",
          )
          .all();
    return rows.map(rowToStored).filter((item): item is StoredPushToken => item !== null);
  }

  private isAuthorizedTarget(ownerId: string, workspaceId: string, now: number): boolean {
    if (ownerId === "local-operator") return true;
    if (ownerId.startsWith("browser:")) {
      return this.isBrowserSessionActive(ownerId.slice("browser:".length));
    }
    const grant = this.devices.liveGrant(ownerId, now);
    return Boolean(grant && this.canViewWorkspace(grant, workspaceId));
  }

  private isAuthorizedCompanionTarget(ownerId: string, now: number): boolean {
    if (ownerId === "local-operator") return true;
    if (ownerId.startsWith("browser:")) {
      return this.isBrowserSessionActive(ownerId.slice("browser:".length));
    }
    const grant = this.devices.liveGrant(ownerId, now);
    return Boolean(grant && grant.capabilities.includes("read"));
  }

  private isEntryMuted(entry: StoredPushToken, kind: NotificationKind | null, eventKind: PushEventKind): boolean {
    if (kind && entry.mutedKinds.includes(kind)) return true;
    // When mutedKinds is present for non-agent kinds (companion/plan), do not accidentally mute Companion/Plan
    // via an agent-scoped legacy mutedEvent like `completed` or `failed`.
    if (kind === "companion.message" || kind === "plan.failed") {
      if (entry.mutedKinds.length > 0) return false;
      // Legacy device that only sent mutedEvents (e.g. muted all 4 when notifications disabled):
      if (entry.mutedEvents.length >= 4) return true;
      return false;
    }
    return entry.mutedEvents.includes(eventKind);
  }

  private shouldSuppressForDnd(entry: StoredPushToken, eventKind: PushEventKind, now: number): boolean {
    const hostPolicy = this.getHostNotificationPolicy?.();
    const priority = pushPriorityForEvent(eventKind);
    if (
      isNotificationSuppressedByDnd({
        dndUntil: entry.dndUntil,
        quietHours: entry.quietHours,
        priority,
        nowMs: now,
      })
    ) {
      return true;
    }
    if (hostPolicy) {
      return isNotificationSuppressedByDnd({
        dndUntil: hostPolicy.dndUntil ?? null,
        quietHours: hostPolicy.quietHours ?? null,
        priority,
        nowMs: now,
      });
    }
    return false;
  }

  private checkDebounce(key: string, now: number): boolean {
    if (this.debounceMs <= 0) return false;
    const prev = this.lastDispatchedAt.get(key);
    if (prev !== undefined && now - prev < this.debounceMs) return true;
    this.lastDispatchedAt.set(key, now);
    if (this.lastDispatchedAt.size > 512) {
      const cutoff = now - this.debounceMs * 2;
      for (const [k, ts] of this.lastDispatchedAt) {
        if (ts < cutoff) this.lastDispatchedAt.delete(k);
      }
    }
    return false;
  }

  private async deliverToEntry(
    endpoint: string,
    headers: Record<string, string>,
    entry: StoredPushToken,
    payload: RedactedPushPayload,
    summary: PushDispatchResult,
  ): Promise<void> {
    summary.attempted += 1;
    try {
      const response = await this.fetchFn(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify({
          platform: entry.platform,
          token: entry.token,
          payload,
        }),
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
      let body: { delivered?: boolean; invalidToken?: boolean; status?: number } | null = null;
      try {
        body = (await response.json()) as { delivered?: boolean; invalidToken?: boolean; status?: number };
      } catch {
        body = null;
      }
      if (body?.invalidToken === true || response.status === 410 || body?.status === 410) {
        if (this.unregisterToken(entry.deviceGrantId, entry.token)) {
          summary.prunedTokens += 1;
        }
      }
      if (response.ok && body?.delivered !== false) {
        summary.delivered += 1;
      } else if (response.ok && body === null) {
        summary.delivered += 1;
      } else {
        summary.failed += 1;
      }
    } catch {
      summary.failed += 1;
    }
  }

  async dispatchCompanionEvent(
    eventKind: PushEventKind,
    input: { hostId: string; companionId: string },
  ): Promise<PushDispatchResult & { hasActiveSse: boolean }> {
    const summary: PushDispatchResult & { hasActiveSse: boolean } = {
      attempted: 0,
      delivered: 0,
      skippedActive: 0,
      skippedMuted: 0,
      skippedDnd: 0,
      skippedDebounced: 0,
      skippedUnauthorized: 0,
      prunedTokens: 0,
      failed: 0,
      hasActiveSse: this.hasAnyActiveStream(),
    };

    const gatewayUrl = this.getPushGatewayUrl();
    if (!gatewayUrl) return summary;

    const tokens = this.listTokens();
    if (tokens.length === 0) return summary;

    const now = this.now();
    if (this.checkDebounce(`companion:${input.companionId}:${eventKind}`, now)) {
      summary.skippedDebounced += tokens.length;
      return summary;
    }

    const endpoint = `${gatewayUrl.replace(/\/+$/, "")}/push/send`;
    const authToken = this.getGatewayAuthToken();
    const headers: Record<string, string> = {
      "content-type": "application/json",
      ...(authToken ? { authorization: `Bearer ${authToken}` } : {}),
    };
    const hostLocale = this.getHostNotificationPolicy?.()?.locale ?? resolveLocalePreference("system", undefined, "en");
    const badge = this.getUnreadBadgeCount ? this.getUnreadBadgeCount() : undefined;

    await Promise.all(
      tokens.map(async (entry) => {
        if (this.isEntryMuted(entry, "companion.message", eventKind)) {
          summary.skippedMuted += 1;
          return;
        }
        if (this.shouldSuppressForDnd(entry, eventKind, now)) {
          summary.skippedDnd += 1;
          return;
        }
        if (this.hasActiveStream(entry.deviceGrantId)) {
          summary.skippedActive += 1;
          return;
        }
        if (!this.isAuthorizedCompanionTarget(entry.deviceGrantId, now)) {
          summary.skippedUnauthorized += 1;
          return;
        }
        const payload = buildRedactedCompanionPushPayload(eventKind, {
          hostId: input.hostId,
          companionId: input.companionId,
          timestamp: now,
          locale: entry.locale ?? hostLocale,
          ...(badge !== undefined ? { badge } : {}),
        });
        await this.deliverToEntry(endpoint, headers, entry, payload, summary);
      }),
    );

    return summary;
  }

  async dispatchAgentEvent(
    eventKind: PushEventKind,
    input: {
      hostId: string;
      agentId: string;
      agentTitle?: string | undefined;
      workspaceId?: string | undefined;
      deepLink?: string | null | undefined;
      target?: NotificationPushTarget | null | undefined;
      notificationKind?: NotificationKind | undefined;
    },
  ): Promise<PushDispatchResult> {
    const summary: PushDispatchResult = {
      attempted: 0,
      delivered: 0,
      skippedActive: 0,
      skippedMuted: 0,
      skippedDnd: 0,
      skippedDebounced: 0,
      skippedUnauthorized: 0,
      prunedTokens: 0,
      failed: 0,
    };

    const gatewayUrl = this.getPushGatewayUrl();
    if (!gatewayUrl) return summary;

    const workspaceId = input.workspaceId ?? this.resolveAgentWorkspaceId(input.agentId);
    if (!workspaceId) return summary;

    const tokens = this.listTokens();
    if (tokens.length === 0) return summary;

    const now = this.now();
    if (this.checkDebounce(`agent:${input.agentId}:${eventKind}`, now)) {
      summary.skippedDebounced += tokens.length;
      return summary;
    }

    const endpoint = `${gatewayUrl.replace(/\/+$/, "")}/push/send`;
    const authToken = this.getGatewayAuthToken();
    const headers: Record<string, string> = {
      "content-type": "application/json",
      ...(authToken ? { authorization: `Bearer ${authToken}` } : {}),
    };
    const hostLocale = this.getHostNotificationPolicy?.()?.locale ?? resolveLocalePreference("system", undefined, "en");
    const badge = this.getUnreadBadgeCount ? this.getUnreadBadgeCount() : undefined;
    const notifKind: NotificationKind =
      input.notificationKind ??
      (eventKind === "needs_approval"
        ? "agent.approval"
        : eventKind === "needs_answer"
          ? "agent.question"
          : eventKind === "failed"
            ? "agent.failed"
            : "agent.completed");

    await Promise.all(
      tokens.map(async (entry) => {
        if (this.isEntryMuted(entry, notifKind, eventKind)) {
          summary.skippedMuted += 1;
          return;
        }
        if (this.shouldSuppressForDnd(entry, eventKind, now)) {
          summary.skippedDnd += 1;
          return;
        }
        if (this.hasActiveStream(entry.deviceGrantId)) {
          summary.skippedActive += 1;
          return;
        }
        if (!this.isAuthorizedTarget(entry.deviceGrantId, workspaceId, now)) {
          summary.skippedUnauthorized += 1;
          return;
        }
        const payload = buildRedactedPushPayload(eventKind, {
          hostId: input.hostId,
          agentId: input.agentId,
          agentTitle: input.agentTitle,
          deepLink: input.deepLink,
          target:
            input.target === undefined
              ? targetFromAgentDeepLink(input.hostId, input.agentId, input.deepLink)
              : input.target,
          timestamp: now,
          locale: entry.locale ?? hostLocale,
          ...(badge !== undefined ? { badge } : {}),
        });
        await this.deliverToEntry(endpoint, headers, entry, payload, summary);
      }),
    );

    return summary;
  }

  async dispatchPlanFailed(input: {
    hostId: string;
    scheduleId: string;
    workspaceId?: string | null | undefined;
    agentId?: string | null | undefined;
  }): Promise<PushDispatchResult> {
    const summary: PushDispatchResult = {
      attempted: 0,
      delivered: 0,
      skippedActive: 0,
      skippedMuted: 0,
      skippedDnd: 0,
      skippedDebounced: 0,
      skippedUnauthorized: 0,
      prunedTokens: 0,
      failed: 0,
    };

    const gatewayUrl = this.getPushGatewayUrl();
    if (!gatewayUrl) return summary;

    const tokens = this.listTokens();
    if (tokens.length === 0) return summary;

    const now = this.now();
    if (this.checkDebounce(`plan:${input.scheduleId}:failed`, now)) {
      summary.skippedDebounced += tokens.length;
      return summary;
    }

    const endpoint = `${gatewayUrl.replace(/\/+$/, "")}/push/send`;
    const authToken = this.getGatewayAuthToken();
    const headers: Record<string, string> = {
      "content-type": "application/json",
      ...(authToken ? { authorization: `Bearer ${authToken}` } : {}),
    };
    const hostLocale = this.getHostNotificationPolicy?.()?.locale ?? resolveLocalePreference("system", undefined, "en");
    const badge = this.getUnreadBadgeCount ? this.getUnreadBadgeCount() : undefined;

    await Promise.all(
      tokens.map(async (entry) => {
        if (this.isEntryMuted(entry, "plan.failed", "failed")) {
          summary.skippedMuted += 1;
          return;
        }
        if (this.shouldSuppressForDnd(entry, "failed", now)) {
          summary.skippedDnd += 1;
          return;
        }
        if (this.hasActiveStream(entry.deviceGrantId)) {
          summary.skippedActive += 1;
          return;
        }
        const authorized = input.workspaceId
          ? this.isAuthorizedTarget(entry.deviceGrantId, input.workspaceId, now)
          : this.isAuthorizedCompanionTarget(entry.deviceGrantId, now);
        if (!authorized) {
          summary.skippedUnauthorized += 1;
          return;
        }
        const payload = buildRedactedPlanPushPayload({
          hostId: input.hostId,
          scheduleId: input.scheduleId,
          agentId: input.agentId,
          timestamp: now,
          locale: entry.locale ?? hostLocale,
          ...(badge !== undefined ? { badge } : {}),
        });
        await this.deliverToEntry(endpoint, headers, entry, payload, summary);
      }),
    );

    return summary;
  }

  /**
   * Unified entry point routing any authoritative Host `NotificationRecord`
   * to eligible paired mobile push tokens with consistent redaction, scoping, DND, and mute rules.
   */
  async dispatchNotification(
    record: NotificationRecord,
    opts?: { hasChoices?: boolean | undefined },
  ): Promise<PushDispatchResult> {
    if (record.kind === "companion.message" && record.companionId) {
      const eventKind: PushEventKind = opts?.hasChoices ? "needs_answer" : "completed";
      return this.dispatchCompanionEvent(eventKind, {
        hostId: record.hostId,
        companionId: record.companionId,
      });
    }
    if (record.kind === "plan.failed" && record.scheduleId) {
      return this.dispatchPlanFailed({
        hostId: record.hostId,
        scheduleId: record.scheduleId,
        workspaceId: record.workspaceId,
        agentId: record.agentId,
      });
    }
    const eventKind = notificationKindToPushEvent(record.kind, opts);
    if (!eventKind) {
      return {
        attempted: 0,
        delivered: 0,
        skippedActive: 0,
        skippedMuted: 0,
        skippedDnd: 0,
        skippedDebounced: 0,
        skippedUnauthorized: 0,
        prunedTokens: 0,
        failed: 0,
      };
    }
    const targetId = record.agentId ?? record.id;
    return this.dispatchAgentEvent(eventKind, {
      hostId: record.hostId,
      agentId: targetId,
      ...(record.workspaceId ? { workspaceId: record.workspaceId } : {}),
      deepLink: record.deepLink,
      target: targetForNotification(record),
      notificationKind: record.kind,
    });
  }
}
