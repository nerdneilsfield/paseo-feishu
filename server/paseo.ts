import { randomUUID } from "node:crypto";
import * as os from "node:os";
import { createPaseoApi } from "@getpaseo/client";
import type { PaseoAgent, PaseoApi } from "@getpaseo/client";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AgentPermissionRequest, AgentPermissionResponse } from "@getpaseo/protocol/agent-types";
import { excerpt } from "./history.js";
import { idHint, logError, logInfo } from "./log.js";
import { parseQuestionFormQuestions } from "./permissions.js";
import type {
  ActiveTurnBehavior,
  AgentSummary,
  ConnectablePaseoPort,
  DaemonStatus,
  HostStatus,
  PendingPermission,
  PermissionAction,
  PluginConfig,
  PrecheckResult,
  RespondPermissionResult,
  SendOptions,
  SendResult,
  StatusSnapshot,
  WorkspaceSummary,
} from "./contracts.js";

/** 权限摘要上限：只给操作人看个大概，不带完整命令与输出。 */
const PERMISSION_SUMMARY_LIMIT = 300;
/** 计划审阅正文上限：安全截断，过长回 Paseo 查看。 */
const PLAN_TEXT_LIMIT = 3000;
/** 不支持定向回执的旧 daemon：应答后短退避确认间隔。 */
const DEFAULT_PERMISSION_CONFIRM_DELAYS_MS = [0, 150, 350, 800, 1500] as const;
/** 新版 daemon 定向回执 respondToPermissionAndWait 超时上限。 */
const DEFAULT_PERMISSION_WAIT_TIMEOUT_MS = 5000;
const AGENTS_PAGE_LIMIT = 200;
/** 分页上限：游标不自进时，无限循环会把等待中的飞书 handler 一起拖住。 */
const AGENTS_PAGE_MAX = 20;
/** 状态探查的上限：状态页不能因为 daemon 卡住而挂住。 */
const STATUS_TIMEOUT_MS = 5000;
/** 不属于任何 workspace 的会话归到这个伪 workspace 下，避免它们在选择卡里消失。 */
export const ORPHAN_WORKSPACE_ID = "__orphan__";

/** cwd 只保留末两级目录名，不暴露完整本机路径。 */
function cwdLabel(cwd: string): string {
  const parts = cwd.split("/").filter((p) => p.length > 0);
  if (parts.length === 0) return cwd || "/";
  return parts.slice(-2).join("/");
}

function toAgentSummary(agent: PaseoAgent): AgentSummary {
  const parsed = Date.parse(agent.updatedAt);
  return {
    id: agent.id,
    title: agent.title ?? `Agent ${agent.id.slice(0, 8)}`,
    provider: agent.provider,
    cwdLabel: cwdLabel(agent.cwd),
    status: agent.status,
    archived: agent.archivedAt != null,
    lastActivityAt: Number.isNaN(parsed) ? 0 : parsed,
    pendingCount: agent.pendingPermissions?.length ?? 0,
    workspaceId: agent.workspaceId ?? null,
  };
}

function defaultActionsForKind(kind: "tool" | "plan" | "mode"): PermissionAction[] {
  const allowLabel =
    kind === "plan" ? "开始实施" : kind === "mode" ? "允许切换" : "允许本次";
  return [
    { id: "accept", label: allowLabel, behavior: "allow", variant: "primary", synthetic: true },
    { id: "reject", label: "拒绝", behavior: "deny", variant: "secondary", intent: "dismiss", synthetic: true },
  ];
}

function normalizeActions(raw: AgentPermissionRequest["actions"]): PermissionAction[] | "empty" | "invalid" {
  if (!raw || raw.length === 0) return "empty";
  const seenIds = new Set<string>();
  const out: PermissionAction[] = [];
  for (const item of raw) {
    if (
      !item ||
      typeof item.id !== "string" ||
      item.id.trim().length === 0 ||
      typeof item.label !== "string" ||
      item.label.trim().length === 0 ||
      (item.behavior !== "allow" && item.behavior !== "deny") ||
      seenIds.has(item.id)
    ) {
      return "invalid";
    }
    seenIds.add(item.id);
    out.push({
      id: item.id,
      label: item.label,
      behavior: item.behavior,
      ...(item.variant ? { variant: item.variant } : {}),
      ...(item.intent ? { intent: item.intent } : {}),
    });
  }
  return out;
}

/**
 * 把 Paseo 权限请求映射成飞书侧的待处理项。
 * summary 只取 title/description 并截断；
 * 只对 plan 额外读取受白名单约束的 planText，对 question 读取标准 questions，
 * tool/mode/other 绝不读取 input/detail/metadata，防止泄露环境变量或命令输出。
 */
export function toPendingPermission(
  agentId: string,
  request: AgentPermissionRequest,
): PendingPermission {
  const kind: PendingPermission["kind"] =
    request.kind === "tool" ||
    request.kind === "plan" ||
    request.kind === "question" ||
    request.kind === "mode"
      ? request.kind
      : "other";
  const rawSummary =
    [request.title, request.description]
      .filter(Boolean)
      .join("\n") ||
    request.name ||
    request.kind;
  const summary = rawSummary.slice(0, PERMISSION_SUMMARY_LIMIT);
  const base: Omit<PendingPermission, "mappable"> = {
    requestId: request.id,
    agentId,
    kind,
    title: request.title ?? request.name,
    summary,
  };

  if (kind === "question") {
    const questions = parseQuestionFormQuestions(request.input);
    if (!questions) {
      return { ...base, mappable: false };
    }
    return {
      ...base,
      questions,
      rawInput: { ...(request.input as Record<string, unknown>) },
      mappable: true,
    };
  }

  let planText: string | undefined;
  if (kind === "plan") {
    const rawPlan =
      typeof request.metadata?.planText === "string"
        ? request.metadata.planText
        : typeof request.input?.["plan"] === "string"
          ? request.input["plan"]
          : undefined;
    if (rawPlan) planText = excerpt(rawPlan, PLAN_TEXT_LIMIT);
  }

  const parsedActions = normalizeActions(request.actions);
  if (parsedActions === "invalid") {
    return { ...base, ...(planText !== undefined ? { planText } : {}), mappable: false };
  }
  if (parsedActions === "empty") {
    if (kind === "other") {
      return { ...base, mappable: false };
    }
    return {
      ...base,
      ...(planText !== undefined ? { planText } : {}),
      actions: defaultActionsForKind(kind),
      mappable: true,
    };
  }
  return {
    ...base,
    ...(planText !== undefined ? { planText } : {}),
    actions: parsedActions,
    mappable: true,
  };
}

function sendErrorReason(err: unknown): "rejected" | "unknown" {
  // daemon 明确拒绝（accepted=false）时 SDK 抛错信息里带 rejected；
  // 超时/断线等一律视为结果不确定，调用方标记 unknown 且绝不自动重试。
  const message = err instanceof Error ? err.message : String(err);
  return /reject/i.test(message) ? "rejected" : "unknown";
}

export function createPaseoPort(
  config: Pick<PluginConfig, "paseoUrl" | "paseoPassword">,
  options: {
    permissionConfirmDelaysMs?: readonly number[];
    permissionWaitTimeoutMs?: number;
  } = {},
): ConnectablePaseoPort {
  const confirmDelays =
    options.permissionConfirmDelaysMs && options.permissionConfirmDelaysMs.length > 0
      ? options.permissionConfirmDelaysMs
      : DEFAULT_PERMISSION_CONFIRM_DELAYS_MS;
  const permissionWaitTimeoutMs =
    options.permissionWaitTimeoutMs ?? DEFAULT_PERMISSION_WAIT_TIMEOUT_MS;

  // 注意：严禁在此 DaemonClient 上调用 observeEvents(["agent_permission_resolved"])，
  // 防止他端广播事件混入 respondToPermissionAndWait 的定向回执 select 回调。
  const daemonClient = new DaemonClient({
    url: config.paseoUrl,
    clientId: `paseo-feishu-${randomUUID()}`,
    clientType: "cli",
    ...(config.paseoPassword ? { password: config.paseoPassword } : {}),
    reconnect: { enabled: true },
  });
  const api: PaseoApi = createPaseoApi(daemonClient);

  function isConnected(): boolean {
    return daemonClient.getConnectionState().status === "connected";
  }

  function ensureReady(): void {
    if (!isConnected()) {
      throw new Error("paseo not connected");
    }
  }

  // daemon.get_status 只存在于底层 DaemonClient，公开的 PaseoApi 不暴露它。
  // 状态探查单独开一条短连接，用完即关，不与主连接共享生命周期。
  async function readStatus(): Promise<StatusSnapshot> {
    const host: HostStatus = {
      hostname: os.hostname(),
      platform: `${os.platform()} ${os.release()}`,
      cpuCount: os.cpus().length,
      loadAvg: os.loadavg() as [number, number, number],
      totalMemBytes: os.totalmem(),
      freeMemBytes: os.freemem(),
      uptimeSec: os.uptime(),
    };
    let daemon: DaemonStatus | null = null;
    let daemonError: string | null = null;
    let probe: DaemonClient | null = null;
    try {
      probe = new DaemonClient({
        url: config.paseoUrl,
        clientId: `paseo-feishu-status`,
        clientType: "cli",
        ...(config.paseoPassword ? { password: config.paseoPassword } : {}),
        reconnect: { enabled: false },
      });
      await probe.connect();
      const raw = await probe.getDaemonStatus({ timeout: STATUS_TIMEOUT_MS });
      daemon = {
        version: raw.version ?? null,
        serverId: raw.serverId,
        pid: raw.pid,
        startedAt: raw.startedAt ?? null,
        listen: raw.listen ?? null,
        relay: raw.relay ? { enabled: raw.relay.enabled, endpoint: raw.relay.endpoint } : null,
        providers: raw.providers.map((p) => ({
          provider: p.provider,
          available: p.available,
          error: p.error ?? null,
        })),
      };
    } catch (err) {
      daemonError = err instanceof Error ? err.message : String(err);
      logError("paseo.status.failed", err, {}, [config.paseoPassword ?? ""]);
    } finally {
      if (probe) await probe.close().catch(() => undefined);
    }
    return {
      daemon,
      daemonError,
      host,
      paseoConnected: isConnected(),
      pluginRssBytes: process.memoryUsage().rss,
    };
  }

  async function listAgentsImpl(): Promise<AgentSummary[]> {
    ensureReady();
    const out: AgentSummary[] = [];
    let cursor: string | undefined;
    let pages = 0;
    for (;;) {
      const page = await api.agents.list(
        cursor
          ? { page: { limit: AGENTS_PAGE_LIMIT, cursor } }
          : { page: { limit: AGENTS_PAGE_LIMIT } },
      );
      for (const entry of page.entries) {
        if (entry.agent.archivedAt != null) continue;
        out.push(toAgentSummary(entry.agent));
      }
      if (!page.pageInfo.hasMore || !page.pageInfo.nextCursor) break;
      if (page.pageInfo.nextCursor === cursor) break;
      if (++pages >= AGENTS_PAGE_MAX) break;
      cursor = page.pageInfo.nextCursor;
    }
    return out;
  }

  async function precheckAgentImpl(
    agentId: string,
    options?: SendOptions,
  ): Promise<PrecheckResult> {
    if (!isConnected()) return { ok: false, reason: "not_connected" };
    const handle = api.agents.ref(agentId);
    let snapshot: PaseoAgent;
    try {
      const result = await handle.refresh();
      if (!result) return { ok: false, reason: "not_found" };
      snapshot = result.agent;
    } catch {
      // 只读预检期间并未调用 handle.send()，失败属于未发出。
      return { ok: false, reason: "precheck_failed" };
    }
    if (snapshot.archivedAt != null) return { ok: false, reason: "archived" };
    const pending = handle.pendingPermissions ?? snapshot.pendingPermissions ?? [];
    if (options?.abortIfPendingPermissions && pending.length > 0) {
      return { ok: false, reason: "pending_permission" };
    }
    const activeTurn = (snapshot as { activeTurn?: unknown }).activeTurn;
    if (
      options?.requireIdle &&
      (snapshot.status === "running" || snapshot.status === "initializing" || activeTurn != null)
    ) {
      return { ok: false, reason: "busy" };
    }
    return { ok: true };
  }

  async function dispatchSendImpl(
    agentId: string,
    text: string,
    behavior?: ActiveTurnBehavior,
    messageId?: string,
  ): Promise<SendResult> {
    if (!isConnected()) return { ok: false, reason: "not_connected" };
    const handle = api.agents.ref(agentId);
    const sendOptions: { activeTurnBehavior?: ActiveTurnBehavior; messageId?: string } = {
      ...(behavior ? { activeTurnBehavior: behavior } : {}),
      ...(messageId ? { messageId } : {}),
    };
    try {
      await handle.send(text, Object.keys(sendOptions).length > 0 ? sendOptions : undefined);
      return { ok: true };
    } catch (err) {
      logError("paseo.send.failed", err, { agentId: idHint(agentId) }, [config.paseoPassword ?? ""]);
      return { ok: false, reason: sendErrorReason(err) };
    }
  }

  return {
    isReady(): boolean {
      return isConnected();
    },

    onConnectionState(listener: (connected: boolean) => void): () => void {
      let last: boolean | undefined;
      return daemonClient.subscribeConnectionStatus((state) => {
        const next = state.status === "connected";
        if (next === last) return;
        last = next;
        listener(next);
      });
    },

    readStatus,

    async connect(): Promise<void> {
      logInfo("paseo.connect.started");
      try {
        await daemonClient.connect();
        logInfo("paseo.connected", { status: daemonClient.getConnectionState().status });
      } catch (err) {
        logError("paseo.connect.failed", err, {}, [config.paseoPassword ?? ""]);
      }
    },

    subscribeTimeline(agentId, handler) {
      ensureReady();
      return api.agents.ref(agentId).timeline.subscribe(handler);
    },

    async readTimeline(agentId, readOpts) {
      ensureReady();
      return api.agents.ref(agentId).timeline.refetch(readOpts);
    },

    async listWorkspaces(): Promise<WorkspaceSummary[]> {
      ensureReady();
      const [workspaces, agents] = await Promise.all([
        api.workspaces.list(),
        listAgentsImpl(),
      ]).catch(() => [null, [] as AgentSummary[]] as const);
      if (workspaces === null) return [];
      const byWorkspace = new Map<string, AgentSummary[]>();
      const orphans: AgentSummary[] = [];
      for (const a of agents) {
        if (a.workspaceId === null) {
          orphans.push(a);
          continue;
        }
        const list = byWorkspace.get(a.workspaceId);
        if (list) list.push(a);
        else byWorkspace.set(a.workspaceId, [a]);
      }
      const out: WorkspaceSummary[] = [];
      for (const w of workspaces.entries) {
        const own = byWorkspace.get(w.id) ?? [];
        out.push({
          id: w.id,
          name: w.name ?? w.title ?? w.id.slice(0, 12),
          projectName: w.projectDisplayName ?? "",
          agents: own,
          directory: w.workspaceDirectory ?? w.project?.checkout?.cwd ?? null,
        });
        byWorkspace.delete(w.id);
      }
      for (const [workspaceId, own] of byWorkspace) {
        out.push({
          id: workspaceId,
          name: own[0]?.cwdLabel ?? workspaceId.slice(0, 12),
          projectName: "",
          agents: own,
          directory: null,
        });
      }
      if (orphans.length > 0) {
        out.push({
          id: ORPHAN_WORKSPACE_ID,
          name: "未归属 workspace",
          projectName: "",
          agents: orphans,
          directory: null,
        });
      }
      const newest = (w: WorkspaceSummary): number =>
        w.agents.reduce((max, a) => Math.max(max, a.lastActivityAt), 0);
      return out.sort((a, b) => {
        const byActivity = newest(b) - newest(a);
        if (byActivity !== 0) return byActivity;
        return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
      });
    },

    listAgents: listAgentsImpl,

    async refreshAgent(agentId: string): Promise<AgentSummary | null> {
      ensureReady();
      const handle = api.agents.ref(agentId);
      const result = await handle.refresh();
      if (!result) return null;
      return toAgentSummary(result.agent);
    },

    precheckAgent: precheckAgentImpl,
    dispatchSend: dispatchSendImpl,

    async send(
      agentId: string,
      text: string,
      behavior?: ActiveTurnBehavior,
      sendOpts?: SendOptions,
    ): Promise<SendResult> {
      const pre = await precheckAgentImpl(agentId, sendOpts);
      if (!pre.ok) return pre;
      return dispatchSendImpl(agentId, text, behavior, sendOpts?.messageId);
    },

    async respondToPermission(
      agentId: string,
      requestId: string,
      response: AgentPermissionResponse,
    ): Promise<RespondPermissionResult> {
      if (!isConnected()) return { ok: false, reason: "not_connected" };
      const handle = api.agents.ref(agentId);
      let pending: readonly AgentPermissionRequest[];
      try {
        const result = await handle.refresh();
        if (!result) return { ok: false, reason: "not_pending" };
        pending = handle.pendingPermissions ?? result.agent.pendingPermissions ?? [];
      } catch (err) {
        logError("paseo.permission.respond.failed", err, { agentId: idHint(agentId), requestId }, [
          config.paseoPassword ?? "",
        ]);
        return { ok: false, reason: isConnected() ? "failed" : "not_connected" };
      }
      const request = pending.find((r) => r.id === requestId);
      if (!request) return { ok: false, reason: "not_pending" };

      const supportsOwnedSubscriptions =
        daemonClient.getLastServerInfoMessage()?.features?.ownedSubscriptions === true;

      if (supportsOwnedSubscriptions) {
        try {
          await daemonClient.respondToPermissionAndWait(
            agentId,
            requestId,
            response,
            permissionWaitTimeoutMs,
          );
          return { ok: true };
        } catch (err) {
          logError("paseo.permission.respond.failed", err, { agentId: idHint(agentId), requestId }, [
            config.paseoPassword ?? "",
          ]);
          if (!isConnected()) return { ok: false, reason: "unknown" };
          try {
            const after = await handle.refresh();
            if (!after) return { ok: false, reason: "unknown" };
            const stillPending = (handle.pendingPermissions ?? after.agent.pendingPermissions ?? []).some(
              (r) => r.id === requestId,
            );
            return { ok: false, reason: stillPending ? "failed" : "unconfirmed" };
          } catch {
            return { ok: false, reason: "unknown" };
          }
        }
      }

      // 旧版 daemon（不支持 ownedSubscriptions 定向回执）：发应答后短退避核实离开 pending，
      // 离开时仍只能标 unconfirmed（绝不猜 ok=true）。
      try {
        await handle.respondToPermission({ requestId, response });
        for (const delayMs of confirmDelays) {
          if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
          if (!isConnected()) return { ok: false, reason: "unknown" };
          const after = await handle.refresh();
          if (!after) return { ok: false, reason: "unknown" };
          const stillPending = (handle.pendingPermissions ?? after.agent.pendingPermissions ?? []).some(
            (r) => r.id === requestId,
          );
          if (!stillPending) return { ok: false, reason: "unconfirmed" };
        }
        return { ok: false, reason: "failed" };
      } catch (err) {
        logError("paseo.permission.respond.failed", err, { agentId: idHint(agentId), requestId }, [
          config.paseoPassword ?? "",
        ]);
        if (!isConnected()) return { ok: false, reason: "unknown" };
        try {
          const after = await handle.refresh();
          if (!after) return { ok: false, reason: "unknown" };
          const stillPending = (handle.pendingPermissions ?? after.agent.pendingPermissions ?? []).some(
            (r) => r.id === requestId,
          );
          return { ok: false, reason: stillPending ? "failed" : "unconfirmed" };
        } catch {
          return { ok: false, reason: "unknown" };
        }
      }
    },

    async close(): Promise<void> {
      try {
        await api.dispose();
      } finally {
        await daemonClient.close();
      }
    },
  };
}
