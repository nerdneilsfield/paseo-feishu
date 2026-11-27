import type { ReplyView, TimelinePage, TurnEndedOutcome } from "./contracts.js";
import { excerpt } from "./history.js";

/** 回复卡与最终正文的长度上限。 */
export const FINAL_TEXT_LIMIT = 12_000;
/** 两次写回复卡之间的最小间隔（节流）。 */
export const WRITE_INTERVAL_MS = 1_000;
/** 两次快照读取之间的最小间隔（节流）。 */
export const READ_INTERVAL_MS = 1_000;

export function writeIntervalElapsed(
  lastWriteAt: number,
  now: number,
  intervalMs = WRITE_INTERVAL_MS,
): boolean {
  return now >= lastWriteAt + intervalMs;
}

export function readIntervalElapsed(
  lastReadAt: number,
  now: number,
  intervalMs = READ_INTERVAL_MS,
): boolean {
  return now >= lastReadAt + intervalMs;
}

export function newTurnView(
  title: string,
  now: number,
  phase = "处理中",
  incomplete = false,
): ReplyView {
  return { title, phase, updatedAt: now, text: "", incomplete };
}

/**
 * 纯无状态投影：从 tail 快照构造当前未封口回合的 ReplyView。
 * 只读取 assistant_message 并排除缺失 turnId 归属或推理/工具输出。
 */
export function projectTurnView(input: {
  page: TimelinePage;
  turnId: string | null;
  fallbackTitle: string;
  now: number;
}): ReplyView {
  const { page, turnId, fallbackTitle, now } = input;
  const entries = [...page.entries].sort((a, b) => a.seqStart - b.seqStart);
  const publicEntries = entries.filter((e) => e.item.type === "assistant_message");
  const text = turnId
    ? publicEntries
        .filter((e) => e.turnId === turnId)
        .map((e) => (e.item.type === "assistant_message" ? e.item.text : ""))
        .join("")
    : "";
  const first = entries[0];
  const incomplete =
    !turnId ||
    publicEntries.some((e) => !e.turnId) ||
    page.gap ||
    page.reset ||
    page.staleCursor ||
    page.hasNewer ||
    (page.hasOlder && (!first || first.turnId === turnId));
  const pending = page.agent?.pendingPermissions;
  const lastActive = entries.at(-1)?.item;
  const toolRunning = lastActive?.type === "tool_call" && lastActive.status !== "completed";
  const phase = pending?.length
    ? pending.some((p) => p.kind === "question")
      ? "等待回答"
      : "等待授权"
    : toolRunning
      ? "正在使用工具"
      : "处理中";
  return {
    title: page.agent?.title ?? fallbackTitle,
    phase,
    updatedAt: now,
    text: excerpt(text, FINAL_TEXT_LIMIT),
    incomplete,
  };
}

export function formatTurnOutcome(
  agentTitle: string,
  outcome: TurnEndedOutcome,
): { phase: string; reason: string; reminder: string } {
  const phase =
    outcome.kind === "completed"
      ? "已完成"
      : outcome.kind === "failed"
        ? "失败"
        : "已取消";
  const rawReason =
    outcome.kind === "failed"
      ? outcome.error.message
      : outcome.kind === "canceled"
        ? outcome.reason
        : null;
  const reason = rawReason?.replace(/\s+/g, " ").trim().slice(0, 300) ?? "";
  const reminder = `${agentTitle} · ${phase}${reason ? `：${reason}` : ""}`;
  return { phase, reason, reminder };
}

export function buildFinalTurnView(input: {
  agentTitle: string;
  outcome: TurnEndedOutcome;
  text: string;
  incomplete: boolean;
  now: number;
}): { view: ReplyView; reminder: string } {
  const { phase, reason, reminder } = formatTurnOutcome(input.agentTitle, input.outcome);
  return {
    view: {
      title: input.agentTitle,
      phase,
      reason,
      updatedAt: input.now,
      text: excerpt(input.text, FINAL_TEXT_LIMIT),
      incomplete: input.incomplete,
    },
    reminder,
  };
}
