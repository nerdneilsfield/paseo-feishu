import * as os from "node:os";
import { createPaseoClient } from "@getpaseo/client";
import type { PaseoAgent, PaseoClient } from "@getpaseo/client";
import type { AgentPermissionRequest } from "@getpaseo/protocol/agent-types";
import { idHint, logError, logInfo } from "./log.js";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type {
  ActiveTurnBehavior,
  AgentSummary,
  DaemonStatus,
  HostStatus,
  StatusSnapshot,
  WorkspaceSummary,
  ConnectablePaseoPort,
  PendingPermission,
  PermissionDecision,
  PluginConfig,
  SendResult,
} from "./contracts.js";

/** 权限摘要上限：只给操作人看个大概，不带完整命令与输出。 */
const PERMISSION_SUMMARY_LIMIT = 300;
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

function toolActions(request: AgentPermissionRequest): { allow: string; deny: string } | null {
  const actions = request.actions;
  if (request.kind !== "tool" || actions?.length !== 2) return null;
  const allow = actions.find(a => a.behavior === "allow")?.id;
  const deny = actions.find(a => a.behavior === "deny")?.id;
  return allow && deny && allow !== deny ? { allow, deny } : null;
}

/**
 * 把 Paseo 权限请求映射成飞书侧的待审批项。
 * summary 只取 title/description 并截断；绝不碰 input/detail/metadata，
 * 那些字段可能携带环境变量、密钥或完整命令输出。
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
  return {
    requestId: request.id,
    agentId,
    kind,
    title: request.title ?? request.name,
    summary,
    mappable: toolActions(request) !== null,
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
): ConnectablePaseoPort {
  const client: PaseoClient = createPaseoClient({
    url: config.paseoUrl,
    ...(config.paseoPassword ? { password: config.paseoPassword } : {}),
    // 用 SDK 自带的重连机制，不自己另起重连循环。
    reconnect: { enabled: true },
  });
  function isConnected(): boolean {
    return client.getConnectionState().status === "connected";
  }

  function ensureReady(): void {
    if (!isConnected()) {
      throw new Error("paseo not connected");
    }
  }

  // daemon.get_status 只存在于底层 DaemonClient，公开的 PaseoApi 不暴露它。
  // 因此状态探查自己开一条短连接，用完立刻关，不与主连接共享生命周期。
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
        providers: raw.providers.map((p) => ({ provider: p.provider, available: p.available, error: p.error ?? null })),
      };
    } catch (err) {
      // 状态页本身不能因为读不到状态就失败：如实报告原因。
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
      const page = await client.agents.list(
        cursor
          ? { page: { limit: AGENTS_PAGE_LIMIT, cursor } }
          : { page: { limit: AGENTS_PAGE_LIMIT } },
      );
      for (const entry of page.entries) {
        if (entry.agent.archivedAt != null) continue;
        out.push(toAgentSummary(entry.agent));
      }
      // 游标不前进或返回异常多页就不该继续转：调用方在飞书 handler 里等它。
      if (!page.pageInfo.hasMore || !page.pageInfo.nextCursor) break;
      if (page.pageInfo.nextCursor === cursor) break;
      if (++pages >= AGENTS_PAGE_MAX) break;
      cursor = page.pageInfo.nextCursor;
    }
    return out;
  }

  return {
    isReady(): boolean {
      return isConnected();
    },

    readStatus,

    async connect(): Promise<void> {
      logInfo("paseo.connect.started");
      try {
        await client.connect();
        logInfo("paseo.connected", { status: client.getConnectionState().status });
      } catch (err) {
        // 只记录，不抛：contribute 里是 void 调用的，未处理 rejection 会打崩插件进程。
        // 日志里只放 url 与错误，不放密码。
        logError("paseo.connect.failed", err, {}, [config.paseoPassword ?? ""]);
      }
    },

    subscribeTimeline(agentId, handler) {
      ensureReady();
      return client.agents.ref(agentId).timeline.subscribe(handler);
    },

    async readTimeline(agentId, options) {
      ensureReady();
      return client.agents.ref(agentId).timeline.refetch(options);
    },

    /**
     * 按 workspace 分组：飞书侧先选 workspace 再选会话，与桌面端的层级一致。
     * 排序按“最近活动”，空 workspace 用 workspace 自己的 activityAt 参与排序。
     */
    async listWorkspaces(): Promise<WorkspaceSummary[]> {
      ensureReady();
      const [workspaces, agents] = await Promise.all([
        client.workspaces.list(),
        listAgentsImpl(),
      ]).catch(() => [null, [] as AgentSummary[]] as const);
      if (workspaces === null) return [];
      const byWorkspace = new Map<string, AgentSummary[]>();
      const orphans: AgentSummary[] = [];
      for (const agent of agents) {
        if (agent.workspaceId === null) { orphans.push(agent); continue; }
        const list = byWorkspace.get(agent.workspaceId);
        if (list) list.push(agent);
        else byWorkspace.set(agent.workspaceId, [agent]);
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
      // daemon 没列到的 workspace id 也不能丢会话：挂一个占位组，用目录名兜底。
      for (const [workspaceId, own] of byWorkspace) {
        out.push({
          id: workspaceId,
          name: own[0]?.cwdLabel ?? workspaceId.slice(0, 12),
          projectName: "",
          agents: own,
          // daemon 没列这个 workspace，就拿不到目录：让 /shell 退回进程目录，
          // 而不是猜一个可能不存在的路径。
          directory: null,
        });
      }
      if (orphans.length > 0) {
        out.push({ id: ORPHAN_WORKSPACE_ID, name: "未归属 workspace", projectName: "", agents: orphans, directory: null });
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
      const handle = client.agents.ref(agentId);
      const result = await handle.refresh();
      if (!result) return null;
      return toAgentSummary(result.agent);
    },

    async send(agentId: string, text: string, behavior?: ActiveTurnBehavior): Promise<SendResult> {
      if (!isConnected()) return { ok: false, reason: "not_connected" };
      const handle = client.agents.ref(agentId);
      let snapshot: PaseoAgent;
      try {
        const result = await handle.refresh();
        if (!result) return { ok: false, reason: "not_found" };
        snapshot = result.agent;
      } catch {
        // refresh 失败说明连通性本身有问题，结果不确定。
        return { ok: false, reason: "unknown" };
      }
      if (snapshot.archivedAt != null) return { ok: false, reason: "archived" };
      try {
        // 只发一次：不确定错误也不重试，避免重复执行。
        await handle.send(text, behavior ? { activeTurnBehavior: behavior } : undefined);
        return { ok: true };
      } catch (err) {
        logError("paseo.send.failed", err, { agentId: idHint(agentId) }, [config.paseoPassword ?? ""]);
        return { ok: false, reason: sendErrorReason(err) };
      }
    },

    async respondToPermission(
      agentId: string,
      requestId: string,
      decision: PermissionDecision,
    ): Promise<{ ok: true } | { ok: false; reason: "not_pending" | "not_connected" | "failed" }> {
      if (!isConnected()) return { ok: false, reason: "not_connected" };
      const handle = client.agents.ref(agentId);
      let pending: readonly AgentPermissionRequest[];
      try {
        const result = await handle.refresh();
        if (!result) return { ok: false, reason: "not_pending" };
        pending = handle.pendingPermissions ?? [];
      } catch {
        return { ok: false, reason: "failed" };
      }
      const request = pending.find((r) => r.id === requestId);
      if (!request) return { ok: false, reason: "not_pending" };
      const actions = toolActions(request);
      if (!actions) return { ok: false, reason: "failed" };
      try {
        // SDK 的 respondToPermission 只把消息写进 socket 就返回，daemon 拒绝时不会抛。
        // 权威结果是随后 refresh 到的 pendingPermissions：请求还在就是没批准。
        await handle.respondToPermission({
          requestId,
          response: { behavior: decision, selectedActionId: actions[decision] },
        });
        const after = await handle.refresh();
        if (!after) return { ok: false, reason: "failed" };
        const stillPending = (handle.pendingPermissions ?? []).some((r) => r.id === requestId);
        if (stillPending) return { ok: false, reason: "failed" };
        return { ok: true };
      } catch (err) {
        logError("paseo.permission.respond.failed", err, { agentId: idHint(agentId), requestId }, [config.paseoPassword ?? ""]);
        return { ok: false, reason: "failed" };
      }
    },

    async close(): Promise<void> {
      await client.close();
    },
  };
}
