import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import type { NotificationDeps, PaseoPort } from "./contracts.js";
import { excerpt } from "./history.js";
import { logInfo } from "./log.js";
import { toPendingPermission } from "./paseo.js";

/** 最多向前翻 10 页（1000 条）。 */
const READ_BACK_MAX_PAGES = 10;

export interface FinalText {
  text: string;
  /** 文本不可信或不完整：回读报错、没翻到本轮起点、或只能靠无 turnId 的条目凑。 */
  incomplete: boolean;
}

export function lastAssistantText(
  timeline: readonly AgentTimelineItem[],
): string {
  // 跳过尾部非消息条目，保留最近一段连续 assistant_message，遇到 user/tool 停止（排除更早对话）。
  let end = timeline.length - 1;
  while (
    end >= 0 &&
    timeline[end]!.type !== "assistant_message" &&
    timeline[end]!.type !== "user_message"
  ) {
    end -= 1;
  }
  const parts: string[] = [];
  for (let i = end; i >= 0; i--) {
    const item = timeline[i]!;
    if (item.type !== "assistant_message") break;
    parts.push(item.text);
  }
  return excerpt(parts.reverse().join(""), 12_000);
}

export type TimelineReader = Pick<PaseoApi, "agents"> | Pick<PaseoPort, "readTimeline">;

function isPaseoApiReader(reader: TimelineReader): reader is Pick<PaseoApi, "agents"> {
  return "agents" in reader;
}

/**
 * 0.13 起 agent.turn_ended 不再携带正文；按 turnId 向前翻页回读最终答复。
 */
export async function readFinalText(
  reader: TimelineReader,
  agentId: string,
  turnId: string,
): Promise<FinalText> {
  const refetch = isPaseoApiReader(reader)
    ? (opts: Parameters<PaseoPort["readTimeline"]>[1]) =>
        reader.agents.ref(agentId).timeline.refetch(opts)
    : (opts: Parameters<PaseoPort["readTimeline"]>[1]) =>
        reader.readTimeline(agentId, opts);
  const own = new Map<number, AgentTimelineItem>();
  // 同一页可能混入无 turnId 的条目（fork、历史回放、压缩）；本轮无正文时兜底并标为不完整。
  const idless = new Map<number, AgentTimelineItem>();
  let cursor: { epoch: string; seq: number } | undefined;
  let truncated = false;
  for (let page = 0; ; page++) {
    if (page >= READ_BACK_MAX_PAGES) {
      truncated = true;
      break;
    }
    const result = await refetch({
      direction: cursor ? "before" : "tail",
      ...(cursor ? { cursor } : {}),
      projection: "projected",
      limit: 100,
    });
    if (result.error) throw new Error(result.error);
    const entries = result.entries;
    const matched = entries.filter((entry) => entry.turnId === turnId);
    for (const entry of matched) own.set(entry.seqStart, entry.item);
    if (own.size === 0) {
      for (const entry of entries) {
        if (entry.turnId == null) idless.set(entry.seqStart, entry.item);
      }
    }
    // 已拿到本轮条目后前一页全不匹配，说明已跨过本轮起点。
    if (own.size > 0 && matched.length === 0) break;
    if (!result.hasOlder || !result.startCursor) break;
    if (
      cursor &&
      cursor.epoch === result.startCursor.epoch &&
      cursor.seq === result.startCursor.seq
    ) {
      throw new Error("timeline cursor did not advance");
    }
    cursor = result.startCursor;
    // 本轮一条条目都没有时不必扫完所有历史页。
    if (own.size === 0 && page >= 1) {
      truncated = true;
      break;
    }
  }
  const ordered = (from: Map<number, AgentTimelineItem>): AgentTimelineItem[] =>
    [...from.entries()].sort((a, b) => a[0] - b[0]).map(([, item]) => item);
  const text = lastAssistantText(ordered(own));
  if (text) return { text, incomplete: truncated };
  logInfo("turn_ended.read.empty", { agentId, turnId, matched: own.size, idless: idless.size });
  return { text: lastAssistantText(ordered(idless)), incomplete: true };
}

function titleOf(agent: { id: string; title: string | null }): string {
  return agent.title ?? agent.id.slice(0, 8);
}

/**
 * 无状态事件转发器：全量把 5 类 hook（含 turnId=null 与非当前绑定）投递给执行器，
 * 不在此层做 currentScope 过滤或直接写飞书/写盘。
 */
export function registerNotifications(server: PluginServerContext, deps: NotificationDeps): void {
  server.on("agent.turn_started", (event) => {
    const session = deps.session();
    if (!session) return;
    session.onTurnStarted(event.agent.id, titleOf(event.agent), event.turnId);
  });

  server.on("agent.turn_ended", (event, context) => {
    const session = deps.session();
    if (!session) return;
    session.onTurnEnded(
      event.agent.id,
      titleOf(event.agent),
      event.turnId,
      event.outcome,
      context?.paseo,
    );
  });

  server.on("agent.permission_requested", (event) => {
    const session = deps.session();
    if (!session) return;
    session.onPermissionRequested(
      event.agent.id,
      titleOf(event.agent),
      toPendingPermission(event.agent.id, event.request),
    );
  });

  server.on("agent.permission_resolved", (event) => {
    const session = deps.session();
    if (!session) return;
    session.onPermissionResolved(
      event.agent.id,
      titleOf(event.agent),
      event.requestId,
      event.resolution,
    );
  });

  server.on("agent.archived", (event) => {
    const session = deps.session();
    if (!session) return;
    session.onAgentArchived(event.agent.id, titleOf(event.agent));
  });
}
