import type {
  Task,
  Meta,
  Repo,
  SessionSummary,
  ChatSettings,
  EffortLevel,
  App,
  AppGitSettings,
  AppRetry,
  SlashCommandsItemDto,
  ModelChoice,
  RoleSpec,
  CustomRoleDef,
  RoleBundle,
  TunnelEntry,
  TunnelProvider,
  TunnelProviderStatus,
  TunnelInstallResult,
  TunnelAutoStart,
  UsageSnapshot,
  GateStatus,
} from "./types";
import type { ShareView, ShareGrants, ShareGit } from "../shareStore";
import type { PushSubscriptionJSON } from "../webPush";
import type {
  Workflow,
  SchedulerSettings,
  CronSchedule,
  StageInput,
} from "../workflowStore";
import type { SchedulerStatus } from "../scheduler";
import type { GateStatsReport } from "../gateStats";
import type { LessonSuggestion } from "../lessons";
import type { ActivePipelineRun } from "../pipelineEngine";


/** Mirrors libs/confidenceConfig's ConfidenceGateConfig. */
export interface ConfidenceSettings {
  enabled: boolean;
  threshold: number;
  /** Also hold worktree-mode runs; off, they only record their score. */
  holdWorktree: boolean;
}

/** Mirrors libs/budget's BudgetConfig, plus today's estimated spend. */
export interface BudgetSettings {
  taskUsd: number | null;
  dailyUsd: number | null;
  spentTodayUsd: number;
}

export type ReqOpts = { signal?: AbortSignal };

/** Every role write answers with the fresh registry, so callers never refetch. */
export type RolesResponse = { roles: RoleSpec[]; custom: CustomRoleDef[] };

/** `ProfileStore` narrowed to the fields the Settings card actually reads. */
export type ProfileStoreView = {
  refreshedAt: string;
  profiles: Record<
    string,
    {
      summarySource?: "heuristic" | "llm";
      /** When the LLM summary was last produced or confirmed. */
      enrichedAt?: string | null;
    }
  >;
};

export type ProfileRefreshResult = ProfileStoreView;

export type CustomRoleInput = {
  name: string;
  mutating: boolean;
  description?: string;
  /** Additive denies; the server merges the base deny-list on top. */
  disallowedTools?: string[];
  playbook?: string | null;
};

/**
 * The message a failed response should show a human.
 *
 * Every bridge route answers errors as `{ "error": "..." }` (see
 * `libs/validate.ts` `badRequest` and `libs/errorResponse.ts`), and callers
 * pipe `(e as Error).message` straight into a toast. Throwing the raw
 * `${status} ${body}` therefore put `409 {"error":"\"planner\" is reserved by a
 * built-in role"}` on screen — the status code and the JSON wrapper are noise
 * the operator has to read past to find the sentence written for them.
 *
 * The status is kept only when there is no message to show instead, so a 502
 * from a proxy or an empty body still says something.
 */
export function httpErrorMessage(status: number, body: string): string {
  const text = body.trim();
  if (text) {
    try {
      const parsed = JSON.parse(text) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const o = parsed as { error?: unknown; reason?: unknown; hint?: unknown };
        const parts = [o.error, o.hint].filter(
          (v): v is string => typeof v === "string" && v.trim().length > 0,
        );
        if (parts.length > 0) return parts.join(" — ");
        if (typeof o.reason === "string" && o.reason.trim()) return o.reason.trim();
      }
    } catch {
      // Not JSON — an HTML error page or a proxy string. Fall through.
    }
    if (!text.startsWith("<")) return `${status} ${text}`;
  }
  return `HTTP ${status}`;
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(`/api${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
  });
  if (!r.ok) throw new Error(httpErrorMessage(r.status, await r.text()));
  return r.json() as Promise<T>;
}

export const api = {
  repos: () => req<Repo[]>("/repos"),
  models: (opts?: ReqOpts) =>
    req<{ models: ModelChoice[] }>("/models", { signal: opts?.signal }),
  roles: (opts?: ReqOpts) =>
    req<RolesResponse>("/bridge/roles", { signal: opts?.signal }),
  createRole: (body: CustomRoleInput) =>
    req<RolesResponse & { role: CustomRoleDef }>("/bridge/roles", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateRole: (name: string, patch: Omit<Partial<CustomRoleInput>, "name">) =>
    req<RolesResponse & { role: CustomRoleDef }>("/bridge/roles", {
      method: "PATCH",
      body: JSON.stringify({ ...patch, name }),
    }),
  deleteRole: (name: string) =>
    req<RolesResponse & { ok: true }>(`/bridge/roles?name=${encodeURIComponent(name)}`, {
      method: "DELETE",
    }),
  exportRoles: (opts?: ReqOpts) =>
    req<RoleBundle>("/bridge/roles/bundle", { signal: opts?.signal }),
  importRoles: (bundle: unknown, mode: "merge" | "replace" = "merge") =>
    req<RolesResponse & { imported: number; replaced: number; skipped: number }>(
      "/bridge/roles/bundle",
      { method: "POST", body: JSON.stringify({ bundle, mode }) },
    ),
  tasks: () => req<Task[]>("/tasks"),
  createTask: (body: {
    title?: string;
    body: string;
    app?: string | null;
    effort?: EffortLevel | null;
    /** Task-level `--model` pin; omit or null for the CLI default. */
    model?: string | null;
    /** "manual" parks the task in TODO instead of spawning a coordinator. */
    dispatch?: "immediate" | "manual";
    /** ISO time; implies dispatch "manual". */
    scheduledAt?: string | null;
  }) => req<Task>("/tasks", { method: "POST", body: JSON.stringify(body) }),
  /** Start a task that is waiting in TODO (or was just dragged to DOING). */
  dispatchTask: (id: string) =>
    req<{ action: "spawned"; sessionId: string }>(`/tasks/${id}/dispatch`, { method: "POST" }),
  updateTask: (id: string, patch: Partial<Task>) =>
    req<Task>(`/tasks/${id}`, { method: "PATCH", body: JSON.stringify(patch) }),
  deleteTask: (id: string) =>
    req<{ ok: true; sessionsDeleted: number; sessionsFailed: number }>(
      `/tasks/${id}`,
      { method: "DELETE" },
    ),
  meta: (id: string) => req<Meta>(`/tasks/${id}/meta`),
  allMeta: () => req<Record<string, Meta>>("/tasks/meta"),
  summary: (id: string) => req<{ summary: string; gateStatus?: GateStatus }>(`/tasks/${id}/summary`),
  runPrompt: (taskId: string, sessionId: string) =>
    req<{ prompt: string }>(`/tasks/${taskId}/runs/${sessionId}/prompt`),
  continueTask: (id: string) =>
    req<{ action: "resumed" | "spawned"; sessionId?: string }>(`/tasks/${id}/continue`, { method: "POST" }),
  tail: (sessionId: string, repo: string, since: number) =>
    req<{ lines: unknown[]; offset: number; lineOffsets: number[] }>(
      `/sessions/${sessionId}/tail?repo=${encodeURIComponent(repo)}&since=${since}`,
    ),
  tailBefore: (sessionId: string, repo: string, beforeOffset: number) =>
    req<{ lines: unknown[]; fromOffset: number; beforeOffset: number; lineOffsets: number[] }>(
      `/sessions/${sessionId}/tail?repo=${encodeURIComponent(repo)}&before=${beforeOffset}`,
    ),
  allSessions: () => req<SessionSummary[]>("/sessions/all"),
  usage: (force = false) => req<UsageSnapshot>(force ? "/usage?force=1" : "/usage"),
  gateStats: (days = 30) => req<GateStatsReport>(`/bridge/gate-stats?days=${days}`),
  sandboxSupport: () =>
    req<{ available: boolean; platform: string; missing: string[]; defaultDomains: string[] }>("/bridge/sandbox"),
  lessons: () =>
    req<{ suggestions: LessonSuggestion[]; accepted: Array<{ app: string; rules: string[] }> }>("/lessons"),
  decideLesson: (body: { id: string; action: "accept" | "dismiss"; rule?: string } | { action: "remove"; app: string; rule: string }) =>
    req<unknown>("/lessons", { method: "POST", body: JSON.stringify(body) }),
  sendMessage: (
    sessionId: string,
    body: { message: string; repo: string; settings?: ChatSettings },
  ) =>
    req<{
      sessionId: string;
      queued?: boolean;
      position?: number;
    }>(`/sessions/${sessionId}/message`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  killSession: (sessionId: string) =>
    req<{ sessionId: string; action: "killed"; parkedIn: string | null }>(
      `/sessions/${sessionId}/kill`,
      { method: "POST" },
    ),
  killRun: (taskId: string, sessionId: string) =>
    req<{ sessionId: string; action: "killed"; parkedIn: string | null }>(
      `/tasks/${taskId}/runs/${sessionId}/kill`,
      { method: "POST" },
    ),
  respondPermission: (
    sessionId: string,
    requestId: string,
    body: { decision: "allow" | "deny"; reason?: string },
  ) =>
    req<{ ok: true }>(
      `/sessions/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(requestId)}`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  files: (repo: string, query: string) =>
    req<Array<{ rel: string; path: string }>>(
      `/repos/${encodeURIComponent(repo)}/files?q=${encodeURIComponent(query)}`,
    ),
  repoSlashCommands: (name: string, opts?: ReqOpts) =>
    req<{ items: SlashCommandsItemDto[] }>(
      `/repos/${encodeURIComponent(name)}/slash-commands`,
      { signal: opts?.signal },
    ),
  uploadFile: async (sessionId: string, file: File) => {
    const fd = new FormData();
    fd.append("file", file);
    const r = await fetch(`/api/sessions/${sessionId}/upload`, { method: "POST", body: fd });
    if (!r.ok) throw new Error(httpErrorMessage(r.status, await r.text()));
    return r.json() as Promise<{ path: string; name: string; size: number }>;
  },
  uploadFileWithProgress: (
    sessionId: string,
    file: File,
    onProgress: (fraction: number) => void,
  ): Promise<{ path: string; name: string; size: number }> => {
    return new Promise((resolveP, rejectP) => {
      const fd = new FormData();
      fd.append("file", file);
      const xhr = new XMLHttpRequest();
      xhr.open("POST", `/api/sessions/${sessionId}/upload`);
      xhr.upload.addEventListener("progress", (ev) => {
        if (!ev.lengthComputable) return;
        onProgress(Math.min(1, ev.loaded / ev.total));
      });
      xhr.addEventListener("load", () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          try { resolveP(JSON.parse(xhr.responseText)); }
          catch (e) { rejectP(e); }
        } else {
          rejectP(
            new Error(httpErrorMessage(xhr.status, xhr.responseText || xhr.statusText)),
          );
        }
      });
      xhr.addEventListener("error", () => rejectP(new Error("network error")));
      xhr.addEventListener("abort", () => rejectP(new Error("aborted")));
      xhr.send(fd);
    });
  },
  rewind: (
    sessionId: string,
    body: { repo: string; uuid: string; inclusive?: boolean },
  ) =>
    req<{ ok: true; kept: number; dropped: number }>(
      `/sessions/${sessionId}/rewind`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  clearTask: (id: string) =>
    req<{ action: "spawned"; sessionId: string }>(
      `/tasks/${id}/clear`,
      { method: "POST" },
    ),
  deleteSession: (sessionId: string, repo?: string) =>
    req<{ ok: true; fileRemoved: string | null; unlinkedFromTasks: string[] }>(
      repo
        ? `/sessions/${sessionId}?repo=${encodeURIComponent(repo)}`
        : `/sessions/${sessionId}`,
      { method: "DELETE" },
    ),
  createSession: (body: { repo: string; prompt: string; settings?: ChatSettings }) =>
    req<{ sessionId: string; repo: string; cwd: string }>(
      "/sessions",
      { method: "POST", body: JSON.stringify(body) },
    ),
  apps: () => req<App[]>("/apps"),
  addApp: (body: { name: string; path: string; description?: string; preset?: "recommended" }) =>
    req<App>("/apps", { method: "POST", body: JSON.stringify(body) }),
  removeApp: (name: string) =>
    req<{ ok: true }>(`/apps/${encodeURIComponent(name)}`, { method: "DELETE" }),
  updateApp: (
    name: string,
    patch: {
      name?: string;
      description?: string;
      git?: Partial<AppGitSettings>;
      retry?: Partial<Record<keyof AppRetry, number | null>>;
      quality?: { contract?: "off" | "warn" | "block" };
      sandbox?: { enabled?: boolean; allowedDomains?: string[]; allowLocalBinding?: boolean } | null;
      /** Key: base role name or "*". Value: a model, or null to clear the pin. */
      roleModels?: Record<string, string | null>;
    },
  ) =>
    req<App & { migratedTasks?: number }>(`/apps/${encodeURIComponent(name)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  autoDetectApps: () =>
    req<{
      added: App[];
      skipped: Array<{ name: string; reason: "already-registered" | "not-a-repo" }>;
    }>("/apps/auto-detect", { method: "POST" }),
  bulkAddApps: (
    apps: Array<{ name: string; path: string; description?: string; preset?: "recommended" }>,
  ) =>
    req<{
      added: App[];
      failed: Array<{
        ok: false;
        name: string;
        reason:
          | "invalid-name"
          | "missing-path"
          | "duplicate-name"
          | "invalid-input"
          | "write-failed";
        detail?: string;
      }>;
    }>("/apps/bulk", { method: "POST", body: JSON.stringify({ apps }) }),
  scanRoots: () =>
    req<{ roots: string[]; defaultRoot: string }>("/detect/scan-roots"),
  updateScanRoots: (roots: string[]) =>
    req<{ roots: string[]; defaultRoot: string }>("/detect/scan-roots", {
      method: "PUT",
      body: JSON.stringify({ roots }),
    }),
  runDiff: (taskId: string, sessionId: string, opts?: ReqOpts) =>
    req<{ kind: "worktree" | "live"; cwd: string; diff: string; truncated?: boolean }>(
      `/tasks/${taskId}/runs/${sessionId}/diff`,
      { signal: opts?.signal },
    ),
  commitRun: (
    taskId: string,
    sessionId: string,
    body: { message: string; push?: boolean },
  ) =>
    req<{ ok: boolean; message: string; error?: string; cwd: string }>(
      `/tasks/${taskId}/runs/${sessionId}/commit`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  suggestCommit: (
    taskId: string,
    sessionId: string,
    opts?: ReqOpts & { heuristic?: boolean },
  ) =>
    req<{
      message: string;
      fileCount: number;
      cwd: string;
      source: "llm" | "heuristic";
    }>(
      `/tasks/${taskId}/runs/${sessionId}/commit/suggest${opts?.heuristic ? "?heuristic=1" : ""}`,
      { method: "POST", signal: opts?.signal },
    ),

  appStatus: (name: string, opts?: ReqOpts) =>
    req<{
      cwd: string;
      branch: string | null;
      upstream: string | null;
      ahead: number;
      behind: number;
      head: string | null;
      counts: { modified: number; added: number; deleted: number; renamed: number; untracked: number };
      clean: boolean;
    }>(`/apps/${encodeURIComponent(name)}/status`, { signal: opts?.signal }),
  appLog: (name: string, limit?: number, opts?: ReqOpts) =>
    req<{
      cwd: string;
      commits: Array<{ sha: string; shortSha: string; author: string; email: string; at: number; subject: string }>;
    }>(
      `/apps/${encodeURIComponent(name)}/log${limit ? `?limit=${limit}` : ""}`,
      { signal: opts?.signal },
    ),
  appDiff: (name: string, opts?: ReqOpts) =>
    req<{ kind: "live"; cwd: string; diff: string; truncated?: boolean }>(
      `/apps/${encodeURIComponent(name)}/diff`,
      { signal: opts?.signal },
    ),
  appCommit: (name: string, body: { message: string; push?: boolean }) =>
    req<{ ok: boolean; message: string; error?: string; cwd: string }>(
      `/apps/${encodeURIComponent(name)}/commit`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  appSuggestCommit: (
    name: string,
    opts?: ReqOpts & { heuristic?: boolean },
  ) =>
    req<{
      message: string;
      fileCount: number;
      cwd: string;
      source: "llm" | "heuristic";
    }>(
      `/apps/${encodeURIComponent(name)}/commit/suggest${opts?.heuristic ? "?heuristic=1" : ""}`,
      { method: "POST", signal: opts?.signal },
    ),
  appExec: (name: string, command: string) =>
    req<{
      cwd: string;
      command: string;
      stdout: string;
      stderr: string;
      exitCode: number | null;
      signal: string | null;
      durationMs: number;
      truncated?: boolean;
      timedOut?: boolean;
    }>(`/apps/${encodeURIComponent(name)}/exec`, {
      method: "POST",
      body: JSON.stringify({ command }),
    }),
  taskUsage: (taskId: string, opts?: ReqOpts) =>
    req<{
      taskId: string;
      total: {
        inputTokens: number;
        outputTokens: number;
        cacheCreationTokens: number;
        cacheReadTokens: number;
        turns: number;
      };
      runs: Array<{
        sessionId: string;
        role: string;
        repo: string;
        inputTokens: number;
        outputTokens: number;
        cacheCreationTokens: number;
        cacheReadTokens: number;
        turns: number;
      }>;
    }>(`/tasks/${taskId}/usage`, { signal: opts?.signal }),
  telegramTest: () =>
    req<{ ok: true } | { ok: false; reason: string }>(`/telegram/test`, { method: "POST" })
      .catch((e: Error) => {
        const m = /^503 (.+)$/.exec(e.message);
        if (m) {
          try { return JSON.parse(m[1]) as { ok: false; reason: string }; }
          catch { return { ok: false, reason: e.message }; }
        }
        return { ok: false, reason: e.message };
      }),
  tunnels: (opts?: ReqOpts) =>
    req<{ tunnels: TunnelEntry[] }>(`/tunnels`, { signal: opts?.signal }),
  startTunnel: (body: {
    port: number;
    provider: TunnelProvider;
    label?: string;
    subdomain?: string;
  }) =>
    req<{ tunnel: TunnelEntry }>(`/tunnels`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  stopTunnel: (id: string, purge = false) =>
    req<{ ok: true }>(
      `/tunnels/${encodeURIComponent(id)}${purge ? "?purge=1" : ""}`,
      { method: "DELETE" },
    ),
  tunnelProviders: (opts?: ReqOpts) =>
    req<{ providers: TunnelProviderStatus[] }>(`/tunnels/providers`, { signal: opts?.signal }),
  installTunnelProvider: (provider: "ngrok" | "cloudflared") =>
    req<TunnelInstallResult>(
      `/tunnels/providers/${encodeURIComponent(provider)}/install`,
      { method: "POST" },
    ),
  setNgrokAuthtoken: (authtoken: string) =>
    req<{ providers: TunnelProviderStatus[] }>(
      `/tunnels/providers/ngrok/authtoken`,
      { method: "PUT", body: JSON.stringify({ authtoken }) },
    ),
  tunnelAutoStart: (opts?: ReqOpts) =>
    req<TunnelAutoStart>(`/tunnels/settings`, { signal: opts?.signal }),
  updateTunnelAutoStart: (patch: TunnelAutoStart) =>
    req<TunnelAutoStart>(`/tunnels/settings`, {
      method: "PUT",
      body: JSON.stringify(patch),
    }),
  bridgeSettings: (opts?: ReqOpts) =>
    req<{ publicUrl: string }>(`/bridge/settings`, { signal: opts?.signal }),
  updateBridgeSettings: (patch: { publicUrl?: string }) =>
    req<{ publicUrl: string }>(`/bridge/settings`, {
      method: "PUT",
      body: JSON.stringify(patch),
    }),
  telegramSettings: (opts?: ReqOpts) =>
    req<{
      botToken: string;
      botTokenSet: boolean;
      chatId: string;
      forwardChat: "off" | "coordinator-only" | "all";
      forwardChatMinChars: number;
      notificationLevel: "minimal" | "normal" | "verbose";
      forwardChatFilter: "important-only" | "all";
    }>(`/telegram/settings`, { signal: opts?.signal }),
  updateTelegramSettings: (patch: {
    botToken?: string;
    chatId?: string;
    forwardChat?: "off" | "coordinator-only" | "all";
    forwardChatMinChars?: number;
    notificationLevel?: "minimal" | "normal" | "verbose";
    forwardChatFilter?: "important-only" | "all";
  }) =>
    req<{
      botToken: string;
      botTokenSet: boolean;
      chatId: string;
      forwardChat: "off" | "coordinator-only" | "all";
      forwardChatMinChars: number;
      notificationLevel: "minimal" | "normal" | "verbose";
      forwardChatFilter: "important-only" | "all";
    }>(`/telegram/settings`, { method: "PUT", body: JSON.stringify(patch) }),
  telegramUserSettings: (opts?: ReqOpts) =>
    req<{
      apiId: number;
      apiHash: string;
      apiHashSet: boolean;
      session: string;
      sessionSet: boolean;
      targetChatId: string;
    }>(`/telegram/user/settings`, { signal: opts?.signal }),
  updateTelegramUserSettings: (
    patch: { apiId?: number; apiHash?: string; session?: string; targetChatId?: string },
  ) =>
    req<{
      apiId: number;
      apiHash: string;
      apiHashSet: boolean;
      session: string;
      sessionSet: boolean;
      targetChatId: string;
    }>(`/telegram/user/settings`, {
      method: "PUT",
      body: JSON.stringify(patch),
    }),
  clearTelegramUserSettings: () =>
    req<{ ok: true }>(`/telegram/user/settings`, { method: "DELETE" }),
  telegramUserTest: (): Promise<
    | { ok: true; me: { id: string; username: string; firstName: string; phone: string } }
    | { ok: false; reason: string }
  > =>
    req<
      | { ok: true; me: { id: string; username: string; firstName: string; phone: string } }
      | { ok: false; reason: string }
    >(`/telegram/user/test`, { method: "POST" })
      .catch((e: Error): { ok: false; reason: string } => {
        const m = /^503 (.+)$/.exec(e.message);
        if (m) {
          try { return JSON.parse(m[1]) as { ok: false; reason: string }; }
          catch { return { ok: false, reason: e.message }; }
        }
        return { ok: false, reason: e.message };
      }),
  detectSettings: (opts?: ReqOpts) =>
    req<{ source: "auto" | "llm" | "heuristic" }>(`/detect/settings`, { signal: opts?.signal }),
  updateDetectSettings: (patch: { source: "auto" | "llm" | "heuristic" }) =>
    req<{ source: "auto" | "llm" | "heuristic" }>(`/detect/settings`, {
      method: "PUT",
      body: JSON.stringify(patch),
    }),
  profileSettings: (opts?: ReqOpts) =>
    req<{ source: "heuristic" | "llm" }>(`/profiles/settings`, { signal: opts?.signal }),
  updateProfileSettings: (patch: { source: "heuristic" | "llm" }) =>
    req<{ source: "heuristic" | "llm" }>(`/profiles/settings`, {
      method: "PUT",
      body: JSON.stringify(patch),
    }),
  /**
   * Rebuild every repo profile now. Answers only when the whole pass is done:
   * in `llm` mode the server budgets 5 minutes for enrichment plus up to a 60s
   * CLI timeout on the last repo, so this deliberately carries no
   * `AbortSignal` — the caller owns the busy state instead.
   */
  /**
   * Reads the cached store. Note the server re-runs the heuristic scan here if
   * the store is past its TTL — this is the same call the scope detector makes,
   * so it is not an extra side effect, just a visible one.
   */
  profiles: (opts?: ReqOpts) =>
    req<ProfileStoreView>("/repos/profiles", { signal: opts?.signal }),
  refreshProfiles: () =>
    req<ProfileRefreshResult>(`/repos/profiles/refresh`, {
      method: "POST",
      body: JSON.stringify({}),
    }),
  planGateSettings: (opts?: ReqOpts) =>
    req<{ operatorEnabled: boolean; maxClarifyRounds: number }>(`/settings/plan-gate`, {
      signal: opts?.signal,
    }),
  updatePlanGateSettings: (patch: { operatorEnabled?: boolean; maxClarifyRounds?: number }) =>
    req<{ operatorEnabled: boolean; maxClarifyRounds: number }>(`/settings/plan-gate`, {
      method: "PUT",
      body: JSON.stringify(patch),
    }),
  taskPresence: (id: string, opts?: ReqOpts) =>
    req<{ active: Array<{ id: string; label: string; kind: "operator" | "guest" }> }>(
      `/tasks/${id}/presence`,
      { signal: opts?.signal },
    ),
  pingPresence: (id: string, label?: string) =>
    req<{ active: Array<{ id: string; label: string; kind: "operator" | "guest" }> }>(
      `/tasks/${id}/presence`,
      { method: "POST", body: JSON.stringify({ label: label ?? "" }) },
    ),
  taskPreview: (id: string, opts?: ReqOpts) =>
    req<{ app: string | null; url: string | null }>(`/tasks/${id}/preview`, { signal: opts?.signal }),
  updateTaskPreview: (id: string, url: string) =>
    req<{ app: string | null; url: string | null }>(`/tasks/${id}/preview`, {
      method: "PUT",
      body: JSON.stringify({ url }),
    }),
  reviewRunConfidence: (taskId: string, sessionId: string, action: "ship" | "dismiss") =>
    req<{ ok: boolean; action: string; push: { ok: boolean; message: string; error: string | null } | null }>(
      `/tasks/${taskId}/runs/${sessionId}/confidence/review`,
      { method: "POST", body: JSON.stringify({ action }) },
    ),
  confidenceSettings: (opts?: ReqOpts) =>
    req<ConfidenceSettings>(`/settings/confidence`, { signal: opts?.signal }),
  updateConfidenceSettings: (patch: Partial<ConfidenceSettings>) =>
    req<ConfidenceSettings>(`/settings/confidence`, {
      method: "PUT",
      body: JSON.stringify(patch),
    }),
  budgetSettings: (opts?: ReqOpts) =>
    req<BudgetSettings>(`/settings/budget`, { signal: opts?.signal }),
  updateBudgetSettings: (patch: { taskUsd?: number | null; dailyUsd?: number | null }) =>
    req<BudgetSettings>(`/settings/budget`, {
      method: "PUT",
      body: JSON.stringify(patch),
    }),
  autoQueueSettings: (opts?: ReqOpts) =>
    req<{ enabled: boolean; maxConcurrent: number }>(`/settings/auto-queue`, { signal: opts?.signal }),
  updateAutoQueueSettings: (patch: { enabled?: boolean; maxConcurrent?: number }) =>
    req<{ enabled: boolean; maxConcurrent: number }>(`/settings/auto-queue`, {
      method: "PUT",
      body: JSON.stringify(patch),
    }),
  appTree: (appRouteKey: string, dir = "", opts?: ReqOpts) =>
    req<{
      rel: string;
      entries: Array<{ name: string; type: "dir" | "file" | "other" }>;
      truncated?: boolean;
    }>(
      `/apps/${encodeURIComponent(appRouteKey)}/tree${
        dir ? `?dir=${encodeURIComponent(dir)}` : ""
      }`,
      { signal: opts?.signal },
    ),
  repoFile: (repo: string, filePath: string, opts?: ReqOpts) =>
    req<{
      path: string;
      content: string;
      size?: number;
      truncated?: boolean;
    }>(
      `/repos/${encodeURIComponent(repo)}/file?path=${encodeURIComponent(filePath)}`,
      { signal: opts?.signal },
    ),
  appFile: (appRouteKey: string, filePath: string, opts?: ReqOpts) =>
    req<{
      path: string;
      content: string;
      size?: number;
      truncated?: boolean;
    }>(
      `/apps/${encodeURIComponent(appRouteKey)}/file?path=${encodeURIComponent(filePath)}`,
      { signal: opts?.signal },
    ),
  scanApp: (name: string) =>
    req<{
      ok: true;
      app: App;
      scanned: boolean;
      description: string;
      reason?: string;
    }>(`/apps/${encodeURIComponent(name)}/scan`, { method: "POST" }),
  authDevices: (opts?: ReqOpts) =>
    req<{
      currentDeviceId: string | null;
      devices: Array<{
        id: string;
        label: string | null;
        createdAt: string;
        lastSeenAt: string;
        expiresAt: string;
        isCurrent: boolean;
      }>;
    }>(`/auth/devices`, { signal: opts?.signal }),
  revokeAuthDevice: (id: string) =>
    req<{ ok: boolean }>(`/auth/devices?id=${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),

  listShares: (taskId: string, opts?: ReqOpts) =>
    req<{ shares: ShareView[] }>(
      `/share?taskId=${encodeURIComponent(taskId)}`,
      { signal: opts?.signal },
    ),
  createShare: (body: {
    taskId: string;
    grants: ShareGrants;
    git: ShareGit;
    deviceTtlMs?: number | null;
    expiresAt?: number | null;
    label?: string;
  }) =>
    req<{ share: ShareView; url: string }>("/share", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateShare: (
    id: string,
    patch: {
      grants?: Partial<ShareGrants>;
      git?: Partial<ShareGit>;
      deviceTtlMs?: number | null;
      expiresAt?: number | null;
      label?: string;
      revoked?: boolean;
    },
  ) =>
    req<{ share: ShareView }>(`/share/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  deleteShare: (id: string) =>
    req<{ ok: true }>(`/share/${encodeURIComponent(id)}`, { method: "DELETE" }),
  revokeShareDevice: (id: string, did: string) =>
    req<{ ok: true }>(
      `/share/${encodeURIComponent(id)}/devices/${encodeURIComponent(did)}`,
      { method: "DELETE" },
    ),
  shareRequests: (opts?: ReqOpts) =>
    req<{ pending: ShareRequestDto[] }>(`/share/requests`, { signal: opts?.signal }),
  answerShareRequest: (reqId: string, decision: "approved" | "denied", reason?: string) =>
    req<{ ok: true; status: string }>(
      `/share/requests/${encodeURIComponent(reqId)}`,
      { method: "POST", body: JSON.stringify({ decision, reason }) },
    ),

  shareAccess: (id: string, token: string, name?: string) =>
    req<
      | { status: "approved"; taskId: string; grants: ShareGrants }
      | { status: "pending"; requestId: string; taskId: string }
    >(`/share/access/${encodeURIComponent(id)}`, {
      method: "POST",
      body: JSON.stringify({ token, name }),
    }),
  shareAccessPoll: (id: string, reqId: string) =>
    req<
      | { status: "approved"; taskId: string; grants: ShareGrants }
      | { status: "pending" }
      | { status: "denied"; reason: string | null }
      | { status: "expired" }
    >(`/share/access/${encodeURIComponent(id)}/pending/${encodeURIComponent(reqId)}`),

  workflows: (opts?: ReqOpts) =>
    req<{
      workflows: Workflow[];
      settings: SchedulerSettings;
      status: SchedulerStatus;
      runs: ActivePipelineRun[];
    }>(`/workflows`, { signal: opts?.signal }),
  createWorkflow: (body: {
    name: string;
    app?: string | null;
    stages: StageInput[];
    enabled?: boolean;
    schedule?: CronSchedule | null;
  }) =>
    req<Workflow>(`/workflows`, { method: "POST", body: JSON.stringify(body) }),
  updateWorkflow: (
    id: string,
    patch: {
      name?: string;
      enabled?: boolean;
      schedule?: CronSchedule | null;
      app?: string | null;
      stages?: StageInput[];
    },
  ) =>
    req<Workflow>(`/workflows/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  deleteWorkflow: (id: string) =>
    req<{ ok: true }>(`/workflows/${encodeURIComponent(id)}`, { method: "DELETE" }),
  runWorkflow: (id: string) =>
    req<{ ok: true; taskId: string }>(`/workflows/${encodeURIComponent(id)}/run`, {
      method: "POST",
    }),
  setSchedulerSettings: (patch: Partial<SchedulerSettings>) =>
    req<SchedulerSettings>(`/workflows/settings`, {
      method: "PUT",
      body: JSON.stringify(patch),
    }),
  pushVapidKey: (opts?: ReqOpts) =>
    req<{ publicKey: string }>(`/push/vapid`, { signal: opts?.signal }),
  pushSubscribe: (subscription: PushSubscriptionJSON) =>
    req<{ ok: true }>(`/push/subscribe`, {
      method: "POST",
      body: JSON.stringify({ subscription }),
    }),
  pushUnsubscribe: (endpoint: string) =>
    req<{ ok: true }>(`/push/subscribe`, {
      method: "POST",
      body: JSON.stringify({ unsubscribe: true, endpoint }),
    }),
};

export interface ShareRequestDto {
  id: string;
  shareId: string;
  taskId: string;
  displayName: string;
  ip: string;
  userAgent: string;
  createdAt: string;
  expiresAt: string;
  shareLabel: string | null;
  grants: ShareGrants | null;
}
