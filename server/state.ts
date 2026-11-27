/**
 * 两层会话状态模型与纯状态转移函数（docs/plans/2026-11-26-session-executor.md）。
 *
 * 状态只在执行器步骤内读写；本文件不做任何 I/O 或定时器操作。
 */

import type { AgentPermissionResponse } from "@getpaseo/protocol/agent-types";
import type {
  DecidedPermissionState,
  FeishuCard,
  PendingPermission,
  PermissionAction,
  PersistedInFlight,
  PersistedState,
  QueuedMessage,
  ReplyView,
  WorkspaceSummary,
} from "./contracts.js";
import { RECORD_LIMIT } from "./contracts.js";
import type { HistoryPosition } from "./history.js";

export type { PersistedInFlight };

/** 操作 id：执行器生成，进程内唯一、严格递增。 */
export type OpId = string;

export type PersistedStateWithInFlight = PersistedState;

export interface InFlightSendMeta {
  opId: OpId;
  source: "direct" | "queue";
  chatId: string;
  text: string;
  messageId?: string;
  queuedItem?: QueuedMessage;
  fromQueueModeDirect?: boolean;
}

export interface FollowUpWait {
  requestId: string;
  opId: OpId;
  armedAtSeq: number;
  until: number;
}

/** 第一层状态：按 agentId 持久化的操作状态与恢复守卫（跨会话切换保留）。 */
export interface TargetOps {
  agentId: string;
  writeSlot: OpId | null;
  readSlot: OpId | null;
  inFlightSend: InFlightSendMeta | null;
  followUpWait: FollowUpWait | null;
  archived: boolean;
  archivedAtSeq: number;
  advanceAfter: number;
  backoffNotified: boolean;
}

export type RequestLifecycle = "open" | "in_flight" | "settled" | "archived";

export interface RetiredRequestCard {
  messageId: string | null;
  sendOpId: OpId | null;
  rotateOpId: OpId | null;
  finalCard: FeishuCard;
}

export interface RequestCardView {
  chatId: string;
  displayGeneration: number;
  status: "none" | "sending" | "active" | "rotating" | "fallback_text" | "finalized" | "expired";
  messageId: string | null;
  sendOpId: OpId | null;
  rotateOpId: OpId | null;
  tokens: Set<string>;
  pendingRotate: { validationError?: string } | null;
  pendingFinalCard: FeishuCard | null;
  finalCard: FeishuCard | null;
}

export interface ObservedResolution {
  kind: "match" | "mismatch" | "ambiguous";
  resolution?: AgentPermissionResponse;
  agentTitle: string;
}

export interface RequestSubmitted {
  response: AgentPermissionResponse;
  outcome: "allow" | "deny" | "answered";
  detail?: string;
}

export interface RequestRecord {
  readonly requestId: string;
  readonly agentId: string;
  agentTitle: string;
  permission: PendingPermission;
  createdSeq: number;
  lifecycle: RequestLifecycle;
  activeOpId: OpId | null;
  lastClickedToken?: string | null;
  submitted: RequestSubmitted | null;
  observedResolution: ObservedResolution | null;
  card: RequestCardView;
  retiredCards: RetiredRequestCard[];
}

export interface TurnCard {
  id: string | null;
  sealed: boolean;
  sealedBySnapshot?: boolean;
  hookEnded?: boolean;
  messageId: string | null;
  creationFailed: boolean;
  startedSeq: number;
  startedAt: number;
  view: ReplyView;
  writingOpId: OpId | null;
  lastWriteAt: number;
  pendingView: ReplyView | null;
  finalizePending: { view: ReplyView; reminder?: string; fallbackHeader?: string; chatId: string } | null;
}

/** 无活跃回合命令与慢启动回执追踪（仅 3 字段）。 */
export interface SentTracker {
  opId: OpId;
  armedAtSeq: number;
  /** doneSend(ok) 返回时的 eventSeq；此后开启的空闲快照可清除本标记。 */
  sendSettledSeq: number | null;
}

/** 第二层状态：当前绑定视图（切换成功后才替换）。 */
export interface BoundView {
  readonly agentId: string;
  readonly chatId: string;
  readonly generation: number;
  observationId: number;
  view: "unknown" | "ready" | "faulted" | "archived";
  established: boolean;
  dirty: boolean;
  lastReadAt: number;
  epoch: string | null;
  title: string;
  turn: TurnCard | null;
  lastEndedTurnId: string | null;
  lastTurnSealedSeq: number;
  minValidReadSeq: number;
  sent: SentTracker | null;
  snapshotPendingIds: Set<string>;
  history: { position: HistoryPosition; messageId: string; chatId: string } | null;
}

export interface SwitchState {
  targetAgentId: string;
  opId: OpId;
  startedSeq: number;
  cardEpoch: number;
  pickerMessageId: string;
  pickerRev: number;
  chatId: string;
  pickerWorkspaceId: string | null;
}

export type TokenBinding =
  | { kind: "permission_action"; requestId: string; action: PermissionAction }
  | { kind: "question_option"; requestId: string; optionIndex: number }
  | { kind: "question_submit"; requestId: string }
  | { kind: "question_dismiss"; requestId: string };

export interface SessionState {
  persisted: PersistedStateWithInFlight;
  ops: Map<string, TargetOps>;
  requests: Map<string, RequestRecord>;
  bound: BoundView | null;
  switching: SwitchState | null;
  startupDone: boolean;
  startupLeftovers: Array<[string, PersistedInFlight]>;
  connected: boolean;
  closed: boolean;
  eventSeq: number;
  generationSeq: number;
  saveRetryPending: boolean;
  shellSeq: number;
  shellPolling: boolean;
  sessionCardEpoch: number;
  workspaceCache: WorkspaceSummary[] | null;
  workspaceCacheAt: number;
  navigationCards: Map<string, { generation: number; chatId: string }>;
  activeTokens: Map<string, TokenBinding>;
  retiredTokens: Map<string, string>;
  historyOpId: OpId | null;
}

export function normalizePersisted(raw: PersistedState): PersistedState {
  const withOpt = raw as PersistedState & {
    inFlight?: Record<string, PersistedInFlight>;
    decidedPermissions: Record<string, { decision: DecidedPermissionState; at: number }>;
  };
  return {
    ...raw,
    inFlight: { ...(withOpt.inFlight ?? {}) },
    decidedPermissions: { ...withOpt.decidedPermissions },
  };
}

let processGenerationSeq = 0;

/** 生成进程内全局单调递增的绑定代次，确保同进程重启/重建会话也能区分旧 Scope。 */
export function nextProcessGeneration(): number {
  return ++processGenerationSeq;
}

export function createBoundView(
  agentId: string,
  chatId: string,
  generation: number,
  title = "",
): BoundView {
  return {
    agentId,
    chatId,
    generation,
    observationId: 0,
    view: "unknown",
    established: false,
    dirty: false,
    lastReadAt: -Infinity,
    epoch: null,
    title: title || `Agent ${agentId.slice(0, 8)}`,
    turn: null,
    lastEndedTurnId: null,
    lastTurnSealedSeq: 0,
    minValidReadSeq: 0,
    sent: null,
    snapshotPendingIds: new Set<string>(),
    history: null,
  };
}

export function createSessionState(
  rawPersisted: PersistedState,
  connected: boolean,
): SessionState {
  const persisted = normalizePersisted(rawPersisted);
  const startupLeftovers = Object.entries(persisted.inFlight);
  let generationSeq = 0;
  let bound: BoundView | null = null;
  if (persisted.binding?.agentId) {
    generationSeq = nextProcessGeneration();
    bound = createBoundView(persisted.binding.agentId, persisted.binding.chatId, generationSeq);
  }
  return {
    persisted,
    ops: new Map<string, TargetOps>(),
    requests: new Map<string, RequestRecord>(),
    bound,
    switching: null,
    startupDone: false,
    startupLeftovers,
    connected,
    closed: false,
    eventSeq: 0,
    generationSeq,
    saveRetryPending: false,
    shellSeq: 0,
    shellPolling: false,
    sessionCardEpoch: 0,
    workspaceCache: null,
    workspaceCacheAt: 0,
    navigationCards: new Map(),
    activeTokens: new Map(),
    retiredTokens: new Map(),
    historyOpId: null,
  };
}

export function getOrCreateOps(state: SessionState, agentId: string): TargetOps {
  let ops = state.ops.get(agentId);
  if (!ops) {
    ops = {
      agentId,
      writeSlot: null,
      readSlot: null,
      inFlightSend: null,
      followUpWait: null,
      archived: false,
      archivedAtSeq: 0,
      advanceAfter: 0,
      backoffNotified: false,
    };
    state.ops.set(agentId, ops);
  }
  return ops;
}

/** 非已追踪 agent 的 hook 一律丢弃，避免污染 500 条 decidedPermissions 与 ops。 */
export function isTrackedAgent(state: SessionState, agentId: string): boolean {
  if (state.bound?.agentId === agentId || state.switching?.targetAgentId === agentId) return true;
  if (
    state.ops.has(agentId) ||
    (state.persisted.queue[agentId]?.length ?? 0) > 0 ||
    state.persisted.inFlight[agentId] !== undefined
  ) {
    return true;
  }
  for (const req of state.requests.values()) {
    if (req.agentId === agentId) return true;
  }
  return false;
}

export function claimSlot(
  state: SessionState,
  agentId: string,
  slot: "writeSlot" | "readSlot",
  opId: OpId,
): boolean {
  const ops = getOrCreateOps(state, agentId);
  if (ops[slot] !== null) return false;
  ops[slot] = opId;
  return true;
}

export function releaseSlot(
  state: SessionState,
  agentId: string,
  slot: "writeSlot" | "readSlot",
  opId: OpId,
): boolean {
  const ops = state.ops.get(agentId);
  if (!ops || ops[slot] !== opId) return false;
  ops[slot] = null;
  return true;
}

export function hasBlockingRequest(state: SessionState, agentId: string): boolean {
  for (const req of state.requests.values()) {
    if (req.agentId === agentId && (req.lifecycle === "open" || req.lifecycle === "in_flight")) {
      return true;
    }
  }
  return false;
}

export function isBusy(
  state: SessionState,
  bound: BoundView,
  opts?: { ignoreWriteOpId?: OpId },
): boolean {
  const ops = state.ops.get(bound.agentId);
  const writeHeld = ops?.writeSlot != null && ops.writeSlot !== opts?.ignoreWriteOpId;
  return (
    (bound.turn !== null && !bound.turn.sealed) ||
    bound.sent !== null ||
    (ops?.followUpWait ?? null) !== null ||
    hasBlockingRequest(state, bound.agentId) ||
    bound.snapshotPendingIds.size > 0 ||
    writeHeld
  );
}

export function canAdvanceQueue(state: SessionState, now: number): boolean {
  if (!state.startupDone || !state.connected || state.closed || state.switching !== null) {
    return false;
  }
  const bound = state.bound;
  if (!bound || bound.view !== "ready") return false;
  const ops = state.ops.get(bound.agentId);
  if (ops?.archived) return false;
  if (ops?.writeSlot != null) return false;
  if (state.persisted.inFlight[bound.agentId] !== undefined) return false;
  const q = state.persisted.queue[bound.agentId];
  if (!q || q.length === 0) return false;
  if (isBusy(state, bound)) return false;
  if (ops && now < ops.advanceAfter) return false;
  return true;
}

/**
 * 对比本地提交与领域事件的权限应答：
 * 若领域事件缺 answers / selectedActionId（如 OpenCode 仅发 { behavior: "allow" }）
 * 而本地带了答案或动作 ID，返回 "ambiguous"（无定向回执时必须写 unconfirmed，绝不盲写答案）。
 */
export function classifyPermissionResolution(
  local: AgentPermissionResponse,
  actual: AgentPermissionResponse | undefined,
): "match" | "mismatch" | "ambiguous" {
  if (!actual) return "ambiguous";
  if (actual.behavior !== local.behavior) return "mismatch";
  if (local.selectedActionId !== undefined) {
    if (actual.selectedActionId === undefined) return "ambiguous";
    if (actual.selectedActionId !== local.selectedActionId) return "mismatch";
  }
  if (local.behavior === "allow" && local.updatedInput?.answers !== undefined) {
    if (actual.behavior !== "allow" || actual.updatedInput?.answers === undefined) {
      return "ambiguous";
    }
    if (JSON.stringify(actual.updatedInput.answers) !== JSON.stringify(local.updatedInput.answers)) {
      return "mismatch";
    }
  }
  return "match";
}

/**
 * 是否武装 TargetOps.followUpWait：
 * 收窄为“目标未归档 && 决议非 deny && (plan | question | 未知类型的外部解决) && 当前未知有活跃未封口回合”。
 */
export function shouldArmFollowUpWait(
  state: SessionState,
  agentId: string,
  kind: PendingPermission["kind"] | null,
  resolutionBehavior: "allow" | "deny" | undefined,
): boolean {
  const ops = state.ops.get(agentId);
  if (ops?.archived) return false;
  if (resolutionBehavior === "deny") return false;
  if (kind !== null && kind !== "plan" && kind !== "question") return false;
  if (state.bound?.agentId === agentId && state.bound.turn && !state.bound.turn.sealed) {
    return false;
  }
  return true;
}

export function isTurnNotified(state: SessionState, agentId: string, turnId: string | null): boolean {
  if (!turnId) return false;
  const key = `${agentId}:${turnId}`;
  return state.persisted.notified.some((n) => n.key === key);
}

export type TurnStartDecision = "ignore" | "duplicate" | "backfill_id" | "new_turn";

export function classifyTurnStart(
  state: SessionState,
  bound: BoundView,
  turnId: string | null,
): TurnStartDecision {
  if (turnId !== null) {
    if (turnId === bound.lastEndedTurnId || isTurnNotified(state, bound.agentId, turnId)) {
      return "ignore";
    }
    if (bound.turn && bound.turn.id === turnId) {
      return bound.turn.sealed ? "ignore" : "duplicate";
    }
    if (bound.turn && !bound.turn.sealed && bound.turn.id === null) {
      return "backfill_id";
    }
    return "new_turn";
  }
  // 无 turnId：封口后只能靠快照或带 id 的新回合确立下一轮；当前已运行则视为重复。
  if (bound.turn) {
    return bound.turn.sealed ? "ignore" : "duplicate";
  }
  return "new_turn";
}

export type SnapshotTurnDecision =
  | "none"
  | "seal_on_idle"
  | "ignore_stale_turn"
  | "backfill_id"
  | "new_turn"
  | "keep_current";

export function classifySnapshotTurn(
  state: SessionState,
  bound: BoundView,
  activeTurnId: string | null,
  agentIsRunning: boolean,
  snapshotStartedSeq: number,
): SnapshotTurnDecision {
  if (bound.turn && !bound.turn.sealed && snapshotStartedSeq < bound.turn.startedSeq) {
    if (agentIsRunning && bound.turn.id !== null && activeTurnId === bound.turn.id) {
      return "keep_current";
    }
    return "ignore_stale_turn";
  }
  if (!agentIsRunning) {
    if (bound.turn && !bound.turn.sealed && bound.turn.startedSeq <= snapshotStartedSeq) {
      return "seal_on_idle";
    }
    return "none";
  }
  if (activeTurnId !== null) {
    if (
      activeTurnId === bound.lastEndedTurnId ||
      isTurnNotified(state, bound.agentId, activeTurnId) ||
      (bound.turn?.sealed && bound.turn.id === activeTurnId)
    ) {
      return "ignore_stale_turn";
    }
  }
  if (bound.turn?.sealed && snapshotStartedSeq <= bound.lastTurnSealedSeq) {
    return "ignore_stale_turn";
  }
  if (bound.turn && !bound.turn.sealed && bound.turn.id === null && activeTurnId !== null) {
    return "backfill_id";
  }
  if (!bound.turn || bound.turn.sealed || (activeTurnId !== null && bound.turn.id !== activeTurnId)) {
    return "new_turn";
  }
  return "keep_current";
}

/** 切换检验通过条件：仅当检验开始后该会话又被归档（archivedAtSeq > startedSeq）时拦阻。 */
export function canSwitchVerifyProceed(
  ops: TargetOps | undefined,
  verifyStartedSeq: number,
): boolean {
  if (!ops) return true;
  if (ops.archived && ops.archivedAtSeq > verifyStartedSeq) return false;
  return true;
}

export function toQueuedMessage(item: PersistedInFlight): QueuedMessage {
  return { id: item.clientMessageId ?? item.id, text: item.text, behavior: item.behavior, at: item.at };
}

export function maybeCleanupRequest(state: SessionState, rec: RequestRecord): boolean {
  if (rec.lifecycle !== "settled" && rec.lifecycle !== "archived") return false;
  if (rec.card.sendOpId !== null || rec.card.rotateOpId !== null) return false;
  if (rec.retiredCards.length > 0) return false;
  if (state.requests.get(rec.requestId) === rec) {
    state.requests.delete(rec.requestId);
    return true;
  }
  return false;
}

export function trimPersistedInMemory(
  persisted: PersistedStateWithInFlight,
  limit = RECORD_LIMIT,
): void {
  const deliveries = Object.keys(persisted.deliveries);
  if (deliveries.length > limit) {
    for (const key of deliveries.slice(0, deliveries.length - limit)) {
      delete persisted.deliveries[key];
    }
  }
  const decided = Object.keys(persisted.decidedPermissions);
  if (decided.length > limit) {
    for (const key of decided.slice(0, decided.length - limit)) {
      delete persisted.decidedPermissions[key];
    }
  }
  if (persisted.notified.length > limit) {
    persisted.notified.splice(0, persisted.notified.length - limit);
  }
}
