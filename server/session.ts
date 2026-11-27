import { randomBytes } from "node:crypto";
import type { PaseoApi } from "@getpaseo/client";
import type { AgentPermissionResponse } from "@getpaseo/protocol/agent-types";
import {
  QUEUE_LIMIT_PER_AGENT,
  RECORD_LIMIT,
  SHELL_JOB_LIMIT,
} from "./contracts.js";
import type {
  ActiveTurnBehavior,
  AgentSummary,
  Binding,
  BindingScope,
  CardAction,
  CardResponse,
  DecidedPermissionState,
  FeishuCard,
  IncomingCardAction,
  IncomingText,
  PaseoPort,
  PendingPermission,
  PendingShellCommand,
  PersistedInFlight,
  PersistedState,
  PrecheckResult,
  QueuedMessage,
  ReplyView,
  RespondPermissionResult,
  SendBehavior,
  SendOptions,
  SendResult,
  SessionController,
  SessionDeps,
  ShellJob,
  ShellStartingProbe,
  StatusSnapshot,
  TimelineEvent,
  TimelinePage,
  TimelineSubscription,
  ToastType,
  TurnEndedOutcome,
  WorkspaceSummary,
} from "./contracts.js";
import { createExecutor, type EffectDone, type StepContext } from "./executor.js";
import { HistoryReadError, readHistory, type HistoryPosition } from "./history.js";
import {
  buildFinalTurnView,
  newTurnView,
  projectTurnView,
  readIntervalElapsed,
  WRITE_INTERVAL_MS,
  writeIntervalElapsed,
} from "./live-replies.js";
import { logError, logErrorMeta, logInfo } from "./log.js";
import { readFinalText, type FinalText, type TimelineReader } from "./notifications.js";
import { toPendingPermission } from "./paseo.js";
import {
  buildActionResponse,
  buildQuestionAnswerResponse,
  buildQuestionDismissResponse,
  buildQuestionSubmitAnswers,
  buildSingleOptionAnswer,
  questionCardMode,
} from "./permissions.js";
import { describeRisk } from "./shell.js";
import {
  canAdvanceQueue,
  canSwitchVerifyProceed,
  claimSlot,
  classifyPermissionResolution,
  classifySnapshotTurn,
  classifyTurnStart,
  createBoundView,
  createSessionState,
  getOrCreateOps,
  hasBlockingRequest,
  isBusy,
  isTrackedAgent,
  maybeCleanupRequest,
  nextProcessGeneration,
  releaseSlot,
  shouldArmFollowUpWait,
  toQueuedMessage,
  trimPersistedInMemory,
  type BoundView,
  type OpId,
  type RequestRecord,
  type SessionState,
  type TargetOps,
  type TokenBinding,
  type TurnCard,
} from "./state.js";

const DEFAULT_IDLE_FLUSH_DELAY_MS = 1_500;
const DEFAULT_READ_TIMELINE_TIMEOUT_MS = 20_000;
const DEFAULT_READ_FINAL_TEXT_TIMEOUT_MS = 15_000;
const DEFAULT_CARD_WRITE_TIMEOUT_MS = 15_000;
const DEFAULT_PICKER_WRITE_TIMEOUT_MS = 10_000;
const DEFAULT_OBSERVATION_READY_TIMEOUT_MS = 10_000;
const DEFAULT_HISTORY_PAGE_TIMEOUT_MS = 10_000;
const DEFAULT_ADVANCE_BUSY_BACKOFF_MS = 500;
const DEFAULT_ADVANCE_PRECHECK_BACKOFF_MS = 1_500;
const DEFAULT_ADVANCE_SAVE_BACKOFF_MS = 2_000;
const DEFAULT_SHELL_POLL_MS = 2_000;
const WORKSPACE_CACHE_MS = 60_000;
const SHELL_LOG_TAIL = 3_000;
const NAVIGATION_CARD_LIMIT = 32;

const BEHAVIOR_LABEL: Record<SendBehavior, string> = {
  queue: "排队（本轮结束后再发）",
  steer: "插入（插进当前轮次继续跑）",
  interrupt: "打断（中断当前轮次再发）",
};

class ReadTimeoutError extends Error {
  constructor() {
    super("timeline read timed out");
  }
}

class CardTimeoutError extends Error {
  constructor() {
    super("feishu card write timed out");
  }
}

function short(id: string): string {
  return `…${id.slice(-6)}`;
}

function logErr(scope: string, err: unknown, sensitive: readonly string[] = []): void {
  logError("session.failed", err, { scope }, sensitive);
}

function logErrMeta(
  scope: string,
  err: unknown,
  fields: Record<string, string | number | boolean | undefined> = {},
  sensitive: readonly string[] = [],
): void {
  logErrorMeta("session.failed", err, { scope, ...fields }, sensitive);
}

function toast(type: ToastType, content: string): CardResponse {
  return { toast: { type, content } };
}

function mergeShellJob(prev: ShellJob, incoming: ShellJob): ShellJob {
  const endedAt = prev.endedAt ?? incoming.endedAt;
  const exitCode = prev.endedAt !== null ? (prev.exitCode ?? incoming.exitCode) : incoming.exitCode;
  const pid = incoming.pid ?? prev.pid;
  const { status: _drop, ...base } = { ...prev, ...incoming, pid, endedAt, exitCode, notified: prev.notified || incoming.notified };
  if (endedAt !== null) return base;
  const status =
    incoming.status === "running" || prev.status === "running" || pid !== null ? "running" : "starting";
  return { ...base, status };
}

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  onTimeout: () => Error | T,
  timers: Set<ReturnType<typeof setTimeout>>,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      const res = onTimeout();
      if (res instanceof Error) reject(res);
      else resolve(res);
    }, ms);
    timers.add(timer);
    promise.then(
      (value) => {
        clearTimeout(timer);
        timers.delete(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        timers.delete(timer);
        reject(err);
      },
    );
  });
}

type SessionEvent =
  | { type: "startup" }
  | { type: "close" }
  | { type: "text"; msg: IncomingText; done: () => void }
  | { type: "cardAction"; evt: IncomingCardAction; respond: (r: CardResponse) => void }
  | { type: "paseoConnection"; connected: boolean }
  | { type: "hookTurnStarted"; agentId: string; agentTitle: string; turnId: string | null }
  | {
      type: "hookTurnEnded";
      agentId: string;
      agentTitle: string;
      turnId: string | null;
      outcome: TurnEndedOutcome;
      hookPaseo?: PaseoApi;
    }
  | { type: "hookPermissionRequested"; agentId: string; agentTitle: string; permission: PendingPermission }
  | {
      type: "hookPermissionResolved";
      agentId: string;
      agentTitle: string;
      requestId: string;
      resolution?: AgentPermissionResponse;
    }
  | { type: "hookArchived"; agentId: string; agentTitle: string }
  | { type: "observationReady"; agentId: string; generation: number; observationId: number }
  | { type: "observationFailed"; agentId: string; generation: number; observationId: number }
  | { type: "observationTimeout"; agentId: string; generation: number; observationId: number }
  | { type: "timelineEvent"; agentId: string; generation: number; observationId: number; event: TimelineEvent }
  | { type: "readDue"; agentId: string; generation: number; observationId: number }
  | { type: "cardDue"; agentId: string; generation: number; turnStartedSeq: number }
  | { type: "shellPollDue" }
  | { type: "followUpWaitDue"; agentId: string; opId: OpId }
  | { type: "advanceRetryDue"; agentId: string };

type EffectLabel =
  | { kind: "precheckSend"; agentId: string; generation: number }
  | { kind: "dispatchSend"; agentId: string; generation: number; item: PersistedInFlight }
  | {
      kind: "directSend";
      agentId: string;
      generation: number;
      chatId: string;
      messageId: string;
      text: string;
      behavior?: ActiveTurnBehavior;
      fromQueueModeDirect: boolean;
    }
  | { kind: "readTimeline"; agentId: string; generation: number; observationId: number; startedSeq: number }
  | {
      kind: "readFinalText";
      agentId: string;
      generation: number;
      chatId: string;
      agentTitle: string;
      turnId: string;
      outcome: TurnEndedOutcome;
    }
  | {
      kind: "respondPermission";
      agentId: string;
      generation: number;
      requestId: string;
      chatId: string;
      fallbackMessageId: string;
      outcome: "allow" | "deny" | "answered";
      detail?: string;
      response: AgentPermissionResponse;
    }
  | {
      kind: "requestCardSend";
      agentId: string;
      requestId: string;
      generation: number;
      chatId: string;
      agentTitle: string;
      permissionKind: PendingPermission["kind"];
      summary: string;
      mappable: boolean;
    }
  | {
      kind: "requestCardRotate";
      agentId: string;
      requestId: string;
      generation: number;
      chatId: string;
      messageId: string;
      oldTokens: string[];
      newTokens: string[];
    }
  | {
      kind: "replyCardWrite";
      agentId: string;
      generation: number;
      chatId: string;
      isFinalize: boolean;
      reminder?: string;
      fallbackText?: string;
    }
  | {
      kind: "verifySwitch";
      targetAgentId: string;
      startedSeq: number;
      cardEpoch: number;
      pickerMessageId: string;
      pickerRev: number;
      chatId: string;
      pickerWorkspaceId: string | null;
    }
  | {
      kind: "pickerBuild";
      purpose: "send" | "refresh" | "sessionPicker";
      cardEpoch: number;
      chatId: string;
      pickerRev: number;
      messageId?: string;
      workspaceId?: string;
      page?: number;
      generation: number;
    }
  | {
      kind: "pickerCardWrite";
      purpose: "send" | "refresh" | "sessionPicker" | "selected";
      cardEpoch: number;
      chatId: string;
      pickerRev: number;
      messageId?: string;
      workspaceId?: string;
      newBinding?: Binding;
      generation: number;
    }
  | { kind: "readStatus"; chatId: string; generation: number }
  | { kind: "readOverview"; chatId: string; generation: number }
  | { kind: "readHistory"; chatId: string; agentId: string; generation: number; more: boolean }
  | { kind: "historyCardSend"; chatId: string; agentId: string; generation: number; position: HistoryPosition }
  | { kind: "shellResolveCwd"; chatId: string; command: string }
  | { kind: "shellConfirmCard"; pendingId: string; chatId: string }
  | { kind: "shellStart"; jobId: string; chatId: string; command: string; cwd: string }
  | { kind: "shellRecoverStarting" }
  | { kind: "shellKill"; chatId: string; job: ShellJob }
  | { kind: "shellPoll" }
  | { kind: "shellTail"; chatId: string; job: ShellJob; logNotified?: boolean }
  | { kind: "navCardSend"; chatId: string; generation: number }
  | { kind: "sendText"; chatId: string }
  | { kind: "startupDirectNotice"; agentId: string; messageId: string; chatId: string; text: string; noticeText: string }
  | { kind: "cardUpdate"; messageId: string };

interface OpRecord {
  respond?: (r: CardResponse) => void;
  done?: () => void;
  turn?: TurnCard;
}

interface PendingHistoryRequest {
  chatId: string;
  more: boolean;
  expected?: { messageId: string };
  done?: () => void;
}

export async function createSession(deps: SessionDeps): Promise<SessionController> {
  const { ownerOpenId, store: storeDep, paseo, feishu, cards } = deps;
  const now = deps.now ?? Date.now;
  const idleFlushDelayMs = deps.idleFlushDelayMs ?? DEFAULT_IDLE_FLUSH_DELAY_MS;
  const readTimelineTimeoutMs = deps.readTimelineTimeoutMs ?? DEFAULT_READ_TIMELINE_TIMEOUT_MS;
  const readFinalTextTimeoutMs = deps.readFinalTextTimeoutMs ?? DEFAULT_READ_FINAL_TEXT_TIMEOUT_MS;
  const cardWriteTimeoutMs = deps.cardWriteTimeoutMs ?? DEFAULT_CARD_WRITE_TIMEOUT_MS;
  const pickerWriteTimeoutMs = deps.pickerWriteTimeoutMs ?? DEFAULT_PICKER_WRITE_TIMEOUT_MS;
  const observationReadyTimeoutMs =
    deps.observationReadyTimeoutMs ?? DEFAULT_OBSERVATION_READY_TIMEOUT_MS;
  const historyPageTimeoutMs = deps.historyPageTimeoutMs ?? DEFAULT_HISTORY_PAGE_TIMEOUT_MS;
  const advanceBusyBackoffMs = deps.advanceBusyBackoffMs ?? DEFAULT_ADVANCE_BUSY_BACKOFF_MS;
  const advancePrecheckBackoffMs =
    deps.advancePrecheckBackoffMs ?? DEFAULT_ADVANCE_PRECHECK_BACKOFF_MS;
  const advanceSaveBackoffMs = deps.advanceSaveBackoffMs ?? DEFAULT_ADVANCE_SAVE_BACKOFF_MS;
  const cardWriteIntervalMs = deps.cardWriteIntervalMs ?? WRITE_INTERVAL_MS;
  const timelineReadIntervalMs = deps.timelineReadIntervalMs ?? 1_000;
  const shellPollMs = deps.shellPollMs ?? DEFAULT_SHELL_POLL_MS;

  const initialPersisted: PersistedState = await storeDep.load();
  const state: SessionState = createSessionState(initialPersisted, paseo.isReady());

  const opRecords = new Map<OpId, OpRecord>();
  const pendingCardResponds = new Set<(r: CardResponse) => void>();
  const pendingTextDones = new Set<() => void>();
  const notifyingShellJobs = new Set<string>();
  const timeoutTimers = new Set<ReturnType<typeof setTimeout>>();

  let activeSubscription: {
    agentId: string;
    generation: number;
    observationId: number;
    unsub: TimelineSubscription;
  } | null = null;
  let readyTimer: ReturnType<typeof setTimeout> | null = null;
  let readDueTimer: ReturnType<typeof setTimeout> | null = null;
  const cardDueTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const advanceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const followUpTimers = new Map<string, { opId: OpId; timer: ReturnType<typeof setTimeout> }>();
  let shellPollTimer: ReturnType<typeof setInterval> | null = null;

  let pickerWritingOpId: OpId | null = null;
  let pendingPickerWrite: EffectLabel | null = null;
  let pendingPickerCard: FeishuCard | null = null;
  let pendingPickerDone: (() => void) | undefined;
  const pendingHistory: PendingHistoryRequest[] = [];

  const fallbackTimelineReader: TimelineReader = {
    readTimeline: (agentId, options) => paseo.readTimeline(agentId, options),
  };

  function trackRespond(
    rawRespond: (r: CardResponse) => void,
  ): (r: CardResponse) => void {
    let called = false;
    const wrapped = (r: CardResponse): void => {
      if (called) return;
      called = true;
      pendingCardResponds.delete(wrapped);
      rawRespond(r);
    };
    pendingCardResponds.add(wrapped);
    return wrapped;
  }

  function trackDone(rawDone: () => void): () => void {
    let called = false;
    const wrapped = (): void => {
      if (called) return;
      called = true;
      pendingTextDones.delete(wrapped);
      rawDone();
    };
    pendingTextDones.add(wrapped);
    return wrapped;
  }

  function consumeDone(opId: OpId): void {
    const rec = opRecords.get(opId);
    if (!rec) return;
    const done = rec.done;
    rec.done = undefined;
    done?.();
  }

  function clearReadyTimer(): void {
    if (readyTimer !== null) {
      clearTimeout(readyTimer);
      readyTimer = null;
    }
  }

  function clearReadDueTimer(): void {
    if (readDueTimer !== null) {
      clearTimeout(readDueTimer);
      readDueTimer = null;
    }
  }

  function unsubscribeBound(): void {
    clearReadyTimer();
    clearReadDueTimer();
    if (activeSubscription) {
      try {
        activeSubscription.unsub();
      } catch (err) {
        logErr("unsubscribe timeline", err);
      }
      activeSubscription = null;
    }
  }

  function clearFollowUpWait(ops: TargetOps): void {
    ops.followUpWait = null;
    const existing = followUpTimers.get(ops.agentId);
    if (existing) {
      clearTimeout(existing.timer);
      followUpTimers.delete(ops.agentId);
    }
  }

  function armFollowUpWait(ops: TargetOps, requestId: string): void {
    if (state.closed || executor.isClosing()) return;
    clearFollowUpWait(ops);
    const opId = `fuw-${state.eventSeq}-${ops.agentId}`;
    ops.followUpWait = {
      requestId,
      opId,
      armedAtSeq: state.eventSeq,
      until: now() + idleFlushDelayMs,
    };
    const timer = setTimeout(() => {
      followUpTimers.delete(ops.agentId);
      executor.post({ type: "followUpWaitDue", agentId: ops.agentId, opId });
    }, idleFlushDelayMs);
    timer.unref();
    followUpTimers.set(ops.agentId, { opId, timer });
  }

  function scheduleAdvanceBackoff(ops: TargetOps, delayMs: number, currentTime = now()): void {
    if (state.closed || executor.isClosing()) return;
    const due = currentTime + delayMs;
    if (due > ops.advanceAfter) ops.advanceAfter = due;
    const prev = advanceTimers.get(ops.agentId);
    if (prev !== undefined) clearTimeout(prev);
    const waitMs = delayMs === 0 ? 0 : Math.max(1, ops.advanceAfter - currentTime);
    const timer = setTimeout(() => {
      advanceTimers.delete(ops.agentId);
      executor.post({ type: "advanceRetryDue", agentId: ops.agentId });
    }, waitMs);
    timer.unref();
    advanceTimers.set(ops.agentId, timer);
  }

  function clearAdvanceTimer(agentId: string): void {
    const t = advanceTimers.get(agentId);
    if (t !== undefined) {
      clearTimeout(t);
      advanceTimers.delete(agentId);
    }
  }

  function ensureShellPoller(): void {
    if (state.closed || executor.isClosing() || shellPollTimer !== null) return;
    if (!state.persisted.shellJobs.some((j) => j.endedAt === null && j.status !== "starting")) return;
    shellPollTimer = setInterval(() => {
      executor.post({ type: "shellPollDue" });
    }, shellPollMs);
    shellPollTimer.unref();
  }

  function stopShellPoller(): void {
    if (shellPollTimer !== null) {
      clearInterval(shellPollTimer);
      shellPollTimer = null;
    }
  }

  function clearAllTimers(): void {
    clearReadyTimer();
    clearReadDueTimer();
    stopShellPoller();
    for (const t of cardDueTimers.values()) clearTimeout(t);
    cardDueTimers.clear();
    for (const t of advanceTimers.values()) clearTimeout(t);
    advanceTimers.clear();
    for (const entry of followUpTimers.values()) clearTimeout(entry.timer);
    followUpTimers.clear();
    for (const t of timeoutTimers) clearTimeout(t);
    timeoutTimers.clear();
  }

  function mintToken(): string {
    return randomBytes(8).toString("hex");
  }

  function rememberRetiredToken(token: string, reason: string): void {
    state.retiredTokens.set(token, reason);
    if (state.retiredTokens.size > RECORD_LIMIT) {
      const oldest = state.retiredTokens.keys().next();
      if (!oldest.done) state.retiredTokens.delete(oldest.value);
    }
  }

  function retireTokenSet(tokens: Iterable<string>, cardTokens: Set<string>, reason: string): void {
    for (const token of tokens) {
      if (state.activeTokens.delete(token)) {
        rememberRetiredToken(token, reason);
      }
      cardTokens.delete(token);
    }
  }

  function revokeRequestTokens(rec: RequestRecord, reason: string): void {
    retireTokenSet([...rec.card.tokens], rec.card.tokens, reason);
  }

  function rememberNavigation(messageId: string, chatId: string, gen: number): void {
    state.navigationCards.set(messageId, { generation: gen, chatId });
    if (state.navigationCards.size > NAVIGATION_CARD_LIMIT) {
      const oldest = state.navigationCards.keys().next();
      if (!oldest.done) state.navigationCards.delete(oldest.value);
    }
  }

  function emitSendText(
    ctx: StepContext<EffectLabel>,
    chatId: string,
    text: string,
    sensitive: readonly string[] = [text],
    done?: () => void,
  ): void {
    if (ctx.isClosed() || state.closed) return;
    if (!chatId) {
      done?.();
      return;
    }
    const opId = ctx.nextOpId();
    if (done) opRecords.set(opId, { done });
    ctx.effect({
      opId,
      label: { kind: "sendText", chatId },
      run: async () => {
        try {
          await feishu.sendText(chatId, text);
        } catch (err) {
          logErrMeta(`sendText to ${short(chatId)}`, err, { textLength: text.length }, [text, ...sensitive]);
        }
      },
    });
  }

  function emitCardUpdate(
    ctx: StepContext<EffectLabel>,
    messageId: string,
    card: FeishuCard,
  ): void {
    if (ctx.isClosed() || state.closed) return;
    const opId = ctx.nextOpId();
    ctx.effect({
      opId,
      label: { kind: "cardUpdate", messageId },
      run: () =>
        withTimeout(
          feishu.updateCard(messageId, card),
          cardWriteTimeoutMs,
          () => new CardTimeoutError(),
          timeoutTimers,
        ),
    });
  }

  function buildInteractiveRequestCard(
    rec: RequestRecord,
    validationError?: string,
  ): { card: FeishuCard; newTokens: string[] } {
    const { permission, agentTitle } = rec;
    const newTokens: string[] = [];
    const reg = (binding: TokenBinding): string => {
      const token = mintToken();
      newTokens.push(token);
      rec.card.tokens.add(token);
      state.activeTokens.set(token, binding);
      return token;
    };

    if (permission.kind === "question" && permission.questions) {
      const questions = permission.questions;
      const mode = questionCardMode(questions);
      const optionTokens: string[] = [];
      let submitToken: string | undefined;
      if (mode === "buttons" || mode === "buttons_with_other") {
        questions[0]!.options.forEach((_, optionIndex) => {
          optionTokens.push(reg({ kind: "question_option", requestId: rec.requestId, optionIndex }));
        });
      }
      if (mode === "buttons_with_other" || mode === "form") {
        submitToken = reg({ kind: "question_submit", requestId: rec.requestId });
      }
      const dismissToken = reg({ kind: "question_dismiss", requestId: rec.requestId });
      return {
        newTokens,
        card: cards.question({
          permission,
          agentTitle,
          ...(optionTokens.length > 0 ? { optionTokens } : {}),
          ...(submitToken ? { submitToken } : {}),
          dismissToken,
          ...(validationError ? { validationError } : {}),
        }),
      };
    }

    const actions = permission.actions ?? [];
    const pairs = actions.map((action) => ({
      action,
      token: reg({ kind: "permission_action", requestId: rec.requestId, action }),
    }));
    return {
      newTokens,
      card: cards.permission({ permission, agentTitle, actions: pairs }),
    };
  }

  function createEmptyRequestCard(chatId: string, generation: number): RequestRecord["card"] {
    return {
      chatId,
      displayGeneration: generation,
      status: "none",
      messageId: null,
      sendOpId: null,
      rotateOpId: null,
      tokens: new Set(),
      pendingRotate: null,
      pendingFinalCard: null,
      finalCard: null,
    };
  }

  function moveActiveCardToRetired(rec: RequestRecord, reason: string): void {
    const oldCard = rec.card;
    if (oldCard.sendOpId !== null || oldCard.rotateOpId !== null) {
      const finalCard =
        oldCard.finalCard ??
        cards.permissionResolved({
          agentTitle: rec.agentTitle,
          outcome: "expired",
          detail: reason,
        });
      rec.retiredCards.push({
        messageId: oldCard.messageId,
        sendOpId: oldCard.sendOpId,
        rotateOpId: oldCard.rotateOpId,
        finalCard,
      });
    }
  }

  async function ensureRequestCard(
    ctx: StepContext<EffectLabel>,
    bound: BoundView,
    agentTitle: string,
    permission: PendingPermission,
    options: { backfill: boolean; forceNew?: boolean },
  ): Promise<void> {
    if (state.persisted.decidedPermissions[permission.requestId]) return;
    const ops = getOrCreateOps(state, bound.agentId);
    if (ops.archived || bound.view === "archived") return;

    let rec = state.requests.get(permission.requestId);
    if (rec) {
      if (rec.lifecycle === "in_flight" || rec.lifecycle === "settled" || rec.lifecycle === "archived") {
        return;
      }
      if (
        !options.forceNew &&
        rec.card.displayGeneration === bound.generation &&
        (rec.card.status === "sending" ||
          rec.card.status === "active" ||
          rec.card.status === "rotating" ||
          rec.card.status === "fallback_text")
      ) {
        return;
      }
      // 跨代次重回（A->B->A）或旧卡已 expired：若旧卡仍有在途 send/rotate，移入 retiredCards 保底覆盖（A3）。
      revokeRequestTokens(rec, "卡片已过期");
      moveActiveCardToRetired(rec, "会话已切换");
      rec.agentTitle = agentTitle;
      rec.permission = permission;
      rec.lastClickedToken = null;
      rec.card = createEmptyRequestCard(bound.chatId, bound.generation);
    } else {
      rec = {
        requestId: permission.requestId,
        agentId: bound.agentId,
        agentTitle,
        permission,
        createdSeq: state.eventSeq,
        lifecycle: "open",
        activeOpId: null,
        lastClickedToken: null,
        submitted: null,
        observedResolution: null,
        card: createEmptyRequestCard(bound.chatId, bound.generation),
        retiredCards: [],
      };
      state.requests.set(permission.requestId, rec);
    }

    const notifyKey = `perm:${permission.requestId}`;
    if (!state.persisted.notified.some((n) => n.key === notifyKey)) {
      state.persisted.notified.push({ key: notifyKey, at: now() });
      trimPersistedInMemory(state.persisted);
      const saved = await ctx.save();
      if (!saved) state.saveRetryPending = true;
    }

    // 再复核仍在 open & 同代次（save 期间外部 resolved / archived / switch 已可能改变 lifecycle）
    if (
      state.closed ||
      ctx.isClosed() ||
      rec.lifecycle !== "open" ||
      state.persisted.decidedPermissions[permission.requestId] ||
      ops.archived ||
      state.bound !== bound
    ) {
      maybeCleanupRequest(state, rec);
      return;
    }

    const noticeCard = cards.notice({
      title: permission.kind === "question" ? "Paseo · 需要回答" : "Paseo · 需要操作",
      text: `**${rec.agentTitle}**\n\n${permission.summary}\n\n请回 Paseo ${permission.kind === "question" ? "回答" : "处理"}。`,
    });
    const primaryCard = permission.mappable
      ? buildInteractiveRequestCard(rec).card
      : noticeCard;

    const sendOpId = ctx.nextOpId();
    rec.card.status = "sending";
    rec.card.sendOpId = sendOpId;

    ctx.effect({
      opId: sendOpId,
      label: {
        kind: "requestCardSend",
        agentId: rec.agentId,
        requestId: rec.requestId,
        generation: bound.generation,
        chatId: bound.chatId,
        agentTitle: rec.agentTitle,
        permissionKind: permission.kind,
        summary: permission.summary,
        mappable: permission.mappable,
      },
      run: async (): Promise<{ messageId: string; usedNoticeFallback: boolean }> => {
        try {
          const messageId = await withTimeout(
            feishu.sendCard(bound.chatId, primaryCard),
            cardWriteTimeoutMs,
            () => new CardTimeoutError(),
            timeoutTimers,
          );
          return { messageId, usedNoticeFallback: !permission.mappable };
        } catch (err) {
          logErrMeta("permission card send", err);
          if (!permission.mappable) throw err;
          const fallbackId = await withTimeout(
            feishu.sendCard(bound.chatId, noticeCard),
            cardWriteTimeoutMs,
            () => new CardTimeoutError(),
            timeoutTimers,
          );
          return { messageId: fallbackId, usedNoticeFallback: true };
        }
      },
    });
  }

  function rotateRequestCard(
    ctx: StepContext<EffectLabel>,
    rec: RequestRecord,
    validationError?: string,
  ): void {
    if (rec.lifecycle !== "open" || rec.card.status === "expired" || rec.card.status === "finalized") {
      return;
    }
    const cardMessageId = rec.card.messageId;
    if (rec.card.status === "sending" || rec.card.status === "rotating" || !cardMessageId) {
      rec.card.pendingRotate = { validationError };
      return;
    }
    // t_clicked 在触发前已被退休，因此当前 rec.card.tokens 仅含未点击旧按钮 token。
    const oldTokens = [...rec.card.tokens];
    const { card, newTokens } = buildInteractiveRequestCard(rec, validationError);
    const rotateOpId = ctx.nextOpId();
    rec.card.status = "rotating";
    rec.card.rotateOpId = rotateOpId;
    rec.card.pendingRotate = null;

    ctx.effect({
      opId: rotateOpId,
      label: {
        kind: "requestCardRotate",
        agentId: rec.agentId,
        requestId: rec.requestId,
        generation: rec.card.displayGeneration,
        chatId: rec.card.chatId,
        messageId: cardMessageId,
        oldTokens,
        newTokens,
      },
      run: () =>
        withTimeout(
          feishu.updateCard(cardMessageId, card),
          cardWriteTimeoutMs,
          () => new CardTimeoutError(),
          timeoutTimers,
        ),
    });
  }

  async function settleRequest(
    ctx: StepContext<EffectLabel>,
    rec: RequestRecord,
    decision: DecidedPermissionState,
    cardOutcome: "allow" | "deny" | "answered" | "resolved_elsewhere" | "unconfirmed",
    detail?: string,
    opts?: { externalAgentTitle?: string; fallbackMessageId?: string },
  ): Promise<void> {
    if (rec.lifecycle === "settled") return;
    // 先取并清空 activeOpId，彻底隔离在途残留回调（T07 / 审阅 #4）。
    rec.activeOpId = null;
    rec.observedResolution = null;
    rec.submitted = null;
    const wasExpired = rec.lifecycle === "archived" || rec.card.status === "expired";
    rec.lifecycle = "settled";
    if (rec.lastClickedToken && state.retiredTokens.has(rec.lastClickedToken)) {
      state.retiredTokens.set(rec.lastClickedToken, wasExpired ? "卡片已过期" : "该请求已处理");
    }
    rec.lastClickedToken = null;

    revokeRequestTokens(rec, wasExpired ? "卡片已过期" : "该请求已处理");
    if (state.bound?.agentId === rec.agentId) {
      state.bound.snapshotPendingIds.delete(rec.requestId);
      if (state.bound.sent?.sendSettledSeq != null && !state.ops.get(rec.agentId)?.archived) {
        state.bound.dirty = true;
      }
    }

    if (!state.persisted.decidedPermissions[rec.requestId]) {
      state.persisted.decidedPermissions[rec.requestId] = { decision, at: now() };
      trimPersistedInMemory(state.persisted);
      const saved = await ctx.save();
      if (!saved) state.saveRetryPending = true;
      if (ctx.isClosed()) {
        maybeCleanupRequest(state, rec);
        return;
      }
    }

    const title = opts?.externalAgentTitle || rec.agentTitle;
    const finalCard = cards.permissionResolved({
      agentTitle: title,
      outcome: cardOutcome,
      ...(detail !== undefined ? { detail } : {}),
    });

    if (!wasExpired) {
      rec.card.finalCard = finalCard;
      rec.card.pendingRotate = null;
      const targetMsgId = rec.card.messageId ?? opts?.fallbackMessageId ?? null;
      if (targetMsgId && rec.card.status !== "finalized") {
        rec.card.status = "finalized";
        emitCardUpdate(ctx, targetMsgId, finalCard);
      } else if (rec.card.status === "sending") {
        rec.card.pendingFinalCard = finalCard;
      }
    }
    maybeCleanupRequest(state, rec);
  }

  function expireAgentRequests(
    ctx: StepContext<EffectLabel>,
    agentId: string,
    reason: string,
    mode: "switch" | "archive",
  ): void {
    for (const rec of [...state.requests.values()]) {
      if (rec.agentId !== agentId) continue;
      if (rec.lifecycle !== "open" && rec.lifecycle !== "in_flight") continue;
      if (mode === "archive") rec.lifecycle = "archived";
      revokeRequestTokens(rec, "卡片已过期");
      rec.card.pendingRotate = null;
      const expiredCard = cards.permissionResolved({
        agentTitle: rec.agentTitle,
        outcome: "expired",
        detail: reason,
      });
      rec.card.finalCard = expiredCard;
      rec.card.status = "expired";
      if (rec.card.messageId) {
        emitCardUpdate(ctx, rec.card.messageId, expiredCard);
      } else if (rec.card.sendOpId !== null) {
        rec.card.pendingFinalCard = expiredCard;
      }
      for (const retired of rec.retiredCards) {
        retired.finalCard = expiredCard;
        if (retired.messageId) emitCardUpdate(ctx, retired.messageId, expiredCard);
      }
      maybeCleanupRequest(state, rec);
    }
  }

  function createTurnCardObj(
    turnId: string | null,
    title: string,
    startedSeq: number,
  ): TurnCard {
    const timestamp = now();
    return {
      id: turnId,
      sealed: false,
      messageId: null,
      creationFailed: false,
      startedSeq,
      startedAt: timestamp,
      view: newTurnView(title, timestamp),
      writingOpId: null,
      lastWriteAt: -Infinity,
      pendingView: null,
      finalizePending: null,
    };
  }

  function clearTurnCardDue(agentId: string, generation: number, startedSeq: number): void {
    const key = `${agentId}:${generation}:${startedSeq}`;
    const timer = cardDueTimers.get(key);
    if (timer !== undefined) {
      clearTimeout(timer);
      cardDueTimers.delete(key);
    }
  }

  function abandonTurn(bound: BoundView): void {
    if (!bound.turn) return;
    clearTurnCardDue(bound.agentId, bound.generation, bound.turn.startedSeq);
    bound.turn.pendingView = null;
    bound.turn.sealed = true;
    bound.turn = null;
  }

  function drainTurnCardWrite(
    ctx: StepContext<EffectLabel>,
    agentId: string,
    generation: number,
    chatId: string,
    turn: TurnCard,
  ): void {
    if (turn.writingOpId !== null || state.closed || ctx.isClosed()) return;

    if (turn.finalizePending) {
      const fin = turn.finalizePending;
      turn.finalizePending = null;
      turn.pendingView = null;
      const fallbackHeader = fin.reminder ?? fin.fallbackHeader;
      const fallbackText =
        fallbackHeader !== undefined
          ? `${fallbackHeader}${fin.view.text ? `\n${fin.view.text}` : ""}`
          : undefined;
      if (turn.creationFailed) {
        if (fallbackText !== undefined) emitSendText(ctx, fin.chatId, fallbackText);
        return;
      }
      const opId = ctx.nextOpId();
      turn.writingOpId = opId;
      opRecords.set(opId, { turn });
      const card = cards.reply(fin.view);
      const existingId = turn.messageId;
      ctx.effect({
        opId,
        label: {
          kind: "replyCardWrite",
          agentId,
          generation,
          chatId: fin.chatId,
          isFinalize: true,
          ...(fin.reminder !== undefined ? { reminder: fin.reminder } : {}),
          ...(fallbackText !== undefined ? { fallbackText } : {}),
        },
        run: () =>
          withTimeout<string | void>(
            existingId ? feishu.updateCard(existingId, card) : feishu.sendCard(fin.chatId, card),
            cardWriteTimeoutMs,
            () => new CardTimeoutError(),
            timeoutTimers,
          ),
      });
      return;
    }

    if (
      !turn.pendingView ||
      turn.sealed ||
      turn.creationFailed ||
      state.bound?.turn !== turn ||
      state.bound?.agentId !== agentId ||
      state.bound.generation !== generation
    ) {
      turn.pendingView = null;
      return;
    }

    const currentTime = now();
    if (!writeIntervalElapsed(turn.lastWriteAt, currentTime, cardWriteIntervalMs)) {
      const key = `${agentId}:${generation}:${turn.startedSeq}`;
      if (!cardDueTimers.has(key)) {
        const delay = Math.max(0, turn.lastWriteAt + cardWriteIntervalMs - currentTime);
        const timer = setTimeout(() => {
          cardDueTimers.delete(key);
          executor.post({ type: "cardDue", agentId, generation, turnStartedSeq: turn.startedSeq });
        }, delay);
        timer.unref();
        cardDueTimers.set(key, timer);
      }
      return;
    }

    const view = turn.pendingView;
    turn.pendingView = null;
    turn.lastWriteAt = currentTime;
    const opId = ctx.nextOpId();
    turn.writingOpId = opId;
    opRecords.set(opId, { turn });
    const card = cards.reply(view);
    const existingId = turn.messageId;
    ctx.effect({
      opId,
      label: {
        kind: "replyCardWrite",
        agentId,
        generation,
        chatId,
        isFinalize: false,
      },
      run: () =>
        withTimeout<string | void>(
          existingId ? feishu.updateCard(existingId, card) : feishu.sendCard(chatId, card),
          cardWriteTimeoutMs,
          () => new CardTimeoutError(),
          timeoutTimers,
        ),
    });
  }

  function queueTurnCardWrite(ctx: StepContext<EffectLabel>, bound: BoundView, turn: TurnCard): void {
    if (turn.sealed || turn.creationFailed) return;
    turn.pendingView = { ...turn.view };
    drainTurnCardWrite(ctx, bound.agentId, bound.generation, bound.chatId, turn);
  }

  function finalizeTurnCard(
    ctx: StepContext<EffectLabel>,
    bound: BoundView,
    turn: TurnCard,
    view: ReturnType<typeof buildFinalTurnView>["view"],
    reminder?: string,
    fallbackHeader?: string,
  ): void {
    clearTurnCardDue(bound.agentId, bound.generation, turn.startedSeq);
    turn.sealed = true;
    turn.pendingView = null;
    turn.finalizePending = {
      view,
      ...(reminder !== undefined ? { reminder } : {}),
      ...(fallbackHeader !== undefined ? { fallbackHeader } : {}),
      chatId: bound.chatId,
    };
    drainTurnCardWrite(ctx, bound.agentId, bound.generation, bound.chatId, turn);
  }

  function faultBound(ctx: StepContext<EffectLabel>, bound: BoundView, phase: string): void {
    if (state.bound !== bound) return;
    unsubscribeBound();
    bound.view = "faulted";
    bound.established = false;
    bound.dirty = false;
    if (bound.turn && !bound.turn.sealed) {
      bound.turn.view = { ...bound.turn.view, phase, incomplete: true, updatedAt: now() };
      queueTurnCardWrite(ctx, bound, bound.turn);
    }
  }

  function startObservation(ctx: StepContext<EffectLabel>, bound: BoundView): void {
    if (state.closed || ctx.isClosed() || !state.connected || !paseo.isReady()) return;
    const ops = getOrCreateOps(state, bound.agentId);
    if (ops.archived || bound.view === "archived") return;

    unsubscribeBound();
    bound.observationId += 1;
    const obsId = bound.observationId;
    const gen = bound.generation;
    const agentId = bound.agentId;
    bound.established = false;
    bound.dirty = false;
    bound.view = "unknown";

    let unsub: TimelineSubscription;
    try {
      unsub = paseo.subscribeTimeline(agentId, (event) => {
        executor.post({ type: "timelineEvent", agentId, generation: gen, observationId: obsId, event });
      });
    } catch (err) {
      logErr("subscribeTimeline", err);
      faultBound(ctx, bound, "观察中断，状态待核对（不会自动重发）");
      return;
    }

    activeSubscription = { agentId, generation: gen, observationId: obsId, unsub };
    readyTimer = setTimeout(() => {
      readyTimer = null;
      executor.post({ type: "observationTimeout", agentId, generation: gen, observationId: obsId });
    }, observationReadyTimeoutMs);
    readyTimer.unref();

    void unsub.ready.then(
      () => executor.post({ type: "observationReady", agentId, generation: gen, observationId: obsId }),
      () => executor.post({ type: "observationFailed", agentId, generation: gen, observationId: obsId }),
    );
  }

  function scheduleRead(ctx: StepContext<EffectLabel>, bound: BoundView): void {
    if (state.closed || ctx.isClosed() || !state.connected || state.bound !== bound) return;
    const ops = getOrCreateOps(state, bound.agentId);
    if (ops.archived || !bound.established || !bound.dirty || bound.view === "faulted" || bound.view === "archived") {
      return;
    }
    if (ops.readSlot !== null) return;

    const currentTime = now();
    if (!readIntervalElapsed(bound.lastReadAt, currentTime, timelineReadIntervalMs)) {
      if (readDueTimer === null) {
        const delay = Math.max(0, bound.lastReadAt + timelineReadIntervalMs - currentTime);
        const obsId = bound.observationId;
        const gen = bound.generation;
        const agentId = bound.agentId;
        readDueTimer = setTimeout(() => {
          readDueTimer = null;
          executor.post({ type: "readDue", agentId, generation: gen, observationId: obsId });
        }, delay);
        readDueTimer.unref();
      }
      return;
    }

    const opId = ctx.nextOpId();
    if (!claimSlot(state, bound.agentId, "readSlot", opId)) return;
    bound.dirty = false;
    bound.lastReadAt = currentTime;
    clearReadDueTimer();

    ctx.effect({
      opId,
      label: {
        kind: "readTimeline",
        agentId: bound.agentId,
        generation: bound.generation,
        observationId: bound.observationId,
        startedSeq: state.eventSeq,
      },
      run: () =>
        withTimeout(
          paseo.readTimeline(bound.agentId, {
            direction: "tail",
            projection: "projected",
            limit: 50,
          }),
          readTimelineTimeoutMs,
          () => new ReadTimeoutError(),
          timeoutTimers,
        ),
    });
  }

  function tryAdvance(ctx: StepContext<EffectLabel>): void {
    if (state.closed || ctx.isClosed()) return;
    const currentTime = now();
    if (!canAdvanceQueue(state, currentTime)) {
      // 若仅受 advanceAfter 退避阻塞且尚未挂定时器（例如测试时钟调整或切回唤醒），确保定时唤醒。
      const bound = state.bound;
      if (bound && state.startupDone && state.connected && !state.closed && bound.view === "ready") {
        const ops = state.ops.get(bound.agentId);
        const q = state.persisted.queue[bound.agentId];
        if (
          ops &&
          !ops.archived &&
          q &&
          q.length > 0 &&
          currentTime < ops.advanceAfter &&
          !advanceTimers.has(bound.agentId)
        ) {
          scheduleAdvanceBackoff(ops, Math.max(1, ops.advanceAfter - currentTime), currentTime);
        }
      }
      return;
    }
    const bound = state.bound!;
    const opId = ctx.nextOpId();
    if (!claimSlot(state, bound.agentId, "writeSlot", opId)) return;
    ctx.effect({
      opId,
      label: { kind: "precheckSend", agentId: bound.agentId, generation: bound.generation },
      run: () =>
        paseo.precheckAgent(bound.agentId, {
          abortIfPendingPermissions: true,
          requireIdle: true,
        }),
    });
  }

  function stepTail(ctx: StepContext<EffectLabel>): void {
    const bound = state.bound;
    if (bound && state.connected && bound.established && bound.dirty) {
      scheduleRead(ctx, bound);
    }
    tryAdvance(ctx);
  }

  async function handleArchived(
    ctx: StepContext<EffectLabel>,
    agentId: string,
    agentTitle: string,
  ): Promise<void> {
    const ops = getOrCreateOps(state, agentId);
    const alreadyArchived = ops.archived;
    ops.archived = true;
    ops.archivedAtSeq = state.eventSeq;
    clearFollowUpWait(ops);
    clearAdvanceTimer(agentId);

    expireAgentRequests(ctx, agentId, "会话已归档", "archive");

    let targetChatId = state.persisted.binding?.chatId ?? "";
    if (state.bound?.agentId === agentId) {
      targetChatId = state.bound.chatId;
      unsubscribeBound();
      if (state.bound.turn && !state.bound.turn.sealed) {
        clearTurnCardDue(state.bound.agentId, state.bound.generation, state.bound.turn.startedSeq);
        state.bound.turn.sealed = true;
        state.bound.turn.pendingView = null;
      }
      state.bound.turn = null;
      state.bound.sent = null;
      state.bound.snapshotPendingIds.clear();
      state.bound.view = "archived";
      state.bound.established = false;
      state.bound.dirty = false;
    }

    const dropped = [...(state.persisted.queue[agentId] ?? [])];
    let queueClearSaveFailed = false;
    if (dropped.length > 0) {
      delete state.persisted.queue[agentId];
      const saved = await ctx.save();
      if (!saved) {
        state.saveRetryPending = true;
        queueClearSaveFailed = true;
      }
      if (ctx.isClosed()) return;
    }

    if (alreadyArchived && dropped.length === 0) return;

    const title = agentTitle || agentId.slice(0, 8);
    if (targetChatId) {
      emitSendText(ctx, targetChatId, `${title} 已归档，当前绑定不可用，请重新选择会话。`);
      if (state.persisted.inFlight[agentId] !== undefined) {
        emitSendText(
          ctx,
          targetChatId,
          "注：有 1 条消息在归档前已开始发送，结果将在返回后告知（若已被 Paseo 受理，该会话可能已自动取消归档）。",
        );
      }
      if (dropped.length > 0) {
        const lines = dropped
          .map((q, i) => `${i + 1}. ${q.text.replace(/\s+/g, " ").slice(0, 200)}`)
          .join("\n");
        const suffix = queueClearSaveFailed ? "\n（注意：状态写盘失败，重启后已清空队列可能恢复，请检查磁盘）" : "";
        emitSendText(
          ctx,
          targetChatId,
          `以下 ${dropped.length} 条排队消息因会话归档已清空，未发出：\n${lines}${suffix}`,
        );
      }
    }
  }

  function wakeBoundOnStaleSlotRelease(ctx: StepContext<EffectLabel>, agentId: string, kind: "readSlot" | "writeSlot", reason?: string): void {
    const bound = state.bound;
    if (!bound || bound.agentId !== agentId) return;
    const ops = state.ops.get(agentId);
    if (ops?.archived || bound.view === "archived") return;
    if (kind === "readSlot") {
      if (state.connected && bound.established && bound.dirty && bound.view !== "faulted") {
        scheduleRead(ctx, bound);
      }
      return;
    }
    if (reason === "unknown") {
      bound.view = "unknown";
      bound.dirty = true;
      if (state.connected) {
        if (bound.established) scheduleRead(ctx, bound);
        else startObservation(ctx, bound);
      }
      return;
    }
    if (reason === "precheck_failed" || reason === "busy" || reason === "pending_permission") {
      bound.dirty = true;
      if (state.connected && bound.established) scheduleRead(ctx, bound);
      stepTail(ctx);
      return;
    }
    if (bound.view === "ready") {
      stepTail(ctx);
    } else if (state.connected && bound.established) {
      bound.dirty = true;
      scheduleRead(ctx, bound);
    }
  }

  // ───────── Picker 串行写入队列（含 10s 超时防永久阻塞）─────────

  function dispatchPickerBuild(
    ctx: StepContext<EffectLabel>,
    input: {
      purpose: "send" | "refresh" | "sessionPicker";
      cardEpoch: number;
      chatId: string;
      pickerRev: number;
      messageId?: string;
      workspaceId?: string;
      page?: number;
      generation: number;
    },
    done?: () => void,
  ): void {
    const connectedAtStart = state.connected && paseo.isReady();
    const cachedWorkspaces =
      connectedAtStart &&
      input.purpose === "sessionPicker" &&
      state.workspaceCache !== null &&
      now() - state.workspaceCacheAt < WORKSPACE_CACHE_MS
        ? state.workspaceCache
        : null;
    const opId = ctx.nextOpId();
    if (done) opRecords.set(opId, { done });
    ctx.effect({
      opId,
      label: { kind: "pickerBuild", ...input },
      run: async () => {
        if (!connectedAtStart) return { connected: false, workspaces: [] as WorkspaceSummary[] };
        if (cachedWorkspaces !== null) {
          return { connected: true, workspaces: cachedWorkspaces };
        }
        try {
          const workspaces = await paseo.listWorkspaces();
          return { connected: true, workspaces };
        } catch (err) {
          logErr("listWorkspaces", err);
          return { connected: false, workspaces: [] as WorkspaceSummary[] };
        }
      },
    });
  }

  function enqueuePickerWrite(
    ctx: StepContext<EffectLabel>,
    label: Extract<EffectLabel, { kind: "pickerCardWrite" }>,
    card: FeishuCard,
    done?: () => void,
  ): void {
    if (pickerWritingOpId !== null) {
      pendingPickerDone?.();
      pendingPickerWrite = label;
      pendingPickerCard = card;
      pendingPickerDone = done;
      return;
    }
    startPickerWrite(ctx, label, card, done);
  }

  function startPickerWrite(
    ctx: StepContext<EffectLabel>,
    label: Extract<EffectLabel, { kind: "pickerCardWrite" }>,
    card: FeishuCard,
    done?: () => void,
  ): void {
    const opId = ctx.nextOpId();
    pickerWritingOpId = opId;
    if (done) opRecords.set(opId, { done });
    ctx.effect({
      opId,
      label,
      run: async () => {
        if (label.purpose === "send") {
          return withTimeout(
            feishu.sendCard(label.chatId, card),
            pickerWriteTimeoutMs,
            () => new CardTimeoutError(),
            timeoutTimers,
          );
        }
        await withTimeout(
          feishu.updateCard(label.messageId!, card),
          pickerWriteTimeoutMs,
          () => new CardTimeoutError(),
          timeoutTimers,
        );
        return label.messageId!;
      },
    });
  }

  // ───────── History 串行队列 ─────────

  function dispatchNextHistory(ctx: StepContext<EffectLabel>): void {
    if (state.historyOpId !== null) return;
    const next = pendingHistory.shift();
    if (!next) return;
    const { chatId, more, expected, done } = next;
    const bound = state.bound;
    if (state.switching || !bound || bound.view === "archived" || state.ops.get(bound.agentId)?.archived) {
      emitSendText(
        ctx,
        chatId,
        state.switching
          ? "切换中，请稍后重新查询历史。"
          : bound
            ? "当前会话不可用（已归档），无法读取历史。"
            : "当前未绑定会话，请先选择会话。",
        [],
        done,
      );
      dispatchNextHistory(ctx);
      return;
    }
    if (expected && (!bound.history || bound.history.messageId !== expected.messageId || bound.history.chatId !== chatId)) {
      emitSendText(ctx, chatId, "历史卡片已过期，请重新发送 /history。", [], done);
      dispatchNextHistory(ctx);
      return;
    }
    if (more && !bound.history) {
      emitSendText(ctx, chatId, "尚无历史位置，请先发送 /history。", [], done);
      dispatchNextHistory(ctx);
      return;
    }
    if (!state.connected || !paseo.isReady()) {
      emitSendText(ctx, chatId, "Paseo 未连接，历史未读取。", [], done);
      dispatchNextHistory(ctx);
      return;
    }

    const opId = ctx.nextOpId();
    state.historyOpId = opId;
    if (done) opRecords.set(opId, { done });
    const prevPos = more ? bound.history!.position : null;
    const gen = bound.generation;
    const agentId = bound.agentId;
    const scopeSnapshot: BindingScope = { generation: gen, agentId, chatId: bound.chatId };

    ctx.effect({
      opId,
      label: { kind: "readHistory", chatId, agentId, generation: gen, more },
      run: async () => {
        const agent = await paseo.refreshAgent(agentId);
        if (state.closed || state.bound?.generation !== gen || state.bound.agentId !== agentId) {
          return { kind: "discard" as const };
        }
        if (!agent || agent.archived) {
          return { kind: "unavailable" as const, archived: Boolean(agent?.archived) };
        }
        const pagedPort: PaseoPort = {
          ...paseo,
          readTimeline: (id, opts) =>
            withTimeout(
              paseo.readTimeline(id, opts),
              historyPageTimeoutMs,
              () => new HistoryReadError("历史读取超时，请稍后重试。"),
              timeoutTimers,
            ),
        };
        const candidate = await readHistory(
          pagedPort,
          scopeSnapshot,
          prevPos,
          () =>
            !state.closed &&
            !executor.isClosing() &&
            state.switching === null &&
            state.bound?.generation === gen &&
            state.bound.agentId === agentId,
        );
        if (!candidate) return { kind: "discard" as const };
        return { kind: "ok" as const, agent, candidate };
      },
    });
  }

  // ───────── Shell 处理 ─────────

  function appendShellJobInMemory(job: ShellJob): void {
    if (state.persisted.shellJobs.some((j) => j.id === job.id)) return;
    state.persisted.shellJobs.push(job);
    if (state.persisted.shellJobs.length > SHELL_JOB_LIMIT) {
      const over = state.persisted.shellJobs.length - SHELL_JOB_LIMIT;
      const doomed = new Set(
        state.persisted.shellJobs.filter((j) => j.endedAt !== null).slice(0, over).map((j) => j.id),
      );
      state.persisted.shellJobs = state.persisted.shellJobs.filter((j) => !doomed.has(j.id));
    }
  }

  function upsertShellJobInMemory(job: ShellJob): void {
    const idx = state.persisted.shellJobs.findIndex((j) => j.id === job.id);
    if (idx >= 0) {
      state.persisted.shellJobs[idx] = mergeShellJob(state.persisted.shellJobs[idx]!, job);
      return;
    }
    appendShellJobInMemory(job);
  }

  function dispatchShellStart(
    ctx: StepContext<EffectLabel>,
    input: { jobId: string; chatId: string; command: string; cwd: string; done?: () => void },
  ): void {
    const startOpId = ctx.nextOpId();
    if (input.done) opRecords.set(startOpId, { done: input.done });
    ctx.effect({
      opId: startOpId,
      label: { kind: "shellStart", jobId: input.jobId, chatId: input.chatId, command: input.command, cwd: input.cwd },
      run: () =>
        deps.shell.start({
          id: input.jobId,
          command: input.command,
          cwd: input.cwd,
          chatId: input.chatId,
        }),
    });
  }

  function dispatchShellPoll(ctx: StepContext<EffectLabel>): void {
    if (state.shellPolling || state.closed || ctx.isClosed()) return;
    const unfinished = state.persisted.shellJobs.filter((j) => j.endedAt === null && j.status !== "starting");
    if (unfinished.length === 0) {
      stopShellPoller();
      return;
    }
    state.shellPolling = true;
    const opId = ctx.nextOpId();
    ctx.effect({
      opId,
      label: { kind: "shellPoll" },
      run: async () =>
        Promise.all(
          unfinished.map((job) =>
            deps.shell.poll(job).catch((err: unknown) => {
              logErr("shell poll", err);
              return job;
            }),
          ),
        ),
    });
  }

  function sendShellResultEffect(
    ctx: StepContext<EffectLabel>,
    job: ShellJob,
    markNotifiedAfter: boolean,
  ): void {
    const opId = ctx.nextOpId();
    ctx.effect({
      opId,
      label: { kind: "shellTail", chatId: job.chatId, job, logNotified: markNotifiedAfter },
      run: async () => {
        const output = await deps.shell.readTail(job, SHELL_LOG_TAIL).catch(() => "");
        try {
          await feishu.sendCard(job.chatId, cards.shellResult({ job, output }));
          return { cardOk: true, delivered: true };
        } catch (err) {
          logErrMeta("shell result card", err, { jobId: job.id }, [job.command]);
          const textOk = await feishu
            .sendText(
              job.chatId,
              `#${job.id} 结果卡片发送失败；退出码 ${job.exitCode ?? "未知"}，日志：${job.logPath}`,
            )
            .then(
              () => true,
              () => false,
            );
          return { cardOk: false, delivered: textOk };
        }
      },
    });
  }

  // ───────── 命令处理（步骤内执行）─────────

  async function handleCommand(
    ctx: StepContext<EffectLabel>,
    msg: IncomingText,
    first: string,
    args: string[],
    cmd: string,
    done: () => void,
  ): Promise<void> {
    if (first === "/help" || first === "/history") {
      logInfo("session.routed", { messageId: msg.messageId, action: first === "/help" ? "help" : "history" });
      state.persisted.deliveries[msg.messageId] = { state: "rejected", at: now() };
      trimPersistedInMemory(state.persisted);
      if (!(await ctx.save())) state.saveRetryPending = true;
      if (ctx.isClosed()) return;

      if (first === "/help") {
        if (args.length) {
          emitSendText(ctx, msg.chatId, "用法：/help", [], done);
          return;
        }
        const gen = state.bound?.generation ?? 0;
        const opId = ctx.nextOpId();
        opRecords.set(opId, { done });
        ctx.effect({
          opId,
          label: { kind: "navCardSend", chatId: msg.chatId, generation: gen },
          run: () => feishu.sendCard(msg.chatId, cards.help({ commands: false })),
        });
        return;
      }

      if (!args.length || (args.length === 1 && args[0] === "more")) {
        pendingHistory.push({ chatId: msg.chatId, more: args.length === 1, done });
        dispatchNextHistory(ctx);
      } else {
        emitSendText(ctx, msg.chatId, "用法：/history 或 /history more", [], done);
      }
      return;
    }

    if (first === "/behavior") {
      state.persisted.deliveries[msg.messageId] = { state: "rejected", at: now() };
      trimPersistedInMemory(state.persisted);
      if (args.length === 0) {
        if (!(await ctx.save())) state.saveRetryPending = true;
        if (ctx.isClosed()) return;
        const lines = (Object.keys(BEHAVIOR_LABEL) as SendBehavior[])
          .map((k) => `${k === state.persisted.sendBehavior ? "**→**" : "　"} \`${k}\` ${BEHAVIOR_LABEL[k]}`)
          .join("\n");
        emitSendText(
          ctx,
          msg.chatId,
          `忙时新消息的处理方式：\n${lines}\n\n用 /behavior queue|steer|interrupt 切换。\n注意：桌面端同时操作同一会话存在并发窗口，刚到达的请求或新回合可能被当次发送覆盖。`,
          [],
          done,
        );
        return;
      }
      const value = args[0];
      if (value !== "queue" && value !== "steer" && value !== "interrupt") {
        if (!(await ctx.save())) state.saveRetryPending = true;
        if (ctx.isClosed()) return;
        emitSendText(ctx, msg.chatId, "用法：/behavior queue|steer|interrupt", [], done);
        return;
      }
      const prevBehavior = state.persisted.sendBehavior;
      state.persisted.sendBehavior = value;
      if (!(await ctx.save())) {
        state.persisted.sendBehavior = prevBehavior;
        if (ctx.isClosed()) return;
        emitSendText(ctx, msg.chatId, "状态写盘失败，忙时处理方式未切换，请稍后重试。", [], done);
        return;
      }
      if (ctx.isClosed()) return;
      emitSendText(ctx, msg.chatId, `已切换为：${BEHAVIOR_LABEL[value]}`, [], done);
      return;
    }

    if (first === "/queue") {
      state.persisted.deliveries[msg.messageId] = { state: "rejected", at: now() };
      trimPersistedInMemory(state.persisted);
      const agentId = state.bound?.agentId ?? state.persisted.binding?.agentId;
      if (!agentId) {
        if (!(await ctx.save())) state.saveRetryPending = true;
        if (ctx.isClosed()) return;
        emitSendText(ctx, msg.chatId, "当前未绑定会话，没有队列。", [], done);
        return;
      }
      if (args[0] === "clear") {
        const prevQueue = state.persisted.queue[agentId];
        const removed = prevQueue?.length ?? 0;
        delete state.persisted.queue[agentId];
        if (!(await ctx.save())) {
          if (prevQueue) state.persisted.queue[agentId] = prevQueue;
          if (ctx.isClosed()) return;
          emitSendText(ctx, msg.chatId, "状态写盘失败，排队消息未清空。", [], done);
          return;
        }
        if (ctx.isClosed()) return;
        emitSendText(ctx, msg.chatId, `已清空 ${removed} 条排队消息。`, [], done);
        return;
      }
      if (!(await ctx.save())) state.saveRetryPending = true;
      if (ctx.isClosed()) return;
      if (args.length > 0) {
        emitSendText(ctx, msg.chatId, "用法：/queue 或 /queue clear", [], done);
        return;
      }
      const queue = state.persisted.queue[agentId] ?? [];
      if (queue.length === 0) {
        emitSendText(
          ctx,
          msg.chatId,
          `队列为空。当前方式：${BEHAVIOR_LABEL[state.persisted.sendBehavior]}`,
          [],
          done,
        );
        return;
      }
      const lines = queue
        .map((q, i) => `${i + 1}. ${q.text.replace(/\s+/g, " ").slice(0, 80)}`)
        .join("\n");
      emitSendText(
        ctx,
        msg.chatId,
        `排队中 ${queue.length} 条（本轮结束后逐条发送）：\n${lines}\n\n用 /queue clear 清空。`,
        [],
        done,
      );
      return;
    }

    if (first === "/shell") {
      state.persisted.deliveries[msg.messageId] = { state: "rejected", at: now() };
      trimPersistedInMemory(state.persisted);
      if (!(await ctx.save())) state.saveRetryPending = true;
      if (ctx.isClosed()) return;

      const rest = cmd.slice(first.length).trim();
      if (rest === "") {
        const recent = state.persisted.shellJobs.slice(-5).reverse();
        const usage = "用法：/shell <命令>｜/shell log <id>｜/shell kill <id>";
        if (recent.length === 0) {
          emitSendText(ctx, msg.chatId, `还没有 shell 任务。\n${usage}`, [], done);
          return;
        }
        const lines = recent.map((j) => {
          const st =
            j.endedAt === null
              ? j.status === "starting"
                ? "启动中"
                : "运行中"
              : j.exitCode === null
                ? "已结束（无退出码）"
                : `退出码 ${j.exitCode}`;
          return `#${j.id} ${st}｜${j.command.replace(/\s+/g, " ").slice(0, 60)}`;
        });
        emitSendText(ctx, msg.chatId, `最近 ${recent.length} 条：\n${lines.join("\n")}\n\n${usage}`, [], done);
        return;
      }

      const [word, ...tail] = rest.split(/\s+/);
      if ((word === "log" || word === "kill") && tail.length === 1) {
        const job = state.persisted.shellJobs.find((j) => j.id === tail[0]);
        if (!job) {
          emitSendText(ctx, msg.chatId, `没有 #${tail[0]} 这条记录。发 /shell 看最近的任务。`, [], done);
          return;
        }
        if (word === "log") {
          const opId = ctx.nextOpId();
          opRecords.set(opId, { done });
          ctx.effect({
            opId,
            label: { kind: "shellTail", chatId: msg.chatId, job },
            run: async () => {
              const output = await deps.shell.readTail(job, SHELL_LOG_TAIL).catch(() => "");
              try {
                await feishu.sendCard(msg.chatId, cards.shellResult({ job, output }));
              } catch (err) {
                logErrMeta("shell result card", err, { jobId: job.id }, [job.command]);
                await feishu
                  .sendText(
                    msg.chatId,
                    `#${job.id} 结果卡片发送失败；退出码 ${job.exitCode ?? "未知"}，日志：${job.logPath}`,
                  )
                  .catch(() => undefined);
              }
              return { cardOk: true };
            },
          });
          return;
        }
        const opId = ctx.nextOpId();
        opRecords.set(opId, { done });
        ctx.effect({
          opId,
          label: { kind: "shellKill", chatId: msg.chatId, job },
          run: async () => {
            const settled = await deps.shell.poll(job).catch(() => job);
            if (settled.endedAt !== null) return { outcome: "already_ended" as const, settled };
            const res = await deps.shell.kill(settled);
            return { outcome: res.ok ? ("signaled" as const) : res.reason, settled };
          },
        });
        return;
      }

      const agentId = state.bound?.agentId ?? state.persisted.binding?.agentId ?? null;
      const canLookupCwd = Boolean(agentId && state.connected && paseo.isReady());
      const opId = ctx.nextOpId();
      opRecords.set(opId, { done });
      ctx.effect({
        opId,
        label: { kind: "shellResolveCwd", chatId: msg.chatId, command: rest },
        run: async (): Promise<{ cwd: string; workspaces?: WorkspaceSummary[] }> => {
          if (!canLookupCwd || !agentId) return { cwd: deps.defaultCwd };
          try {
            const workspaces = await paseo.listWorkspaces();
            const holder = workspaces.find((w) => w.agents.some((a) => a.id === agentId));
            return { cwd: holder?.directory ?? deps.defaultCwd, workspaces };
          } catch (err) {
            logErr("shell cwd", err);
            return { cwd: deps.defaultCwd };
          }
        },
      });
      return;
    }

    if (cmd === "/sessions" || cmd === "/status" || cmd === "/overview") {
      const action = cmd === "/sessions" ? "picker" : cmd === "/overview" ? "overview" : "status";
      logInfo("session.routed", { messageId: msg.messageId, action });
      state.persisted.deliveries[msg.messageId] = { state: "rejected", at: now() };
      trimPersistedInMemory(state.persisted);
      if (!(await ctx.save())) state.saveRetryPending = true;
      if (ctx.isClosed()) return;

      if (action === "picker") {
        if (state.switching) {
          emitSendText(ctx, msg.chatId, "切换中，请稍后选择会话。", [], done);
          return;
        }
        const cardEpoch = ++state.sessionCardEpoch;
        const pickerRev = (state.persisted.binding?.pickerRevision ?? 0) + 1;
        dispatchPickerBuild(
          ctx,
          {
            purpose: "send",
            cardEpoch,
            chatId: msg.chatId,
            pickerRev,
            page: 0,
            generation: state.bound?.generation ?? 0,
          },
          done,
        );
        return;
      }

      if (action === "overview") {
        const gen = state.bound?.generation ?? 0;
        const connectedAtStart = state.connected && paseo.isReady();
        const opId = ctx.nextOpId();
        opRecords.set(opId, { done });
        ctx.effect({
          opId,
          label: { kind: "readOverview", chatId: msg.chatId, generation: gen },
          run: async () => {
            const [status, agents] = await Promise.all([
              paseo.readStatus(),
              connectedAtStart
                ? paseo.listAgents().catch((err: unknown) => {
                    logErr("listAgents", err);
                    return [] as AgentSummary[];
                  })
                : Promise.resolve([] as AgentSummary[]),
            ]);
            return { status, agents };
          },
        });
        return;
      }

      if (!state.bound) {
        emitSendText(
          ctx,
          msg.chatId,
          state.switching ? "切换中，请稍后查询状态。" : "当前未绑定会话，请先选择会话。",
          [],
          done,
        );
        return;
      }
      if (!state.connected || !paseo.isReady()) {
        emitSendText(ctx, msg.chatId, "Paseo 未连接，无法读取当前会话状态。", [], done);
        return;
      }
      const gen = state.bound.generation;
      const agentId = state.bound.agentId;
      const opId = ctx.nextOpId();
      opRecords.set(opId, { done });
      ctx.effect({
        opId,
        label: { kind: "readStatus", chatId: msg.chatId, generation: gen },
        run: () => paseo.refreshAgent(agentId),
      });
    }
  }

  // ───────── 普通文字路由（§5.2）─────────

  async function handleTextStep(
    ctx: StepContext<EffectLabel>,
    msg: IncomingText,
    done: () => void,
  ): Promise<void> {
    if (state.closed || ctx.isClosed()) {
      logInfo("session.message.ignored", { messageId: msg.messageId, reason: "closed" });
      done();
      return;
    }
    if (state.persisted.deliveries[msg.messageId]) {
      logInfo("session.message.ignored", {
        messageId: msg.messageId,
        reason: "duplicate",
        deliveryState: state.persisted.deliveries[msg.messageId]?.state,
      });
      done();
      return;
    }

    const cmd = msg.text.trim();
    const parts = cmd.split(/\s+/);
    const first = parts[0] ?? "";
    const args = parts.slice(1);
    if (
      first === "/help" ||
      first === "/history" ||
      first === "/behavior" ||
      first === "/queue" ||
      first === "/shell" ||
      cmd === "/sessions" ||
      cmd === "/status" ||
      cmd === "/overview"
    ) {
      await handleCommand(ctx, msg, first, args, cmd, done);
      return;
    }

    // 1. 切换中
    if (state.switching !== null) {
      logInfo("session.routed", { messageId: msg.messageId, action: "switching" });
      state.persisted.deliveries[msg.messageId] = { state: "rejected", at: now() };
      trimPersistedInMemory(state.persisted);
      if (!(await ctx.save())) state.saveRetryPending = true;
      if (ctx.isClosed()) return;
      emitSendText(ctx, msg.chatId, "切换中：此消息未发送，请切换后重发。", [], done);
      return;
    }

    // 2. 未绑定
    const bound = state.bound;
    if (!bound) {
      logInfo("session.routed", { messageId: msg.messageId, action: "picker", reason: "unbound" });
      state.persisted.deliveries[msg.messageId] = { state: "rejected", at: now() };
      trimPersistedInMemory(state.persisted);
      if (!(await ctx.save())) state.saveRetryPending = true;
      if (ctx.isClosed()) return;
      const cardEpoch = ++state.sessionCardEpoch;
      const pickerRev = (state.persisted.binding?.pickerRevision ?? 0) + 1;
      dispatchPickerBuild(
        ctx,
        { purpose: "send", cardEpoch, chatId: msg.chatId, pickerRev, page: 0, generation: 0 },
        done,
      );
      return;
    }

    logInfo("session.routed", {
      messageId: msg.messageId,
      action: "forward",
      agentId: short(bound.agentId),
      paseoConnected: state.connected && paseo.isReady(),
    });

    // 3. Paseo 未连接
    if (!state.connected || !paseo.isReady()) {
      state.persisted.deliveries[msg.messageId] = { state: "rejected", at: now() };
      trimPersistedInMemory(state.persisted);
      if (!(await ctx.save())) state.saveRetryPending = true;
      if (ctx.isClosed()) return;
      emitSendText(ctx, msg.chatId, "Paseo 未连接，消息未发送", [], done);
      return;
    }

    const ops = getOrCreateOps(state, bound.agentId);

    // 4. 已归档
    if (ops.archived || bound.view === "archived") {
      state.persisted.deliveries[msg.messageId] = { state: "rejected", at: now() };
      trimPersistedInMemory(state.persisted);
      if (!(await ctx.save())) state.saveRetryPending = true;
      if (ctx.isClosed()) return;
      emitSendText(ctx, msg.chatId, "当前会话不可用（已归档），消息未发送，请重新选择会话。", [], done);
      return;
    }

    const sendBehavior = state.persisted.sendBehavior;
    const busyNow = isBusy(state, bound);
    const agentQueue = state.persisted.queue[bound.agentId] ?? [];

    // 5–7. steer / interrupt 非 ready 或 writeSlot/inFlight 占用
    if (sendBehavior !== "queue") {
      if (ops.writeSlot !== null || state.persisted.inFlight[bound.agentId] !== undefined) {
        state.persisted.deliveries[msg.messageId] = { state: "rejected", at: now() };
        trimPersistedInMemory(state.persisted);
        if (!(await ctx.save())) state.saveRetryPending = true;
        if (ctx.isClosed()) return;
        emitSendText(ctx, msg.chatId, "上一条消息仍在发送中，本条未发送，请稍候。", [], done);
        return;
      }
      if (bound.view === "faulted") {
        state.persisted.deliveries[msg.messageId] = { state: "rejected", at: now() };
        trimPersistedInMemory(state.persisted);
        if (!(await ctx.save())) state.saveRetryPending = true;
        if (ctx.isClosed()) return;
        startObservation(ctx, bound);
        emitSendText(ctx, msg.chatId, "动态回复观察中断，正在重新同步，本条未发送，请稍后重试。", [], done);
        return;
      }
      if (bound.view === "unknown") {
        state.persisted.deliveries[msg.messageId] = { state: "rejected", at: now() };
        trimPersistedInMemory(state.persisted);
        if (!(await ctx.save())) state.saveRetryPending = true;
        if (ctx.isClosed()) return;
        emitSendText(ctx, msg.chatId, "动态回复观察尚未就绪，消息未发送，请稍后重试。", [], done);
        return;
      }
      // Rule 10: steer 对未决审批/提问拒发并带 abortIfPendingPermissions；interrupt 保留原生打断（允许在未决审批下按用户显式命令打断）
      if (sendBehavior === "steer" && (hasBlockingRequest(state, bound.agentId) || bound.snapshotPendingIds.size > 0)) {
        state.persisted.deliveries[msg.messageId] = { state: "rejected", at: now() };
        trimPersistedInMemory(state.persisted);
        if (!(await ctx.save())) state.saveRetryPending = true;
        if (ctx.isClosed()) return;
        emitSendText(ctx, msg.chatId, "当前有待处理请求，为避免误清除请求未以 steer 发送；请先处理请求或使用 /behavior interrupt。", [], done);
        return;
      }

      const opId = ctx.nextOpId();
      if (!claimSlot(state, bound.agentId, "writeSlot", opId)) {
        done();
        return;
      }
      const ts = now();
      // 仅当不是向已存在未封口活跃回合注入 steer 时，才设 bound.sent（R3 #1 修复 3 秒永久死锁）。
      const activeUnsealedTurn = bound.turn !== null && !bound.turn.sealed;
      if (!(sendBehavior === "steer" && activeUnsealedTurn)) {
        bound.sent = { opId, armedAtSeq: state.eventSeq, sendSettledSeq: null };
      }
      const explicitBehavior = busyNow ? sendBehavior : undefined;
      const inFlightItem: PersistedInFlight = {
        id: msg.messageId,
        text: msg.text,
        behavior: explicitBehavior ?? "interrupt",
        at: ts,
        clientMessageId: msg.messageId,
        origin: "direct_immediate",
      };
      ops.inFlightSend = {
        opId,
        source: "direct",
        chatId: msg.chatId,
        text: msg.text,
        messageId: msg.messageId,
        fromQueueModeDirect: false,
      };
      state.persisted.deliveries[msg.messageId] = { state: "claimed", at: ts };
      state.persisted.inFlight[bound.agentId] = inFlightItem;
      trimPersistedInMemory(state.persisted);
      const saved = await ctx.save();
      if (!saved) {
        if (state.persisted.inFlight[bound.agentId]?.id === msg.messageId) {
          delete state.persisted.inFlight[bound.agentId];
        }
        delete state.persisted.deliveries[msg.messageId];
        if (ops.inFlightSend?.opId === opId) ops.inFlightSend = null;
        if (bound.sent?.opId === opId) bound.sent = null;
        releaseSlot(state, bound.agentId, "writeSlot", opId);
        state.saveRetryPending = true;
        if (ctx.isClosed()) return;
        emitSendText(ctx, msg.chatId, "状态写盘失败，消息未发送，请稍后重试。", [msg.text], done);
        return;
      }
      if (ctx.isClosed()) {
        if (ops.inFlightSend?.opId === opId) ops.inFlightSend = null;
        if (bound.sent?.opId === opId) bound.sent = null;
        releaseSlot(state, bound.agentId, "writeSlot", opId);
        return;
      }

      opRecords.set(opId, { done });
      ctx.effect({
        opId,
        label: {
          kind: "directSend",
          agentId: bound.agentId,
          generation: bound.generation,
          chatId: msg.chatId,
          messageId: msg.messageId,
          text: msg.text,
          behavior: explicitBehavior,
          fromQueueModeDirect: false,
        },
        run: () =>
          paseo.send(bound.agentId, msg.text, explicitBehavior, {
            ...(sendBehavior === "steer" ? { abortIfPendingPermissions: true } : {}),
            messageId: msg.messageId,
          }),
      });
      return;
    }

    // 8. queue 模式且非就绪 / 忙 / 队列非空 / 在途有消息 -> 入队
    if (
      bound.view !== "ready" ||
      busyNow ||
      agentQueue.length > 0 ||
      state.persisted.inFlight[bound.agentId] !== undefined
    ) {
      const effectiveDepth =
        agentQueue.length + (ops.inFlightSend?.fromQueueModeDirect ? 1 : 0);
      if (effectiveDepth >= QUEUE_LIMIT_PER_AGENT) {
        state.persisted.deliveries[msg.messageId] = { state: "rejected", at: now() };
        trimPersistedInMemory(state.persisted);
        if (!(await ctx.save())) state.saveRetryPending = true;
        if (ctx.isClosed()) return;
        emitSendText(
          ctx,
          msg.chatId,
          `队列已满（上限 ${QUEUE_LIMIT_PER_AGENT} 条），本条未加入。先发 /queue 查看或清空。`,
          [],
          done,
        );
        return;
      }

      const ts = now();
      const queuedItem: QueuedMessage = {
        id: msg.messageId,
        text: msg.text,
        behavior: "steer",
        at: ts,
      };
      const queue = state.persisted.queue[bound.agentId] ?? (state.persisted.queue[bound.agentId] = []);
      queue.push(queuedItem);
      state.persisted.deliveries[msg.messageId] = { state: "accepted", at: ts };
      trimPersistedInMemory(state.persisted);

      const saved = await ctx.save();
      if (!saved) {
        // 关键确认写盘失败：立即回滚内存队列与去重终态，绝不谎报已排队。
        queue.pop();
        if (queue.length === 0) delete state.persisted.queue[bound.agentId];
        state.persisted.deliveries[msg.messageId] = { state: "rejected", at: now() };
        state.saveRetryPending = true;
        if (ctx.isClosed()) return;
        emitSendText(ctx, msg.chatId, "状态写盘失败，消息未入队，请稍后重试。", [msg.text], done);
        return;
      }
      if (ctx.isClosed()) return;

      logInfo("session.forward.queued", {
        messageId: msg.messageId,
        agentId: short(bound.agentId),
        depth: queue.length,
      });
      emitSendText(
        ctx,
        msg.chatId,
        `已排队（第 ${queue.length} 条），本轮结束后发送。发 /queue 可查看。`,
        [msg.text],
        done,
      );
      return;
    }

    // 9. queue 模式且完全空闲就绪 -> 写 inFlight + stable clientMessageId 后直发（与出队同轨，关闭/崩溃不静默丢失）
    const opId = ctx.nextOpId();
    if (!claimSlot(state, bound.agentId, "writeSlot", opId)) {
      done();
      return;
    }
    const ts = now();
    const inFlightItem: PersistedInFlight = {
      id: msg.messageId,
      text: msg.text,
      behavior: "steer",
      at: ts,
      clientMessageId: msg.messageId,
      origin: "queue",
    };
    bound.sent = { opId, armedAtSeq: state.eventSeq, sendSettledSeq: null };
    ops.inFlightSend = {
      opId,
      source: "direct",
      chatId: msg.chatId,
      text: msg.text,
      messageId: msg.messageId,
      fromQueueModeDirect: true,
    };
    state.persisted.deliveries[msg.messageId] = { state: "claimed", at: ts };
    state.persisted.inFlight[bound.agentId] = inFlightItem;
    trimPersistedInMemory(state.persisted);
    const saved = await ctx.save();
    if (!saved) {
      if (state.persisted.inFlight[bound.agentId]?.id === msg.messageId) {
        delete state.persisted.inFlight[bound.agentId];
      }
      delete state.persisted.deliveries[msg.messageId];
      if (ops.inFlightSend?.opId === opId) ops.inFlightSend = null;
      if (bound.sent?.opId === opId) bound.sent = null;
      releaseSlot(state, bound.agentId, "writeSlot", opId);
      state.saveRetryPending = true;
      if (ctx.isClosed()) return;
      emitSendText(ctx, msg.chatId, "状态写盘失败，消息未发送，请稍后重试。", [msg.text], done);
      return;
    }
    if (ctx.isClosed()) {
      if (ops.inFlightSend?.opId === opId) ops.inFlightSend = null;
      if (bound.sent?.opId === opId) bound.sent = null;
      releaseSlot(state, bound.agentId, "writeSlot", opId);
      return;
    }

    opRecords.set(opId, { done });
    ctx.effect({
      opId,
      label: {
        kind: "directSend",
        agentId: bound.agentId,
        generation: bound.generation,
        chatId: msg.chatId,
        messageId: msg.messageId,
        text: msg.text,
        behavior: "steer",
        fromQueueModeDirect: true,
      },
      run: () =>
        paseo.send(bound.agentId, msg.text, "steer", {
          abortIfPendingPermissions: true,
          requireIdle: true,
          messageId: msg.messageId,
        }),
    });
  }

  // ───────── 卡片动作步骤 ─────────

  async function handleCardActionStep(
    ctx: StepContext<EffectLabel>,
    evt: IncomingCardAction,
    respond: (r: CardResponse) => void,
  ): Promise<void> {
    if (state.closed || ctx.isClosed()) {
      respond(toast("error", "服务已关闭"));
      return;
    }
    const action = evt.action;
    const binding = state.persisted.binding;

    switch (action.action) {
      case "navigate": {
        const nav = state.navigationCards.get(evt.messageId);
        const curGen = state.bound?.generation ?? 0;
        if (!nav || nav.generation !== curGen || nav.chatId !== evt.chatId || state.switching !== null) {
          respond(toast("warning", "卡片已过期，请重新打开 /help"));
          return;
        }
        respond(toast("loading", "正在打开…"));
        const dest = action.destination;
        if (dest === "sessions") {
          const cardEpoch = ++state.sessionCardEpoch;
          const pickerRev = (binding?.pickerRevision ?? 0) + 1;
          dispatchPickerBuild(ctx, {
            purpose: "send",
            cardEpoch,
            chatId: evt.chatId,
            pickerRev,
            page: 0,
            generation: curGen,
          });
        } else if (dest === "overview") {
          const connectedAtStart = state.connected && paseo.isReady();
          ctx.effect({
            opId: ctx.nextOpId(),
            label: { kind: "readOverview", chatId: evt.chatId, generation: curGen },
            run: async () => ({
              status: await paseo.readStatus(),
              agents: connectedAtStart
                ? await paseo.listAgents().catch(() => [] as AgentSummary[])
                : ([] as AgentSummary[]),
            }),
          });
        } else if (dest === "status") {
          if (!state.bound) {
            emitSendText(ctx, evt.chatId, "当前未绑定会话，请先选择会话。");
            return;
          }
          if (!state.connected || !paseo.isReady()) {
            emitSendText(ctx, evt.chatId, "Paseo 未连接，无法读取当前会话状态。");
            return;
          }
          const aid = state.bound.agentId;
          ctx.effect({
            opId: ctx.nextOpId(),
            label: { kind: "readStatus", chatId: evt.chatId, generation: state.bound.generation },
            run: () => paseo.refreshAgent(aid),
          });
        } else if (dest === "history") {
          pendingHistory.push({ chatId: evt.chatId, more: false });
          dispatchNextHistory(ctx);
        } else {
          ctx.effect({
            opId: ctx.nextOpId(),
            label: { kind: "navCardSend", chatId: evt.chatId, generation: curGen },
            run: () => feishu.sendCard(evt.chatId, cards.help({ commands: dest === "commands" })),
          });
        }
        return;
      }

      case "history_page": {
        respond(toast("loading", "正在读取历史…"));
        pendingHistory.push({
          chatId: evt.chatId,
          more: !action.latest,
          expected: { messageId: evt.messageId },
        });
        dispatchNextHistory(ctx);
        return;
      }

      case "select_workspace": {
        if (binding && evt.chatId !== binding.chatId) {
          respond(toast("error", "无操作权限"));
          return;
        }
        if (!binding || binding.pickerMessageId !== evt.messageId || binding.pickerRevision !== action.pickerRevision) {
          respond(toast("warning", "卡片已过期，请重新打开"));
          return;
        }
        if (state.switching) {
          respond(toast("loading", "正在切换，请稍候"));
          return;
        }
        respond(toast("loading", "正在打开…"));
        const cardEpoch = ++state.sessionCardEpoch;
        dispatchPickerBuild(ctx, {
          purpose: "sessionPicker",
          cardEpoch,
          chatId: evt.chatId,
          pickerRev: action.pickerRevision,
          messageId: evt.messageId,
          workspaceId: action.workspaceId,
          generation: state.bound?.generation ?? 0,
        });
        return;
      }

      case "back_workspaces": {
        if (binding && evt.chatId !== binding.chatId) {
          respond(toast("error", "无操作权限"));
          return;
        }
        if (!binding || binding.pickerMessageId !== evt.messageId || binding.pickerRevision !== action.pickerRevision) {
          respond(toast("warning", "卡片已过期，请重新打开"));
          return;
        }
        if (state.switching) {
          respond(toast("loading", "正在切换，请稍候"));
          return;
        }
        respond(toast("loading", "正在返回…"));
        const cardEpoch = ++state.sessionCardEpoch;
        const nextRev = binding.pickerRevision + 1;
        dispatchPickerBuild(ctx, {
          purpose: "send",
          cardEpoch,
          chatId: evt.chatId,
          pickerRev: nextRev,
          page: 0,
          generation: state.bound?.generation ?? 0,
        });
        return;
      }

      case "refresh_agents":
      case "page_agents": {
        if (state.switching) {
          respond(toast("loading", "正在切换，请稍候"));
          return;
        }
        if (binding && evt.chatId !== binding.chatId) {
          respond(toast("error", "无操作权限"));
          return;
        }
        if (!binding || binding.pickerMessageId !== evt.messageId || binding.pickerRevision !== action.pickerRevision) {
          respond(toast("warning", "卡片已过期，请重新打开"));
          return;
        }
        respond(toast("loading", "正在刷新…"));
        const cardEpoch = ++state.sessionCardEpoch;
        dispatchPickerBuild(ctx, {
          purpose: "refresh",
          cardEpoch,
          chatId: binding.chatId,
          pickerRev: binding.pickerRevision,
          messageId: evt.messageId,
          page: action.action === "page_agents" ? action.page : 0,
          generation: state.bound?.generation ?? 0,
        });
        return;
      }

      case "select_agent": {
        if (binding && evt.chatId !== binding.chatId) {
          respond(toast("error", "无操作权限"));
          return;
        }
        if (!binding || binding.pickerMessageId !== evt.messageId || binding.pickerRevision !== action.pickerRevision) {
          respond(toast("warning", "卡片已过期，请重新打开"));
          return;
        }
        const targetOps = state.ops.get(action.agentId);
        const boundIsArchived = Boolean(
          state.bound?.agentId === action.agentId &&
            (state.bound.view === "archived" || targetOps?.archived),
        );
        if (binding.agentId === action.agentId && !boundIsArchived) {
          respond(toast("info", "已是当前会话，无需切换"));
          return;
        }
        if (state.switching) {
          respond(toast("loading", "正在切换，请稍候"));
          return;
        }
        if (!state.connected || !paseo.isReady()) {
          respond(toast("error", "Paseo 未连接，消息未发送"));
          return;
        }
        const opId = ctx.nextOpId();
        const cardEpoch = ++state.sessionCardEpoch;
        state.switching = {
          targetAgentId: action.agentId,
          opId,
          startedSeq: state.eventSeq,
          cardEpoch,
          pickerMessageId: evt.messageId,
          pickerRev: action.pickerRevision,
          chatId: binding.chatId,
          pickerWorkspaceId: binding.pickerWorkspaceId,
        };
        respond(toast("loading", "正在切换会话…"));
        ctx.effect({
          opId,
          label: {
            kind: "verifySwitch",
            targetAgentId: action.agentId,
            startedSeq: state.eventSeq,
            cardEpoch,
            pickerMessageId: evt.messageId,
            pickerRev: action.pickerRevision,
            chatId: binding.chatId,
            pickerWorkspaceId: binding.pickerWorkspaceId,
          },
          run: () => paseo.refreshAgent(action.agentId),
        });
        return;
      }

      case "shell_confirm":
      case "shell_cancel": {
        const pendingShell = state.persisted.shellPending;
        if (!pendingShell || pendingShell.id !== action.id) {
          respond(toast("info", "这条确认已失效"));
          return;
        }
        if (evt.chatId !== pendingShell.chatId) {
          respond(toast("error", "无操作权限"));
          return;
        }
        if (action.action === "shell_cancel") {
          state.persisted.shellPending = null;
          const saved = await ctx.save();
          if (!saved) {
            state.persisted.shellPending = pendingShell;
            if (ctx.isClosed()) return;
            respond(toast("error", "状态写盘失败，请稍后重试"));
            return;
          }
          if (ctx.isClosed()) return;
          emitSendText(ctx, pendingShell.chatId, "已取消，未执行。");
          respond(toast("success", "已取消"));
          return;
        }
        const ts = now();
        const jobId = `${ts.toString(36)}-${++state.shellSeq}`;
        const startingJob: ShellJob = {
          id: jobId,
          command: pendingShell.command,
          cwd: pendingShell.cwd,
          chatId: pendingShell.chatId,
          startedAt: ts,
          endedAt: null,
          exitCode: null,
          pid: null,
          logPath: deps.shell.logPath(jobId),
          notified: false,
          status: "starting",
        };
        const prevJobs = [...state.persisted.shellJobs];
        state.persisted.shellPending = null;
        appendShellJobInMemory(startingJob);
        const saved = await ctx.save();
        if (!saved) {
          state.persisted.shellPending = pendingShell;
          state.persisted.shellJobs = prevJobs;
          if (ctx.isClosed()) return;
          respond(toast("error", "状态写盘失败，请稍后重试"));
          return;
        }
        if (ctx.isClosed()) return;
        respond(toast("loading", "正在执行…"));
        // 严格使用 pendingShell.cwd，绝不重新读取 workspaceCache！
        dispatchShellStart(ctx, {
          jobId,
          chatId: pendingShell.chatId,
          command: pendingShell.command,
          cwd: pendingShell.cwd,
        });
        return;
      }

      case "permission_action":
      case "question_option":
      case "question_submit":
      case "question_dismiss": {
        await handlePermissionTokenAction(ctx, evt, action, respond);
        return;
      }
    }
  }

  async function handlePermissionTokenAction(
    ctx: StepContext<EffectLabel>,
    evt: IncomingCardAction,
    action: Extract<
      CardAction,
      { action: "permission_action" | "question_option" | "question_submit" | "question_dismiss" }
    >,
    respond: (r: CardResponse) => void,
  ): Promise<void> {
    const binding = state.persisted.binding;
    if (!binding) {
      respond(toast("info", state.retiredTokens.get(action.t) ?? "卡片已过期"));
      return;
    }
    if (evt.chatId !== binding.chatId) {
      respond(toast("error", "无操作权限"));
      return;
    }
    const entry = state.activeTokens.get(action.t);
    if (!entry) {
      respond(toast("info", state.retiredTokens.get(action.t) ?? "卡片已过期"));
      return;
    }
    if (entry.kind !== action.action) {
      respond(toast("error", "请求无效，请使用最新卡片重试"));
      return;
    }

    const rec = state.requests.get(entry.requestId);
    const bound = state.bound;
    if (
      !rec ||
      !bound ||
      rec.card.displayGeneration !== bound.generation ||
      rec.agentId !== bound.agentId ||
      rec.card.chatId !== evt.chatId
    ) {
      respond(toast("info", "卡片已过期"));
      return;
    }
    if (state.persisted.decidedPermissions[rec.requestId] || rec.lifecycle === "settled") {
      respond(toast("info", "该请求已处理"));
      return;
    }
    if (
      rec.lifecycle === "archived" ||
      rec.card.status === "expired" ||
      state.ops.get(rec.agentId)?.archived ||
      (state.bound?.agentId === rec.agentId && state.bound.view === "archived")
    ) {
      respond(toast("info", "卡片已过期"));
      return;
    }
    if (rec.lifecycle === "in_flight") {
      respond(toast("info", "该请求已处理或正在处理"));
      return;
    }

    // 离线点击：被 @larksuite/channel 12h 去重记录的当前 token 无法重按；先退它并换卡，再提示未连接。
    if (!state.connected || !paseo.isReady()) {
      retireTokenSet([action.t], rec.card.tokens, "请求已更新，请使用最新卡片重试");
      rotateRequestCard(ctx, rec);
      respond(toast("error", "Paseo 未连接，消息未发送"));
      return;
    }

    let response: AgentPermissionResponse;
    let outcome: "allow" | "deny" | "answered";
    let detail: string | undefined;

    if (entry.kind === "permission_action") {
      response = buildActionResponse(entry.action);
      outcome = entry.action.behavior;
      detail = entry.action.label;
    } else if (entry.kind === "question_option") {
      const q0 = rec.permission.questions?.[0];
      const built = q0 ? buildSingleOptionAnswer(q0, entry.optionIndex) : null;
      if (!built) {
        respond(toast("error", "请求无效，请使用最新卡片重试"));
        return;
      }
      response = buildQuestionAnswerResponse(built.answers, rec.permission.rawInput);
      outcome = "answered";
      detail = built.summary;
    } else if (entry.kind === "question_dismiss") {
      const questions = rec.permission.questions ?? [];
      response = buildQuestionDismissResponse(questions, rec.permission.rawInput);
      outcome = response.behavior === "allow" ? "answered" : "deny";
      detail = response.behavior === "allow" ? "已跳过" : "已取消";
    } else {
      const questions = rec.permission.questions ?? [];
      const mode = questionCardMode(questions) === "buttons_with_other" ? "buttons_with_other" : "form";
      const validated = buildQuestionSubmitAnswers(questions, evt.formValue, mode);
      if (!validated.ok) {
        // 被点过失败提交的 submit token 已被 SDK 12h 去重消费，立刻从 active 移至 retired 并换卡；
        // 其他未点击选项/取消按钮 token 保留，待 updateCard 成功后才淘汰。
        retireTokenSet([action.t], rec.card.tokens, "请求已更新，请使用最新卡片重试");
        rotateRequestCard(ctx, rec, validated.error);
        respond(toast("warning", validated.error));
        return;
      }
      response = buildQuestionAnswerResponse(validated.answers, rec.permission.rawInput);
      outcome = "answered";
      detail = validated.summary;
    }

    // 所有校验通过，退休被点 token 并进 in_flight
    retireTokenSet([action.t], rec.card.tokens, "该请求已处理或正在处理");
    rec.lastClickedToken = action.t;
    const opId = ctx.nextOpId();
    rec.lifecycle = "in_flight";
    rec.activeOpId = opId;
    rec.submitted = { response, outcome, detail };
    rec.observedResolution = null;

    respond(toast("loading", rec.permission.kind === "question" ? "正在提交回答…" : "正在处理审批…"));
    ctx.effect({
      opId,
      label: {
        kind: "respondPermission",
        agentId: rec.agentId,
        generation: bound.generation,
        requestId: rec.requestId,
        chatId: rec.card.chatId,
        fallbackMessageId: evt.messageId,
        outcome,
        detail,
        response,
      },
      run: () => paseo.respondToPermission(rec.agentId, rec.requestId, response),
    });
  }

  // ───────── Hook 步骤 ─────────

  async function handleHookTurnStarted(
    ctx: StepContext<EffectLabel>,
    agentId: string,
    agentTitle: string,
    turnId: string | null,
  ): Promise<void> {
    if (!isTrackedAgent(state, agentId)) return;
    const ops = getOrCreateOps(state, agentId);
    if (ops.archived) return;
    const bound = state.bound;
    if (!bound || bound.agentId !== agentId || bound.view === "faulted") return;

    const dec = classifyTurnStart(state, bound, turnId);
    if (dec === "ignore" || dec === "duplicate") return;
    if (dec === "backfill_id") {
      bound.turn!.id = turnId;
      return;
    }
    abandonTurn(bound);
    bound.turn = createTurnCardObj(turnId, agentTitle || bound.title, state.eventSeq);
    bound.sent = null;
    clearFollowUpWait(ops);
    bound.dirty = true;
    scheduleRead(ctx, bound);
  }

  async function handleHookTurnEnded(
    ctx: StepContext<EffectLabel>,
    event: Extract<SessionEvent, { type: "hookTurnEnded" }>,
  ): Promise<void> {
    if (!isTrackedAgent(state, event.agentId)) return;
    const ops = getOrCreateOps(state, event.agentId);
    if (ops.archived) return;
    const bound = state.bound;
    if (!bound || bound.agentId !== event.agentId) return;

    const snapshotSealedMatches = (turn: TurnCard): boolean => {
      if (turn.id !== null) return event.turnId === turn.id;
      if (event.turnId !== null) return false;
      if (bound.sent !== null && turn.startedSeq < bound.sent.armedAtSeq) return false;
      return true;
    };

    const matchesActiveTurn =
      bound.turn !== null &&
      (!bound.turn.sealed
        ? bound.turn.id === event.turnId || bound.turn.id === null
        : bound.turn.sealedBySnapshot === true && !bound.turn.hookEnded && snapshotSealedMatches(bound.turn));

    let key: string;
    if (event.turnId !== null) {
      key = `${bound.agentId}:${event.turnId}`;
    } else if (matchesActiveTurn) {
      key = `${bound.agentId}:anon:${bound.turn!.startedSeq}`;
    } else {
      return;
    }
    if (state.persisted.notified.some((n) => n.key === key)) return;

    state.persisted.notified.push({ key, at: now() });
    trimPersistedInMemory(state.persisted);
    if (!(await ctx.save())) state.saveRetryPending = true;
    if (ctx.isClosed()) return;

    let matchedTurn = matchesActiveTurn ? bound.turn! : null;
    if (matchedTurn) {
      matchedTurn.sealed = true;
      matchedTurn.hookEnded = true;
      bound.lastTurnSealedSeq = state.eventSeq;
      clearTurnCardDue(bound.agentId, bound.generation, matchedTurn.startedSeq);
    } else if (event.turnId !== null && (!bound.turn || bound.turn.sealed)) {
      const oneShot = createTurnCardObj(event.turnId, event.agentTitle || bound.title, state.eventSeq);
      oneShot.sealed = true;
      oneShot.hookEnded = true;
      bound.turn = oneShot;
      bound.lastTurnSealedSeq = state.eventSeq;
      matchedTurn = oneShot;
    }

    // 清除对应的 bound.sent：匹配本轮、或空闲极速回合（B2: !bound.turn || bound.turn.sealed）。
    if (bound.sent !== null) {
      const matchedSentTurn =
        matchesActiveTurn && matchedTurn !== null && matchedTurn.startedSeq >= bound.sent.armedAtSeq;
      const fastIdleTurn =
        (!bound.turn || bound.turn.sealed) &&
        event.turnId !== null &&
        event.turnId !== bound.lastEndedTurnId &&
        event.outcome.kind !== "canceled";
      if (matchedSentTurn || fastIdleTurn) {
        bound.sent = null;
      }
    }

    if (event.turnId !== null) {
      bound.lastEndedTurnId = event.turnId;
      const opId = ctx.nextOpId();
      if (matchedTurn) opRecords.set(opId, { turn: matchedTurn });
      const reader: TimelineReader = event.hookPaseo ?? fallbackTimelineReader;
      const title = event.agentTitle || bound.title;
      const tid = event.turnId;
      ctx.effect({
        opId,
        label: {
          kind: "readFinalText",
          agentId: bound.agentId,
          generation: bound.generation,
          chatId: bound.chatId,
          agentTitle: title,
          turnId: tid,
          outcome: event.outcome,
        },
        run: () =>
          withTimeout<FinalText>(
            readFinalText(reader, bound.agentId, tid).catch((err: unknown) => {
              logErr("turn_ended read final text failed", err);
              return { text: "", incomplete: true };
            }),
            readFinalTextTimeoutMs,
            () => {
              logError("turn_ended read final text timed out", new Error("timeout"));
              return { text: "", incomplete: true };
            },
            timeoutTimers,
          ),
      });
    } else if (matchedTurn) {
      const built = buildFinalTurnView({
        agentTitle: event.agentTitle || bound.title,
        outcome: event.outcome,
        text: matchedTurn.view.text,
        incomplete: true,
        now: now(),
      });
      finalizeTurnCard(ctx, bound, matchedTurn, built.view, built.reminder);
    }

    stepTail(ctx);
  }

  async function handleHookPermissionRequested(
    ctx: StepContext<EffectLabel>,
    agentId: string,
    agentTitle: string,
    permission: PendingPermission,
  ): Promise<void> {
    if (!isTrackedAgent(state, agentId)) return;
    const ops = getOrCreateOps(state, agentId);
    if (ops.archived) return;
    // 待处理请求到达即清除 followUpWait（该请求的后续推进将重新阻塞）。
    clearFollowUpWait(ops);

    const bound = state.bound;
    if (!bound || bound.agentId !== agentId || bound.view === "archived") return;

    bound.snapshotPendingIds.add(permission.requestId);
    if (bound.turn && !bound.turn.sealed) {
      bound.turn.view = {
        ...bound.turn.view,
        phase: permission.kind === "question" ? "等待回答" : "等待授权",
        updatedAt: now(),
      };
      queueTurnCardWrite(ctx, bound, bound.turn);
    }
    await ensureRequestCard(ctx, bound, agentTitle || bound.title, permission, { backfill: false });
  }

  async function handlePermissionResolvedEvent(
    ctx: StepContext<EffectLabel>,
    agentId: string,
    agentTitle: string,
    requestId: string,
    resolution?: AgentPermissionResponse,
  ): Promise<void> {
    if (!isTrackedAgent(state, agentId)) return;
    const ops = getOrCreateOps(state, agentId);
    if (state.bound?.agentId === agentId) {
      state.bound.snapshotPendingIds.delete(requestId);
    }

    const rec = state.requests.get(requestId);
    if (!rec) {
      // B3：非当前绑定或尚未发卡但属已追踪 agent 的外部解决，仍记录 decidedPermissions 与评估 followUpWait。
      if (state.persisted.decidedPermissions[requestId]) return;
      state.persisted.decidedPermissions[requestId] = { decision: "resolved_elsewhere", at: now() };
      trimPersistedInMemory(state.persisted);
      if (!(await ctx.save())) state.saveRetryPending = true;
      if (ctx.isClosed()) return;
      if (shouldArmFollowUpWait(state, agentId, null, resolution?.behavior)) {
        armFollowUpWait(ops, requestId);
      }
      stepTail(ctx);
      return;
    }

    if (rec.lifecycle === "settled" || rec.lifecycle === "archived") return;

    if (rec.lifecycle === "open") {
      await settleRequest(ctx, rec, "resolved_elsewhere", "resolved_elsewhere", undefined, {
        externalAgentTitle: agentTitle,
      });
      if (ctx.isClosed()) return;
      if (shouldArmFollowUpWait(state, agentId, rec.permission.kind, resolution?.behavior)) {
        armFollowUpWait(ops, requestId);
      }
      stepTail(ctx);
      return;
    }

    // rec.lifecycle === "in_flight"
    const kind = classifyPermissionResolution(rec.submitted!.response, resolution);
    if (kind === "mismatch") {
      await settleRequest(ctx, rec, "resolved_elsewhere", "resolved_elsewhere", undefined, {
        externalAgentTitle: agentTitle,
      });
      if (ctx.isClosed()) return;
      if (shouldArmFollowUpWait(state, agentId, rec.permission.kind, resolution?.behavior)) {
        armFollowUpWait(ops, requestId);
      }
      stepTail(ctx);
      return;
    }

    // match 或 ambiguous（如 OpenCode 仅发 { behavior: "allow" }）：记录观测并继续等待定向回执！
    rec.observedResolution = { kind, resolution, agentTitle };
  }

  // ───────── effectDone 两段结清 ─────────

  async function handleEffectDone(
    ctx: StepContext<EffectLabel>,
    event: EffectDone<EffectLabel>,
  ): Promise<void> {
    const { opId, label, outcome } = event;
    const opRec = opRecords.get(opId);
    opRecords.delete(opId);

    switch (label.kind) {
      case "sendText":
      case "cardUpdate": {
        opRec?.done?.();
        return;
      }

      case "startupDirectNotice": {
        if (!outcome.ok) {
          logErrMeta(
            `startupDirectNotice to ${short(label.chatId)}`,
            outcome.error,
            {
              agentId: short(label.agentId),
              messageId: label.messageId,
              textLength: label.text.length,
            },
            [label.text, label.noticeText],
          );
        }
        if (state.closed || ctx.isClosed()) return;
        let changed = false;
        if (state.persisted.inFlight[label.agentId]?.id === label.messageId) {
          delete state.persisted.inFlight[label.agentId];
          changed = true;
        }
        if (state.persisted.deliveries[label.messageId]?.state === "claimed") {
          state.persisted.deliveries[label.messageId] = { state: "unknown", at: now() };
          changed = true;
        }
        if (changed) {
          if (!(await ctx.save())) state.saveRetryPending = true;
          if (ctx.isClosed()) return;
        }
        stepTail(ctx);
        return;
      }

      case "navCardSend": {
        if (outcome.ok && typeof outcome.value === "string") {
          rememberNavigation(outcome.value, label.chatId, label.generation);
        } else if (!outcome.ok) {
          logErrMeta("navCardSend", outcome.error);
        }
        opRec?.done?.();
        return;
      }

      case "readStatus": {
        if (
          !state.closed &&
          state.switching === null &&
          state.bound?.generation === label.generation
        ) {
          if (!outcome.ok) {
            logErr("read status", outcome.error);
            emitSendText(ctx, label.chatId, "状态读取失败，请稍后重试。", [], opRec?.done);
            return;
          }
          const agent = outcome.value as AgentSummary | null;
          if (!agent || agent.archived) {
            emitSendText(
              ctx,
              label.chatId,
              "当前会话不可用（不存在或已归档），请重新选择会话。",
              [],
              opRec?.done,
            );
            return;
          }
          const navOpId = ctx.nextOpId();
          if (opRec?.done) opRecords.set(navOpId, { done: opRec.done });
          ctx.effect({
            opId: navOpId,
            label: { kind: "navCardSend", chatId: label.chatId, generation: label.generation },
            run: () => feishu.sendCard(label.chatId, cards.current({ agent })),
          });
          return;
        }
        opRec?.done?.();
        return;
      }

      case "readOverview": {
        if (!state.closed && (state.bound?.generation ?? 0) === label.generation) {
          if (!outcome.ok) {
            logErr("overview", outcome.error);
            emitSendText(ctx, label.chatId, "状态读取失败，请稍后重试。", [], opRec?.done);
            return;
          }
          const { status, agents } = outcome.value as {
            status: StatusSnapshot;
            agents: AgentSummary[];
          };
          const navOpId = ctx.nextOpId();
          if (opRec?.done) opRecords.set(navOpId, { done: opRec.done });
          ctx.effect({
            opId: navOpId,
            label: { kind: "navCardSend", chatId: label.chatId, generation: label.generation },
            run: () =>
              feishu.sendCard(
                label.chatId,
                cards.overview({
                  agents,
                  currentAgentId: state.bound?.agentId ?? null,
                  boundChatId: state.bound?.chatId ?? null,
                  status,
                }),
              ),
          });
          return;
        }
        opRec?.done?.();
        return;
      }

      case "readHistory": {
        let dispatchedSend = false;
        const clearSlotAndPump = (): void => {
          if (state.historyOpId === opId) state.historyOpId = null;
          if (!dispatchedSend) {
            opRec?.done?.();
            dispatchNextHistory(ctx);
          }
        };
        if (
          state.closed ||
          state.switching !== null ||
          state.bound?.generation !== label.generation ||
          state.bound.agentId !== label.agentId
        ) {
          clearSlotAndPump();
          return;
        }
        if (!outcome.ok) {
          const err = outcome.error;
          if (err instanceof HistoryReadError && err.invalidCursor && state.bound.history) {
            state.navigationCards.delete(state.bound.history.messageId);
            state.bound.history = null;
          }
          emitSendText(
            ctx,
            label.chatId,
            err instanceof HistoryReadError ? err.message : "历史读取或发送失败，位置未推进，请稍后重试。",
            [],
            opRec?.done,
          );
          if (state.historyOpId === opId) state.historyOpId = null;
          dispatchNextHistory(ctx);
          return;
        }
        const val = outcome.value as
          | { kind: "discard" }
          | { kind: "unavailable"; archived: boolean }
          | {
              kind: "ok";
              agent: AgentSummary;
              candidate: { position: HistoryPosition; messages: Array<{ role: "user" | "assistant"; timestamp: string; text: string }> };
            };
        if (val.kind === "discard") {
          clearSlotAndPump();
          return;
        }
        if (val.kind === "unavailable") {
          emitSendText(
            ctx,
            label.chatId,
            `当前会话不可用（${val.archived ? "已归档" : "不存在"}），无法读取历史。`,
            [],
            opRec?.done,
          );
          if (state.historyOpId === opId) state.historyOpId = null;
          dispatchNextHistory(ctx);
          return;
        }
        dispatchedSend = true;
        const sendOpId = ctx.nextOpId();
        state.historyOpId = sendOpId;
        if (opRec?.done) opRecords.set(sendOpId, { done: opRec.done });
        const card = cards.history({
          agent: val.agent,
          messages: val.candidate.messages,
          hasOlder: val.candidate.position.hasOlder || val.candidate.position.buffer.length > 0,
        });
        ctx.effect({
          opId: sendOpId,
          label: {
            kind: "historyCardSend",
            chatId: label.chatId,
            agentId: label.agentId,
            generation: label.generation,
            position: val.candidate.position,
          },
          run: () => feishu.sendCard(label.chatId, card),
        });
        return;
      }

      case "historyCardSend": {
        if (state.historyOpId === opId) state.historyOpId = null;
        if (
          !state.closed &&
          state.switching === null &&
          state.bound?.generation === label.generation &&
          state.bound.agentId === label.agentId
        ) {
          if (outcome.ok && typeof outcome.value === "string") {
            if (state.bound.history) state.navigationCards.delete(state.bound.history.messageId);
            state.bound.history = {
              position: label.position,
              messageId: outcome.value,
              chatId: label.chatId,
            };
            rememberNavigation(outcome.value, label.chatId, label.generation);
          } else if (!outcome.ok) {
            logErrMeta("history card send", outcome.error);
            emitSendText(
              ctx,
              label.chatId,
              "历史读取或发送失败，位置未推进，请稍后重试。",
              [],
              opRec?.done,
            );
            dispatchNextHistory(ctx);
            return;
          }
        }
        opRec?.done?.();
        dispatchNextHistory(ctx);
        return;
      }

      case "pickerBuild": {
        const curGen = state.bound?.generation ?? 0;
        const val = outcome.ok
          ? (outcome.value as { connected: boolean; workspaces: WorkspaceSummary[] })
          : { connected: false, workspaces: [] as WorkspaceSummary[] };
        if (val.connected) {
          state.workspaceCache = val.workspaces;
          state.workspaceCacheAt = now();
        }
        const stale =
          state.closed ||
          label.cardEpoch !== state.sessionCardEpoch ||
          (label.purpose !== "send" && label.generation !== curGen);
        if (stale) {
          opRec?.done?.();
          return;
        }
        const currentAgentId = state.bound?.agentId ?? state.persisted.binding?.agentId ?? null;
        if (label.purpose === "send") {
          const card = cards.workspacePicker({
            workspaces: val.workspaces,
            page: label.page ?? 0,
            pickerRevision: label.pickerRev,
            currentAgentId,
            connected: val.connected,
          });
          enqueuePickerWrite(
            ctx,
            {
              kind: "pickerCardWrite",
              purpose: "send",
              cardEpoch: label.cardEpoch,
              chatId: label.chatId,
              pickerRev: label.pickerRev,
              generation: curGen,
            },
            card,
            opRec?.done,
          );
          return;
        }
        if (label.purpose === "sessionPicker") {
          const ws = val.workspaces.find((w) => w.id === label.workspaceId);
          if (!ws) {
            emitSendText(ctx, label.chatId, "这个 workspace 已不可用，请重新打开选择卡。", [], opRec?.done);
            return;
          }
          const card = cards.sessionPicker({
            workspace: ws,
            workspaces: val.workspaces,
            pickerRevision: label.pickerRev,
            currentAgentId,
            connected: val.connected,
          });
          enqueuePickerWrite(
            ctx,
            {
              kind: "pickerCardWrite",
              purpose: "sessionPicker",
              cardEpoch: label.cardEpoch,
              chatId: label.chatId,
              pickerRev: label.pickerRev,
              messageId: label.messageId,
              workspaceId: label.workspaceId,
              generation: curGen,
            },
            card,
            opRec?.done,
          );
          return;
        }
        // refresh
        const b = state.persisted.binding;
        if (!b || b.pickerMessageId !== label.messageId || b.pickerRevision !== label.pickerRev) {
          opRec?.done?.();
          return;
        }
        const openWsId = b.pickerWorkspaceId ?? null;
        const openWs = openWsId ? val.workspaces.find((w) => w.id === openWsId) : undefined;
        const card = openWs
          ? cards.sessionPicker({
              workspace: openWs,
              workspaces: val.workspaces,
              pickerRevision: label.pickerRev,
              currentAgentId,
              connected: val.connected,
            })
          : cards.workspacePicker({
              workspaces: val.workspaces,
              page: label.page ?? 0,
              pickerRevision: label.pickerRev,
              currentAgentId,
              connected: val.connected,
            });
        enqueuePickerWrite(
          ctx,
          {
            kind: "pickerCardWrite",
            purpose: "refresh",
            cardEpoch: label.cardEpoch,
            chatId: label.chatId,
            pickerRev: label.pickerRev,
            messageId: label.messageId,
            generation: curGen,
          },
          card,
          opRec?.done,
        );
        return;
      }

      case "pickerCardWrite": {
        if (pickerWritingOpId === opId) pickerWritingOpId = null;
        const curGen = state.bound?.generation ?? 0;
        const stillLatest =
          !state.closed &&
          label.cardEpoch === state.sessionCardEpoch &&
          (label.purpose === "send" ||
            label.purpose === "selected" ||
            label.generation === curGen);

        if (outcome.ok && stillLatest) {
          const msgId = (typeof outcome.value === "string" ? outcome.value : label.messageId) ?? "";
          if (msgId) rememberNavigation(msgId, label.chatId, curGen);
          if (label.purpose === "send") {
            const prev = state.persisted.binding;
            state.persisted.binding = {
              chatId: prev?.chatId ?? label.chatId,
              openId: ownerOpenId,
              agentId: state.bound?.agentId ?? prev?.agentId ?? null,
              bindingRevision: prev?.bindingRevision ?? 0,
              pickerMessageId: msgId,
              pickerRevision: label.pickerRev,
              pickerWorkspaceId: null,
            };
            if (!(await ctx.save())) state.saveRetryPending = true;
            if (ctx.isClosed()) return;
          } else if (label.purpose === "sessionPicker") {
            const b = state.persisted.binding;
            if (b && b.pickerMessageId === label.messageId && label.workspaceId !== undefined) {
              state.persisted.binding = { ...b, pickerWorkspaceId: label.workspaceId };
              if (!(await ctx.save())) state.saveRetryPending = true;
              if (ctx.isClosed()) return;
            }
          }
        } else if (!outcome.ok) {
          logErrMeta(`picker card ${label.purpose}`, outcome.error);
          if (stillLatest) {
            if (label.purpose === "selected") {
              emitSendText(ctx, label.chatId, "已切换到新会话，但卡片更新失败，下次打开选择卡即可看到最新状态。");
            } else if (label.purpose === "refresh") {
              emitSendText(ctx, label.chatId, "刷新失败：卡片更新失败");
            }
          }
        }

        opRec?.done?.();

        if (pendingPickerWrite !== null && pendingPickerCard !== null && !state.closed && !ctx.isClosed()) {
          const nextLabel = pendingPickerWrite as Extract<EffectLabel, { kind: "pickerCardWrite" }>;
          const nextCard = pendingPickerCard;
          const nextDone = pendingPickerDone;
          pendingPickerWrite = null;
          pendingPickerCard = null;
          pendingPickerDone = undefined;
          startPickerWrite(ctx, nextLabel, nextCard, nextDone);
        }
        return;
      }

      case "verifySwitch": {
        if (state.switching?.opId !== opId) return;
        state.switching = null;

        if (!outcome.ok) {
          logErr(`refresh ${short(label.targetAgentId)}`, outcome.error);
          emitSendText(ctx, label.chatId, "未切换：验证会话时发生错误，保留原绑定。");
          stepTail(ctx);
          return;
        }
        const summary = outcome.value as AgentSummary | null;
        const targetOps = state.ops.get(label.targetAgentId);
        if (!summary || summary.archived || !canSwitchVerifyProceed(targetOps, label.startedSeq)) {
          emitSendText(
            ctx,
            label.chatId,
            `未切换：目标会话${summary || targetOps?.archived ? "已归档" : "不存在"}，保留原绑定。`,
          );
          stepTail(ctx);
          return;
        }

        // 归档后在 Paseo 恢复且 verified startedSeq > archivedAtSeq：解除本地 archived 拦截！
        if (targetOps?.archived) {
          targetOps.archived = false;
        }

        const prevBinding = state.persisted.binding;
        const prevAgentId = state.bound?.agentId ?? prevBinding?.agentId ?? null;
        const nextBinding: Binding = {
          chatId: label.chatId,
          openId: ownerOpenId,
          agentId: label.targetAgentId,
          bindingRevision: (prevBinding?.bindingRevision ?? 0) + 1,
          pickerMessageId: label.pickerMessageId,
          pickerRevision: (prevBinding?.pickerRevision ?? 0) + 1,
          pickerWorkspaceId: label.pickerWorkspaceId,
        };
        state.persisted.binding = nextBinding;
        const saved = await ctx.save();
        if (!saved) {
          // 关键确认写盘失败（T15）：回滚 binding，保留原 BoundView，绝不谎报切换成功。
          state.persisted.binding = prevBinding;
          if (ctx.isClosed()) return;
          emitSendText(ctx, label.chatId, "状态写盘失败，会话未切换，保留原绑定。");
          stepTail(ctx);
          return;
        }
        if (ctx.isClosed()) return;

        unsubscribeBound();
        if (state.bound?.turn && !state.bound.turn.sealed) {
          clearTurnCardDue(state.bound.agentId, state.bound.generation, state.bound.turn.startedSeq);
        }
        if (prevAgentId && prevAgentId !== label.targetAgentId) {
          expireAgentRequests(ctx, prevAgentId, "会话已切换", "switch");
        }

        state.generationSeq = nextProcessGeneration();
        state.bound = createBoundView(
          label.targetAgentId,
          label.chatId,
          state.generationSeq,
          summary.title,
        );
        rememberNavigation(label.pickerMessageId, label.chatId, state.bound.generation);
        if (state.connected) {
          startObservation(ctx, state.bound);
        }
        enqueuePickerWrite(
          ctx,
          {
            kind: "pickerCardWrite",
            purpose: "selected",
            cardEpoch: label.cardEpoch,
            chatId: label.chatId,
            pickerRev: nextBinding.pickerRevision,
            messageId: label.pickerMessageId,
            generation: state.bound.generation,
          },
          cards.current({ agent: summary }),
        );
        stepTail(ctx);
        return;
      }

      case "precheckSend": {
        const ops = getOrCreateOps(state, label.agentId);
        const precheck: PrecheckResult = outcome.ok
          ? (outcome.value as PrecheckResult)
          : { ok: false, reason: "precheck_failed" };

        if (!precheck.ok) {
          releaseSlot(state, label.agentId, "writeSlot", opId);
          if (precheck.reason === "archived") {
            const title = state.bound?.agentId === label.agentId ? state.bound.title : label.agentId.slice(0, 8);
            await handleArchived(ctx, label.agentId, title);
            return;
          }
          if (precheck.reason === "not_found") {
            clearFollowUpWait(ops);
            clearAdvanceTimer(label.agentId);
            expireAgentRequests(ctx, label.agentId, "当前会话不可用", "archive");
            if (state.bound?.agentId === label.agentId) {
              unsubscribeBound();
              if (state.bound.turn) {
                clearTurnCardDue(state.bound.agentId, state.bound.generation, state.bound.turn.startedSeq);
                state.bound.turn.sealed = true;
                state.bound.turn = null;
                state.bound.lastTurnSealedSeq = state.eventSeq;
              }
              state.bound.sent = null;
              state.bound.snapshotPendingIds.clear();
              state.bound.view = "archived";
              state.bound.established = false;
              state.bound.dirty = false;
            }
            const dropped = [...(state.persisted.queue[label.agentId] ?? [])];
            ops.archived = true;
            ops.archivedAtSeq = state.eventSeq;
            if (dropped.length > 0) {
              delete state.persisted.queue[label.agentId];
              if (!(await ctx.save())) state.saveRetryPending = true;
              if (ctx.isClosed()) return;
            }
            const targetChat = state.bound?.agentId === label.agentId ? state.bound.chatId : (state.persisted.binding?.chatId ?? "");
            if (targetChat) {
              emitSendText(
                ctx,
                targetChat,
                dropped.length > 0
                  ? `当前会话不可用（不存在），已清空 ${dropped.length} 条排队消息，请重新选择会话。`
                  : "当前会话不可用（不存在），请重新选择会话。",
              );
            }
            return;
          }
          if (precheck.reason === "busy" || precheck.reason === "pending_permission") {
            scheduleAdvanceBackoff(ops, advanceBusyBackoffMs);
            if (state.bound?.agentId === label.agentId && state.bound.generation === label.generation) {
              state.bound.dirty = true;
              scheduleRead(ctx, state.bound);
            }
            return;
          }
          if (precheck.reason === "precheck_failed") {
            scheduleAdvanceBackoff(ops, advancePrecheckBackoffMs);
            if (state.bound?.agentId === label.agentId && state.bound.generation === label.generation) {
              state.bound.dirty = true;
              scheduleRead(ctx, state.bound);
            }
            return;
          }
          // not_connected: 等待 paseoConnection(true) 唤醒
          return;
        }

        // precheck.ok === true：在排除自身 writeSlot(opId) 的前提下复核（B1）
        const bound = state.bound;
        const q = state.persisted.queue[label.agentId];
        if (
          state.closed ||
          !state.startupDone ||
          !state.connected ||
          !paseo.isReady() ||
          state.switching !== null ||
          ops.archived ||
          !bound ||
          bound.agentId !== label.agentId ||
          bound.generation !== label.generation ||
          bound.view !== "ready" ||
          isBusy(state, bound, { ignoreWriteOpId: opId }) ||
          !q ||
          q.length === 0 ||
          state.persisted.inFlight[label.agentId] !== undefined
        ) {
          releaseSlot(state, label.agentId, "writeSlot", opId);
          stepTail(ctx);
          return;
        }

        const item = q.shift()!;
        if (q.length === 0) delete state.persisted.queue[label.agentId];
        // 持久化带稳定 clientMessageId 的 inFlight 占位，崩溃/停机重启可安全按 Paseo MessageReceipts 幂等重放。
        const inFlightItem: PersistedInFlight = {
          ...toQueuedMessage(item),
          clientMessageId: item.id,
          origin: "queue",
        };
        state.persisted.inFlight[label.agentId] = inFlightItem;
        const ok1 = await ctx.save();
        if (!ok1) {
          delete state.persisted.inFlight[label.agentId];
          const restored = state.persisted.queue[label.agentId] ?? (state.persisted.queue[label.agentId] = []);
          restored.unshift(toQueuedMessage(item));
          releaseSlot(state, label.agentId, "writeSlot", opId);
          if (ctx.isClosed()) return;
          scheduleAdvanceBackoff(ops, advanceSaveBackoffMs);
          if (!ops.backoffNotified) {
            ops.backoffNotified = true;
            emitSendText(ctx, bound.chatId, "状态写盘失败，排队消息暂未发送，将在稍后重试。");
          }
          return;
        }
        if (ctx.isClosed()) {
          // 停机阶段保留刚落盘的带 clientMessageId 记录，重启时由 startup 幂等恢复到队首。
          releaseSlot(state, label.agentId, "writeSlot", opId);
          return;
        }

        // 写盘期间若已断线/关闭/归档，立即退回队首；即使回滚写盘也失败，磁盘上仍有 clientMessageId 供重启安全恢复。
        if (state.closed || !state.connected || !paseo.isReady() || ops.archived) {
          delete state.persisted.inFlight[label.agentId];
          if (!ops.archived) {
            const restored = state.persisted.queue[label.agentId] ?? (state.persisted.queue[label.agentId] = []);
            restored.unshift(toQueuedMessage(item));
          }
          const rbOk = await ctx.save();
          if (!rbOk) state.saveRetryPending = true;
          releaseSlot(state, label.agentId, "writeSlot", opId);
          return;
        }

        releaseSlot(state, label.agentId, "writeSlot", opId);
        const sendOpId = ctx.nextOpId();
        if (!claimSlot(state, label.agentId, "writeSlot", sendOpId)) {
          delete state.persisted.inFlight[label.agentId];
          const restored = state.persisted.queue[label.agentId] ?? (state.persisted.queue[label.agentId] = []);
          restored.unshift(toQueuedMessage(item));
          if (!(await ctx.save())) state.saveRetryPending = true;
          if (!ctx.isClosed()) stepTail(ctx);
          return;
        }
        bound.sent = { opId: sendOpId, armedAtSeq: state.eventSeq, sendSettledSeq: null };
        ops.inFlightSend = {
          opId: sendOpId,
          source: "queue",
          chatId: bound.chatId,
          text: item.text,
          messageId: inFlightItem.clientMessageId,
          queuedItem: toQueuedMessage(item),
        };
        ctx.effect({
          opId: sendOpId,
          label: {
            kind: "dispatchSend",
            agentId: label.agentId,
            generation: bound.generation,
            item: inFlightItem,
          },
          run: () =>
            paseo.dispatchSend(
              label.agentId,
              item.text,
              item.behavior,
              inFlightItem.clientMessageId,
            ),
        });
        return;
      }

      case "dispatchSend": {
        const ops = getOrCreateOps(state, label.agentId);
        releaseSlot(state, label.agentId, "writeSlot", opId);
        if (ops.inFlightSend?.opId === opId) ops.inFlightSend = null;

        const sendResult: SendResult = outcome.ok
          ? (outcome.value as SendResult)
          : { ok: false, reason: "unknown" };
        const inFlight = state.persisted.inFlight[label.agentId] ?? label.item;
        const notifyChat = state.bound?.agentId === label.agentId ? state.bound.chatId : (state.persisted.binding?.chatId ?? "");

        // Stage 1: 无条件结清 inFlight（即使 ops.archived === true 也绝不留残，A5 / T03 / T04）
        if (sendResult.ok) {
          ops.backoffNotified = false;
          delete state.persisted.inFlight[label.agentId];
          const saved = await ctx.save();
          if (!saved) {
            state.saveRetryPending = true;
            if (ctx.isClosed()) return;
            emitSendText(ctx, notifyChat, "状态写盘失败，请检查磁盘（排队消息已由 Paseo 受理）。");
          }
          if (ctx.isClosed()) return;
          logInfo("session.queue.flushed", {
            agentId: short(label.agentId),
            remaining: state.persisted.queue[label.agentId]?.length ?? 0,
          });
          if (ops.archived && notifyChat) {
            const excerptText = inFlight.text.replace(/\s+/g, " ").slice(0, 120);
            emitSendText(
              ctx,
              notifyChat,
              `归档前已在途的排队消息「${excerptText}」已被 Paseo 受理（该会话可能已自动取消归档），请到 Paseo 核对。`,
            );
          }
        } else if (sendResult.reason === "not_connected") {
          delete state.persisted.inFlight[label.agentId];
          const q = state.persisted.queue[label.agentId] ?? (state.persisted.queue[label.agentId] = []);
          q.unshift(toQueuedMessage(inFlight));
          const saved = await ctx.save();
          if (!saved) {
            // 退回队首写盘失败时置 saveRetryPending 等待后续常规写盘/重连覆盖，内存队列保留 q[0]。
            state.saveRetryPending = true;
          }
          if (ctx.isClosed()) return;
          if (!ops.archived && state.connected) {
            scheduleAdvanceBackoff(ops, advancePrecheckBackoffMs);
          }
          if (ops.archived && notifyChat) {
            emitSendText(
              ctx,
              notifyChat,
              "归档前已在途的排队消息因断线确定未发出，已退回队列等待恢复后处理（或发 /queue clear 清空）。",
            );
          }
        } else if (
          sendResult.reason === "rejected" ||
          sendResult.reason === "archived" ||
          sendResult.reason === "not_found"
        ) {
          delete state.persisted.inFlight[label.agentId];
          const saved = await ctx.save();
          if (!saved) state.saveRetryPending = true;
          if (ctx.isClosed()) return;
          if (notifyChat) {
            emitSendText(
              ctx,
              notifyChat,
              sendResult.reason === "archived" || sendResult.reason === "not_found"
                ? "当前会话不可用，在途排队消息未发出，请重新选择会话。"
                : `排队消息被 Paseo 拒绝（${sendResult.reason}），未发送。`,
            );
          }
        } else {
          // unknown（可能已发出）：删 inFlight 落盘，绝不重发！
          delete state.persisted.inFlight[label.agentId];
          const saved = await ctx.save();
          if (!saved) state.saveRetryPending = true;
          if (ctx.isClosed()) return;
          if (notifyChat) {
            emitSendText(
              ctx,
              notifyChat,
              "排队消息发送结果不确定，请到 Paseo 核对，未自动重发。",
            );
          }
        }

        // Stage 2: 同视图同代次更新视图；若同 agentId 属旧代次且未归档，仍按结果唤醒（A2）
        const bound = state.bound;
        if (!bound || bound.agentId !== label.agentId || ops.archived || bound.view === "archived") {
          return;
        }
        if (bound.generation !== label.generation) {
          wakeBoundOnStaleSlotRelease(ctx, label.agentId, "writeSlot", sendResult.ok ? undefined : sendResult.reason);
          return;
        }
        if (sendResult.ok) {
          if (bound.sent?.opId === opId) {
            bound.sent.sendSettledSeq = state.eventSeq;
            bound.dirty = true;
            scheduleRead(ctx, bound);
          }
        } else {
          if (bound.sent?.opId === opId) bound.sent = null;
          if (sendResult.reason === "unknown") {
            bound.view = "unknown";
            bound.dirty = true;
            if (state.connected) {
              if (bound.established) scheduleRead(ctx, bound);
              else startObservation(ctx, bound);
            }
          }
        }
        stepTail(ctx);
        return;
      }

      case "directSend": {
        const ops = getOrCreateOps(state, label.agentId);
        releaseSlot(state, label.agentId, "writeSlot", opId);
        if (ops.inFlightSend?.opId === opId) ops.inFlightSend = null;

        const sendResult: SendResult = outcome.ok
          ? (outcome.value as SendResult)
          : { ok: false, reason: "unknown" };

        const currentNotifyChat =
          state.bound?.agentId === label.agentId && state.bound.generation === label.generation
            ? label.chatId
            : (state.persisted.binding?.chatId ?? label.chatId);

        // Stage 1: inFlight 与 deliveries 结清与退回队首（覆盖 queue 直发与 steer/interrupt 的全部结果，A6）
        if (state.persisted.inFlight[label.agentId]?.id === label.messageId) {
          delete state.persisted.inFlight[label.agentId];
        }
        if (!sendResult.ok && label.fromQueueModeDirect && !ops.archived && (sendResult.reason === "busy" || sendResult.reason === "pending_permission")) {
          const ts = now();
          const item: QueuedMessage = {
            id: label.messageId,
            text: label.text,
            behavior: "steer",
            at: ts,
          };
          const q = state.persisted.queue[label.agentId] ?? (state.persisted.queue[label.agentId] = []);
          q.unshift(item);
          state.persisted.deliveries[label.messageId] = { state: "accepted", at: ts };
          trimPersistedInMemory(state.persisted);
          const saved = await ctx.save();
          if (ctx.isClosed()) {
            if (!saved) {
              q.shift();
              if (q.length === 0) delete state.persisted.queue[label.agentId];
              state.persisted.deliveries[label.messageId] = { state: "rejected", at: now() };
              state.saveRetryPending = true;
            }
            return;
          }
          if (saved) {
            scheduleAdvanceBackoff(ops, advanceBusyBackoffMs);
            emitSendText(ctx, currentNotifyChat, "已排入队首（第 1 条），本轮结束后发送。发 /queue 可查看。", [label.text], opRec?.done);
          } else {
            q.shift();
            if (q.length === 0) delete state.persisted.queue[label.agentId];
            state.persisted.deliveries[label.messageId] = { state: "rejected", at: now() };
            if (!(await ctx.save())) state.saveRetryPending = true;
            if (ctx.isClosed()) return;
            emitSendText(ctx, currentNotifyChat, "状态写盘失败，消息未入队，请稍后重试。", [label.text], opRec?.done);
          }
        } else {
          const dState: PersistedState["deliveries"][string]["state"] = sendResult.ok
            ? "accepted"
            : sendResult.reason === "unknown"
              ? "unknown"
              : "rejected";
          state.persisted.deliveries[label.messageId] = { state: dState, at: now() };
          trimPersistedInMemory(state.persisted);
          logInfo("session.forward.result", {
            messageId: label.messageId,
            agentId: short(label.agentId),
            outcome: sendResult.ok ? "accepted" : sendResult.reason === "not_connected" ? "rejected" : sendResult.reason,
          });
          if (!(await ctx.save())) state.saveRetryPending = true;
          if (ctx.isClosed()) return;

          const sameView =
            state.bound?.agentId === label.agentId && state.bound.generation === label.generation;
          if (sendResult.ok && ops.archived && currentNotifyChat) {
            const excerptText = label.text.replace(/\s+/g, " ").slice(0, 120);
            emitSendText(
              ctx,
              currentNotifyChat,
              `归档前已在途的消息「${excerptText}」已被 Paseo 受理（该会话可能已自动取消归档），请到 Paseo 核对。`,
              [label.text],
              opRec?.done,
            );
          } else if (sameView || !sendResult.ok) {
            if (sendResult.ok) {
              emitSendText(ctx, label.chatId, "Paseo 已受理（非任务完成），进展将在回复卡显示。", [], opRec?.done);
            } else if (sendResult.reason === "unknown") {
              emitSendText(ctx, currentNotifyChat, "发送结果不确定，请到 Paseo 核对，未自动重发", [], opRec?.done);
            } else if (sendResult.reason === "not_found" || sendResult.reason === "archived") {
              emitSendText(ctx, currentNotifyChat, "当前会话不可用（不存在或已归档），消息未发送，请重新选择会话。", [], opRec?.done);
            } else if (sendResult.reason === "not_connected") {
              emitSendText(ctx, currentNotifyChat, "Paseo 未连接，消息未发送", [], opRec?.done);
            } else if (sendResult.reason === "precheck_failed") {
              emitSendText(ctx, currentNotifyChat, "发送前状态检查失败，消息未发送，请稍后重试。", [], opRec?.done);
            } else if (sendResult.reason === "pending_permission") {
              emitSendText(ctx, currentNotifyChat, "当前有待处理审批或提问，消息未发送，请先处理。", [], opRec?.done);
            } else if (sendResult.reason === "busy") {
              emitSendText(ctx, currentNotifyChat, "当前会话正在运行，消息未发送。", [], opRec?.done);
            } else {
              emitSendText(ctx, currentNotifyChat, "Paseo 拒绝了这条消息，消息未发送。", [], opRec?.done);
            }
          } else {
            opRec?.done?.();
          }
        }

        // Stage 2: 更新当前 BoundView；旧代次释槽则唤醒当前同 agentId 绑定（A2）
        const bound = state.bound;
        if (!bound || bound.agentId !== label.agentId || ops.archived || bound.view === "archived") {
          return;
        }
        if (bound.generation !== label.generation) {
          wakeBoundOnStaleSlotRelease(ctx, label.agentId, "writeSlot", sendResult.ok ? undefined : sendResult.reason);
          return;
        }
        if (sendResult.ok) {
          if (bound.sent?.opId === opId) {
            bound.sent.sendSettledSeq = state.eventSeq;
            bound.dirty = true;
            scheduleRead(ctx, bound);
          }
        } else {
          if (bound.sent?.opId === opId) bound.sent = null;
          if (sendResult.reason === "unknown") {
            bound.view = "unknown";
            bound.dirty = true;
            if (state.connected) {
              if (bound.established) scheduleRead(ctx, bound);
              else startObservation(ctx, bound);
            }
          } else if (
            sendResult.reason === "precheck_failed" ||
            sendResult.reason === "pending_permission" ||
            sendResult.reason === "busy"
          ) {
            bound.dirty = true;
            scheduleRead(ctx, bound);
          }
        }
        stepTail(ctx);
        return;
      }

      case "readTimeline": {
        const ops = getOrCreateOps(state, label.agentId);
        releaseSlot(state, label.agentId, "readSlot", opId);
        const bound = state.bound;
        const staleMatch =
          !bound ||
          bound.agentId !== label.agentId ||
          bound.generation !== label.generation ||
          bound.observationId !== label.observationId ||
          label.startedSeq < bound.minValidReadSeq ||
          ops.archived ||
          bound.view === "archived";
        if (staleMatch) {
          // Stage 1: 旧代次释放 readSlot 后若当前同 agentId 观测仍在等读，立即唤醒（A->B->A 防饿死）
          wakeBoundOnStaleSlotRelease(ctx, label.agentId, "readSlot");
          return;
        }

        if (!outcome.ok) {
          if (outcome.error instanceof ReadTimeoutError) {
            const ts = now();
            bound.dirty = true;
            bound.lastReadAt = ts;
            if (bound.turn && !bound.turn.sealed) {
              bound.turn.view = { ...bound.turn.view, phase: "处理中", incomplete: true, updatedAt: ts };
              queueTurnCardWrite(ctx, bound, bound.turn);
            }
            scheduleRead(ctx, bound);
          } else {
            faultBound(
              ctx,
              bound,
              state.connected && paseo.isReady() ? "观察中断，状态待核对（不会自动重发）" : "Paseo 未连接，状态待核对",
            );
          }
          stepTail(ctx);
          return;
        }

        const page = outcome.value as TimelinePage;
        if (page.error) {
          faultBound(
            ctx,
            bound,
            state.connected && paseo.isReady() ? "观察中断，状态待核对（不会自动重发）" : "Paseo 未连接，状态待核对",
          );
          stepTail(ctx);
          return;
        }
        if (page.agent?.archivedAt != null) {
          await handleArchived(ctx, bound.agentId, page.agent.title ?? bound.title);
          return;
        }
        if (bound.epoch !== null && bound.epoch !== page.epoch) {
          bound.history = null;
          abandonTurn(bound);
          bound.epoch = page.epoch;
          bound.view = "unknown";
          bound.dirty = true;
          scheduleRead(ctx, bound);
          return;
        }
        bound.epoch = page.epoch;
        if (page.agent?.title) bound.title = page.agent.title;

        // 过滤已决请求与已终结记录
        const rawPending = page.agent?.pendingPermissions ?? [];
        const filteredPending = rawPending.filter((p) => {
          if (state.persisted.decidedPermissions[p.id]) return false;
          const existingRec = state.requests.get(p.id);
          if (existingRec && (existingRec.lifecycle === "settled" || existingRec.lifecycle === "archived")) {
            return false;
          }
          return true;
        });
        bound.snapshotPendingIds = new Set(filteredPending.map((p) => p.id));

        for (const p of filteredPending) {
          await ensureRequestCard(
            ctx,
            bound,
            page.agent?.title ?? bound.title,
            toPendingPermission(bound.agentId, p),
            { backfill: true },
          );
          if (ctx.isClosed()) return;
        }

        // 对照快照对账：若 createdSeq <= snapshot.startedSeq 的开放请求已从快照消失，收敛为 resolved_elsewhere
        for (const rec of [...state.requests.values()]) {
          if (
            rec.agentId === bound.agentId &&
            rec.lifecycle === "open" &&
            rec.createdSeq <= label.startedSeq &&
            !bound.snapshotPendingIds.has(rec.requestId)
          ) {
            await settleRequest(ctx, rec, "resolved_elsewhere", "resolved_elsewhere", undefined, {
              externalAgentTitle: page.agent?.title ?? bound.title,
            });
            if (ctx.isClosed()) return;
            if (shouldArmFollowUpWait(state, bound.agentId, rec.permission.kind, undefined)) {
              armFollowUpWait(ops, rec.requestId);
            }
          }
        }

        const agentIsRunning =
          page.agent?.status === "running" ||
          page.agent?.status === "initializing" ||
          page.agent?.activeTurn != null;
        const activeId = page.agent?.activeTurn?.turnId ?? null;
        const turnDecision = classifySnapshotTurn(
          state,
          bound,
          activeId,
          agentIsRunning,
          label.startedSeq,
        );

        if (turnDecision === "seal_on_idle") {
          const t = bound.turn!;
          t.sealed = true;
          t.sealedBySnapshot = true;
          bound.lastTurnSealedSeq = state.eventSeq;
          if (t.id !== null) bound.lastEndedTurnId = t.id;
          clearTurnCardDue(bound.agentId, bound.generation, t.startedSeq);
          // 快照见空闲只做中性收尾：绝不写死 completed，也不占用 notified 去重键（由真实 hookTurnEnded 定夺终态）。
          // 即使此前尚未建卡也补发中性终卡（写卡失败时通过 fallbackHeader 退回纯文本提醒），避免无任何提示。
          const ts = now();
          const proj = projectTurnView({
            page,
            turnId: t.id,
            fallbackTitle: bound.title,
            now: ts,
          });
          const neutralView: ReplyView = {
            title: page.agent?.title ?? bound.title,
            phase: "已结束（状态待核对）",
            updatedAt: ts,
            text: proj.text || t.view.text,
            incomplete: true,
          };
          finalizeTurnCard(
            ctx,
            bound,
            t,
            neutralView,
            undefined,
            `${neutralView.title} · 已结束（状态待核对）`,
          );
        } else if (turnDecision === "backfill_id") {
          bound.turn!.id = activeId;
        } else if (turnDecision === "new_turn") {
          abandonTurn(bound);
          bound.turn = createTurnCardObj(activeId, page.agent?.title ?? bound.title, state.eventSeq);
          bound.sent = null;
          if (ops.followUpWait && label.startedSeq > ops.followUpWait.armedAtSeq) {
            clearFollowUpWait(ops);
          }
        }

        if (
          bound.turn &&
          !bound.turn.sealed &&
          (turnDecision === "new_turn" || turnDecision === "backfill_id" || turnDecision === "keep_current")
        ) {
          bound.turn.view = projectTurnView({
            page,
            turnId: bound.turn.id,
            fallbackTitle: bound.title,
            now: now(),
          });
          queueTurnCardWrite(ctx, bound, bound.turn);
        }

        // 无回合命令（如 /goal pause）或断线结束清 bound.sent
        if (
          bound.sent !== null &&
          bound.sent.sendSettledSeq !== null &&
          label.startedSeq >= bound.sent.sendSettledSeq &&
          !agentIsRunning &&
          !hasBlockingRequest(state, bound.agentId) &&
          bound.snapshotPendingIds.size === 0
        ) {
          bound.sent = null;
        }

        bound.view = "ready";
        if (bound.dirty) scheduleRead(ctx, bound);
        stepTail(ctx);
        return;
      }

      case "readFinalText": {
        const res = outcome.ok ? (outcome.value as FinalText) : { text: "", incomplete: true };
        const matchedTurn = opRec?.turn;
        const built = buildFinalTurnView({
          agentTitle: label.agentTitle,
          outcome: label.outcome,
          text: res.text,
          incomplete: res.incomplete,
          now: now(),
        });
        if (
          state.closed ||
          !state.bound ||
          state.bound.agentId !== label.agentId ||
          state.bound.generation !== label.generation ||
          state.ops.get(label.agentId)?.archived
        ) {
          return;
        }
        if (matchedTurn) {
          finalizeTurnCard(ctx, state.bound, matchedTurn, built.view, built.reminder);
          return;
        }
        // 迟到的旧回合（未匹配当前正在进行的 turnCard）：另发带轮次号的独立文字通知，不修改当前回复卡。
        const suffix = `（轮次 ${label.turnId.slice(0, 8)}）${built.view.text ? `\n${built.view.text}` : ""}`;
        emitSendText(ctx, label.chatId, `${built.reminder}${suffix}`);
        return;
      }

      case "replyCardWrite": {
        const turn = opRec?.turn;
        if (!turn) return;
        if (turn.writingOpId === opId) turn.writingOpId = null;

        if (label.isFinalize) {
          if (outcome.ok) {
            if (typeof outcome.value === "string" && !turn.messageId) {
              turn.messageId = outcome.value;
            }
            if (label.reminder !== undefined) {
              emitSendText(ctx, label.chatId, label.reminder);
            }
          } else if (label.fallbackText !== undefined) {
            emitSendText(ctx, label.chatId, label.fallbackText);
          }
          drainTurnCardWrite(ctx, label.agentId, label.generation, label.chatId, turn);
          return;
        }

        if (outcome.ok) {
          if (typeof outcome.value === "string" && !turn.messageId) {
            turn.messageId = outcome.value;
          }
        } else {
          if (!turn.messageId && !(outcome.error instanceof CardTimeoutError)) {
            turn.creationFailed = true;
          }
        }
        drainTurnCardWrite(ctx, label.agentId, label.generation, label.chatId, turn);
        return;
      }

      case "requestCardSend": {
        const rec = state.requests.get(label.requestId);
        if (!rec) return;

        // A3: 若此发卡操作对应已退位的旧卡（switch-back 时移入 retiredCards），拿到 messageId 后补写过期终态并移除。
        const retiredIdx = rec.retiredCards.findIndex((r) => r.sendOpId === opId);
        if (retiredIdx >= 0) {
          const [retired] = rec.retiredCards.splice(retiredIdx, 1);
          if (outcome.ok) {
            const val = outcome.value as { messageId: string };
            emitCardUpdate(ctx, val.messageId, retired!.finalCard);
          }
          maybeCleanupRequest(state, rec);
          return;
        }

        if (rec.card.sendOpId === opId) rec.card.sendOpId = null;

        if (!outcome.ok) {
          logErrMeta("permission notice fallback send", outcome.error);
          rec.card.status = "fallback_text";
          revokeRequestTokens(rec, "卡片已过期");
          if (
            rec.lifecycle === "open" &&
            !state.closed &&
            !state.ops.get(rec.agentId)?.archived &&
            state.bound?.agentId === rec.agentId &&
            state.bound.generation === rec.card.displayGeneration
          ) {
            const actionWord = label.permissionKind === "question" ? "回答" : "处理";
            const kindWord = label.permissionKind === "question" ? "提问" : "审批/操作";
            emitSendText(
              ctx,
              label.chatId,
              `${label.agentTitle} 有待处理的${kindWord}（${label.summary}），卡片发送失败，请回 Paseo ${actionWord}。`,
            );
          }
          maybeCleanupRequest(state, rec);
          return;
        }

        const { messageId, usedNoticeFallback } = outcome.value as {
          messageId: string;
          usedNoticeFallback: boolean;
        };
        rec.card.messageId = messageId;
        if (usedNoticeFallback) {
          revokeRequestTokens(rec, "卡片已过期");
        }

        if (rec.card.pendingFinalCard) {
          const finalCard = rec.card.pendingFinalCard;
          rec.card.pendingFinalCard = null;
          if (rec.card.status !== "expired") rec.card.status = "finalized";
          emitCardUpdate(ctx, messageId, finalCard);
          maybeCleanupRequest(state, rec);
          return;
        }

        if (
          state.closed ||
          rec.lifecycle === "settled" ||
          rec.lifecycle === "archived" ||
          rec.card.status === "expired" ||
          state.ops.get(rec.agentId)?.archived ||
          state.bound?.agentId !== rec.agentId ||
          state.bound.generation !== rec.card.displayGeneration
        ) {
          revokeRequestTokens(rec, "卡片已过期");
          rec.card.status = "expired";
          const expCard =
            rec.card.finalCard ??
            cards.permissionResolved({
              agentTitle: rec.agentTitle,
              outcome: "expired",
              detail: "会话已切换",
            });
          rec.card.finalCard = expCard;
          emitCardUpdate(ctx, messageId, expCard);
          maybeCleanupRequest(state, rec);
          return;
        }

        if (usedNoticeFallback) {
          rec.card.status = "fallback_text";
          rec.card.pendingRotate = null;
          return;
        }

        rec.card.status = "active";
        if (rec.card.pendingRotate) {
          const pr = rec.card.pendingRotate;
          rec.card.pendingRotate = null;
          rotateRequestCard(ctx, rec, pr.validationError);
        }
        return;
      }

      case "requestCardRotate": {
        const rec = state.requests.get(label.requestId);
        if (!rec) {
          for (const token of label.newTokens) state.activeTokens.delete(token);
          return;
        }

        // A3: 若该换卡操作对应 retiredCards 中的旧卡（换卡期间 A->B->A 补发了新卡），
        // 仅收回该旧 PATCH 的 newTokens，并若 PATCH 成功则返回用 retired.finalCard 覆盖旧卡！
        const retiredIdx = rec.retiredCards.findIndex((r) => r.rotateOpId === opId);
        if (retiredIdx >= 0) {
          for (const token of label.newTokens) state.activeTokens.delete(token);
          const [retired] = rec.retiredCards.splice(retiredIdx, 1);
          const msgId = retired!.messageId ?? label.messageId;
          if ((outcome.ok || outcome.error instanceof CardTimeoutError) && msgId) {
            emitCardUpdate(ctx, msgId, retired!.finalCard);
          }
          maybeCleanupRequest(state, rec);
          return;
        }

        if (rec.card.rotateOpId === opId) rec.card.rotateOpId = null;

        // 类别 ④：期间已终结、归档、过期或切出当前绑定 -> 收回新 token 并覆盖还原 finalCard（即使卡面已被迟到 PATCH 改写）
        if (
          state.closed ||
          rec.lifecycle !== "open" ||
          rec.card.status === "expired" ||
          rec.card.displayGeneration !== label.generation ||
          state.ops.get(rec.agentId)?.archived ||
          state.bound?.agentId !== rec.agentId ||
          state.bound.generation !== rec.card.displayGeneration
        ) {
          for (const token of label.newTokens) {
            state.activeTokens.delete(token);
            rec.card.tokens.delete(token);
          }
          const msgId = rec.card.messageId ?? label.messageId;
          if (msgId && rec.card.finalCard) {
            emitCardUpdate(ctx, msgId, rec.card.finalCard);
          }
          rec.card.pendingRotate = null;
          maybeCleanupRequest(state, rec);
          return;
        }

        // 类别 ①：成功且仍 open 同代次 -> 退休未点击旧 token，保留新 token，消费 pendingRotate
        if (outcome.ok) {
          retireTokenSet(
            label.oldTokens,
            rec.card.tokens,
            "请求已更新，请使用最新卡片重试",
          );
          rec.card.status = "active";
          if (rec.card.pendingRotate) {
            const pr = rec.card.pendingRotate;
            rec.card.pendingRotate = null;
            rotateRequestCard(ctx, rec, pr.validationError);
          }
          return;
        }

        // 类别 ③：PATCH 超时 -> 卡面未知，同时保留未点击旧 token 与新 token，使双方皆可重试
        if (outcome.error instanceof CardTimeoutError) {
          logErrMeta(`updateCard timeout ${short(label.messageId)}`, outcome.error);
          rec.card.status = "active";
          if (rec.card.pendingRotate) {
            const pr = rec.card.pendingRotate;
            rec.card.pendingRotate = null;
            rotateRequestCard(ctx, rec, pr.validationError);
          }
          return;
        }

        // 类别 ②：明确 HTTP 拒收 -> 收回未送达新 token，保留旧按钮 token 并提示用户可点其余按钮或回 Paseo
        logErrMeta(`updateCard ${short(label.messageId)}`, outcome.error);
        for (const token of label.newTokens) {
          state.activeTokens.delete(token);
          rec.card.tokens.delete(token);
        }
        rec.card.status = "active";
        rec.card.pendingRotate = null;
        emitSendText(ctx, label.chatId, "卡片刷新失败，可尝试点击其他按钮，或回 Paseo 处理。");
        return;
      }

      case "respondPermission": {
        const rec = state.requests.get(label.requestId);
        // 严格校验 activeOpId === opId（T07）：旧失败/残留回调绝不抹当前重试
        if (!rec || rec.lifecycle !== "in_flight" || rec.activeOpId !== opId) {
          return;
        }

        const res: RespondPermissionResult = outcome.ok
          ? (outcome.value as RespondPermissionResult)
          : {
              ok: false,
              reason: state.connected && paseo.isReady() ? "failed" : "unknown",
            };
        const ops = getOrCreateOps(state, rec.agentId);

        if (res.ok) {
          // 获 DaemonClient 定向回执：确认本地提交结果胜出（除非 earlier mismatch 已结清）。
          await settleRequest(ctx, rec, label.outcome, label.outcome, label.detail, {
            fallbackMessageId: label.fallbackMessageId,
          });
          if (ctx.isClosed()) return;
          if (shouldArmFollowUpWait(state, rec.agentId, rec.permission.kind, label.response.behavior)) {
            armFollowUpWait(ops, rec.requestId);
          }
          stepTail(ctx);
          return;
        }

        if (res.reason === "not_pending") {
          const observedBehavior = rec.observedResolution?.resolution?.behavior;
          await settleRequest(ctx, rec, "resolved_elsewhere", "resolved_elsewhere", undefined, {
            externalAgentTitle: rec.agentTitle,
            fallbackMessageId: label.fallbackMessageId,
          });
          if (ctx.isClosed()) return;
          emitSendText(ctx, label.chatId, "该请求已处理。");
          if (
            shouldArmFollowUpWait(
              state,
              rec.agentId,
              rec.permission.kind,
              observedBehavior,
            )
          ) {
            armFollowUpWait(ops, rec.requestId);
          }
          stepTail(ctx);
          return;
        }

        // 若在途期间已观察到匹配/模糊领域解决（如 OpenCode 只有 { behavior: "allow" } 且无定向回执），
        // 或 Paseo 返回 unconfirmed：统一写中性 unconfirmed（“请求已处理，结果待核对”），绝不猜写具体答案！
        if (res.reason === "unconfirmed" || rec.observedResolution !== null) {
          const observedBehavior = rec.observedResolution?.resolution?.behavior ?? label.response.behavior;
          const extTitle = rec.observedResolution?.agentTitle ?? rec.agentTitle;
          await settleRequest(
            ctx,
            rec,
            "unconfirmed",
            "unconfirmed",
            "请求已处理，结果待核对",
            {
              externalAgentTitle: extTitle,
              fallbackMessageId: label.fallbackMessageId,
            },
          );
          if (ctx.isClosed()) return;
          if (shouldArmFollowUpWait(state, rec.agentId, rec.permission.kind, observedBehavior)) {
            armFollowUpWait(ops, rec.requestId);
          }
          stepTail(ctx);
          return;
        }

        // 失败且仍在 pending 或断线：按 4 分流恢复（§6.5.3 + T30）
        rec.activeOpId = null;
        rec.submitted = null;
        rec.observedResolution = null;
        const clickedTok = rec.lastClickedToken ?? null;
        rec.lastClickedToken = null;

        if (ops.archived) {
          if (clickedTok && state.retiredTokens.has(clickedTok)) {
            state.retiredTokens.set(clickedTok, "卡片已过期");
          }
          rec.lifecycle = "archived";
          maybeCleanupRequest(state, rec);
          return;
        }

        rec.lifecycle = "open";
        const isCurrentAgent = state.bound !== null && state.bound.agentId === rec.agentId;
        if (!isCurrentAgent) {
          if (clickedTok && state.retiredTokens.has(clickedTok)) {
            state.retiredTokens.set(clickedTok, "卡片已过期");
          }
          // 已切到其他会话：不改旧卡，保留 open 等切回该会话后再由快照补发新卡。
          emitSendText(
            ctx,
            label.chatId,
            res.reason === "unknown"
              ? "审批结果不确定，未重复提交，请到 Paseo 核对。"
              : `审批未成功（${res.reason}），未重复提交，请到 Paseo 核对。`,
          );
          stepTail(ctx);
          return;
        }

        const canRotateInPlace =
          state.bound!.generation === rec.card.displayGeneration &&
          rec.card.status !== "expired" &&
          rec.card.status !== "none" &&
          rec.card.status !== "fallback_text";

        if (clickedTok && state.retiredTokens.has(clickedTok)) {
          state.retiredTokens.set(
            clickedTok,
            canRotateInPlace
              ? "请求已更新，请使用最新卡片重试"
              : rec.card.status === "expired" || state.bound!.generation !== rec.card.displayGeneration
                ? "卡片已过期"
                : "请求已更新，请使用最新卡片重试",
          );
        }

        if (canRotateInPlace) {
          rotateRequestCard(ctx, rec);
        } else {
          // A->B->A 切回期间旧卡已过期，或尚无可用互动卡：在当前绑定立即补发新卡，避免队列永久阻塞。
          await ensureRequestCard(ctx, state.bound!, rec.agentTitle, rec.permission, {
            backfill: false,
            forceNew: true,
          });
          if (ctx.isClosed()) return;
        }

        emitSendText(
          ctx,
          state.bound!.chatId,
          res.reason === "unknown"
            ? "审批结果不确定，未重复提交，请到 Paseo 核对。"
            : `审批未成功（${res.reason}），未重复提交，请到 Paseo 核对。`,
        );
        stepTail(ctx);
        return;
      }

      case "shellResolveCwd": {
        const ts = now();
        const resolved = outcome.ok
          ? (outcome.value as { cwd?: string; workspaces?: WorkspaceSummary[] })
          : undefined;
        if (resolved?.workspaces) {
          state.workspaceCache = resolved.workspaces;
          state.workspaceCacheAt = ts;
        }
        const cwd = typeof resolved?.cwd === "string" ? resolved.cwd : deps.defaultCwd;
        const risk = describeRisk(label.command);
        if (risk) {
          const pending: PendingShellCommand = {
            id: `${ts.toString(36)}-p${++state.shellSeq}`,
            command: label.command,
            cwd,
            chatId: label.chatId,
            risk,
            at: ts,
          };
          const prevPending = state.persisted.shellPending;
          state.persisted.shellPending = pending;
          const saved = await ctx.save();
          if (!saved) {
            state.persisted.shellPending = prevPending;
            if (ctx.isClosed()) return;
            emitSendText(ctx, label.chatId, "状态写盘失败，危险命令未暂存，未执行。", [], opRec?.done);
            return;
          }
          if (ctx.isClosed()) return;
          const confirmCard = cards.shellConfirm({
            pending,
            connected: state.connected && paseo.isReady(),
          });
          const confirmOpId = ctx.nextOpId();
          if (opRec?.done) opRecords.set(confirmOpId, { done: opRec.done });
          ctx.effect({
            opId: confirmOpId,
            label: { kind: "shellConfirmCard", pendingId: pending.id, chatId: label.chatId },
            run: () => feishu.sendCard(label.chatId, confirmCard),
          });
          return;
        }
        const jobId = `${ts.toString(36)}-${++state.shellSeq}`;
        const startingJob: ShellJob = {
          id: jobId,
          command: label.command,
          cwd,
          chatId: label.chatId,
          startedAt: ts,
          endedAt: null,
          exitCode: null,
          pid: null,
          logPath: deps.shell.logPath(jobId),
          notified: false,
          status: "starting",
        };
        const prevJobs = [...state.persisted.shellJobs];
        appendShellJobInMemory(startingJob);
        const saved = await ctx.save();
        if (!saved) {
          state.persisted.shellJobs = prevJobs;
          if (ctx.isClosed()) return;
          emitSendText(ctx, label.chatId, "状态写盘失败，命令未执行。", [label.command], opRec?.done);
          return;
        }
        if (ctx.isClosed()) return;
        dispatchShellStart(ctx, {
          jobId,
          chatId: label.chatId,
          command: label.command,
          cwd,
          ...(opRec?.done ? { done: opRec.done } : {}),
        });
        return;
      }

      case "shellConfirmCard": {
        if (!outcome.ok) {
          logErrMeta("shell confirm card", outcome.error, { pendingId: label.pendingId });
          emitSendText(ctx, label.chatId, "确认卡发送失败，命令未执行。", [], opRec?.done);
          return;
        }
        opRec?.done?.();
        return;
      }

      case "shellStart": {
        if (!outcome.ok) {
          state.persisted.shellJobs = state.persisted.shellJobs.filter(
            (j) => !(j.id === label.jobId && j.status === "starting"),
          );
          if (!(await ctx.save())) state.saveRetryPending = true;
          if (ctx.isClosed()) return;
          logErr("shell start", outcome.error, [label.command]);
          emitSendText(ctx, label.chatId, "命令未能启动。", [], opRec?.done);
          return;
        }
        const job = outcome.value as ShellJob;
        const normalizedJob: ShellJob =
          job.endedAt === null ? { ...job, status: "running" } : { ...job };
        if (normalizedJob.endedAt !== null) delete normalizedJob.status;
        upsertShellJobInMemory(normalizedJob);
        if (!(await ctx.save())) state.saveRetryPending = true;
        if (ctx.isClosed()) return;
        logInfo("shell.started", { id: job.id, cwd: job.cwd, pid: job.pid });
        emitSendText(
          ctx,
          label.chatId,
          `已启动 #${job.id}\n${job.command}\n工作目录：${job.cwd}\n结束时把结果发到这里；/shell log ${job.id} 看当前输出。`,
          [job.command],
          opRec?.done,
        );
        ensureShellPoller();
        dispatchShellPoll(ctx);
        return;
      }

      case "shellRecoverStarting": {
        if (outcome.ok) {
          const probes = outcome.value as Array<{ job: ShellJob; probe: ShellStartingProbe }>;
          const pendingCards: ShellJob[] = [];
          const pendingNotices: Array<{ chatId: string; text: string; sensitive?: readonly string[] }> = [];
          let changed = false;
          for (const { job, probe } of probes) {
            const idx = state.persisted.shellJobs.findIndex((j) => j.id === job.id);
            if (idx < 0) continue;
            const prev = state.persisted.shellJobs[idx]!;
            let merged = mergeShellJob(prev, probe.job);
            if (probe.kind === "recovered" && merged.endedAt !== null && !prev.notified && !state.closed) {
              // 恢复到的已结束任务不在发卡前写 notified=true，待结果送达后再持久化（宁可在崩溃窗口重发一次，绝不漏发）。
              pendingCards.push(merged);
            } else if (probe.kind === "log_only") {
              pendingNotices.push({
                chatId: merged.chatId,
                text:
                  merged.pid !== null
                    ? `重启前启动中的任务 #${merged.id} 已找回日志文件（${merged.logPath}），但无法核实目标 PID 身份；可用 /shell log ${merged.id} 查看输出，如需终止请到宿主机核对。`
                    : `重启前启动中的任务 #${merged.id} 已找回日志文件（${merged.logPath}），尚未拿到 PID；可用 /shell log ${merged.id} 查看输出，如需终止请到宿主机核对。`,
              });
            } else if (probe.kind === "missing") {
              const { status: _drop, ...rest } = merged;
              merged = { ...rest, endedAt: merged.endedAt ?? now(), exitCode: null, notified: true };
              pendingNotices.push({
                chatId: merged.chatId,
                text: `服务重启前任务 #${merged.id} 处于启动中状态，未找到日志文件或 PID（可能未启动或已退出），请到宿主机核对：${merged.command}`,
                sensitive: [merged.command],
              });
            }
            state.persisted.shellJobs[idx] = merged;
            changed = true;
          }
          if (changed) {
            if (!(await ctx.save())) state.saveRetryPending = true;
            if (ctx.isClosed()) return;
          }
          for (const cardJob of pendingCards) {
            if (!notifyingShellJobs.has(cardJob.id)) {
              notifyingShellJobs.add(cardJob.id);
              sendShellResultEffect(ctx, cardJob, true);
            }
          }
          for (const notice of pendingNotices) {
            emitSendText(ctx, notice.chatId, notice.text, notice.sensitive ?? []);
          }
        }
        ensureShellPoller();
        dispatchShellPoll(ctx);
        return;
      }

      case "shellKill": {
        if (!outcome.ok) {
          logErr("shell kill", outcome.error);
          opRec?.done?.();
          return;
        }
        const { outcome: killOutcome, settled } = outcome.value as {
          outcome: "signaled" | "already_ended" | "no_pid" | "mismatch" | "unverified" | "not_alive";
          settled: ShellJob;
        };
        const idx = state.persisted.shellJobs.findIndex((j) => j.id === label.job.id);
        let mergedEnded = killOutcome === "already_ended" || killOutcome === "not_alive";
        let changed = false;
        if (idx >= 0) {
          const prev = state.persisted.shellJobs[idx]!;
          const merged = mergeShellJob(prev, settled);
          if (merged.endedAt !== null && !merged.notified && !notifyingShellJobs.has(merged.id) && !state.closed) {
            merged.notified = true;
            notifyingShellJobs.add(merged.id);
            sendShellResultEffect(ctx, merged, true);
          }
          changed =
            merged.endedAt !== prev.endedAt ||
            merged.exitCode !== prev.exitCode ||
            merged.notified !== prev.notified ||
            merged.pid !== prev.pid ||
            merged.status !== prev.status;
          if (changed) state.persisted.shellJobs[idx] = merged;
          mergedEnded = merged.endedAt !== null;
        }
        if (mergedEnded) {
          if (changed) {
            if (!(await ctx.save())) state.saveRetryPending = true;
            if (ctx.isClosed()) return;
          }
          if (!state.persisted.shellJobs.some((j) => j.endedAt === null && j.status !== "starting")) {
            stopShellPoller();
          }
          const endedReply =
            killOutcome === "signaled"
              ? `已向 #${label.job.id} 发送终止信号。`
              : killOutcome === "mismatch" || killOutcome === "unverified"
                ? `#${label.job.id} 无法核实目标进程身份（可能已退出并发生 PID 复用，或当前系统不支持 /proc 校验），已拒绝发送终止信号，请到宿主机核对（日志：${label.job.logPath}）。`
                : `#${label.job.id} 已经结束了。`;
          emitSendText(ctx, label.chatId, endedReply, [], opRec?.done);
          return;
        }
        if (killOutcome !== "signaled") {
          if (changed) {
            if (!(await ctx.save())) state.saveRetryPending = true;
            if (ctx.isClosed()) return;
          }
          const refuseReply =
            killOutcome === "no_pid"
              ? `#${label.job.id} 尚未记录到 PID，无法通过 /shell kill 终止，请到宿主机核对（日志：${label.job.logPath}）。`
              : `#${label.job.id} 无法核实目标进程身份（可能已退出并发生 PID 复用，或当前系统不支持 /proc 校验），已拒绝发送终止信号，请到宿主机核对（日志：${label.job.logPath}）。`;
          emitSendText(ctx, label.chatId, refuseReply, [], opRec?.done);
          return;
        }
        emitSendText(ctx, label.chatId, `已向 #${label.job.id} 发送终止信号。`, [], opRec?.done);
        dispatchShellPoll(ctx);
        return;
      }

      case "shellPoll": {
        state.shellPolling = false;
        if (outcome.ok) {
          const updates = outcome.value as ShellJob[];
          let changed = false;
          for (const next of updates) {
            const idx = state.persisted.shellJobs.findIndex((j) => j.id === next.id);
            if (idx < 0) continue;
            const prev = state.persisted.shellJobs[idx]!;
            const merged = mergeShellJob(prev, next);
            if (merged.endedAt !== null && !merged.notified && !notifyingShellJobs.has(merged.id) && !state.closed) {
              // T21: 派发通知前先在步骤内占位 notified=true 并持久化（或由同一对象防重），防并发 poll 重复发送！
              merged.notified = true;
              notifyingShellJobs.add(merged.id);
              sendShellResultEffect(ctx, merged, true);
            }
            if (
              merged.endedAt === prev.endedAt &&
              merged.exitCode === prev.exitCode &&
              merged.notified === prev.notified &&
              merged.pid === prev.pid &&
              merged.status === prev.status
            ) {
              continue;
            }
            state.persisted.shellJobs[idx] = merged;
            changed = true;
          }
          if (changed) {
            if (!(await ctx.save())) state.saveRetryPending = true;
            if (ctx.isClosed()) return;
          }
        }
        if (!state.persisted.shellJobs.some((j) => j.endedAt === null && j.status !== "starting")) {
          stopShellPoller();
        }
        return;
      }

      case "shellTail": {
        notifyingShellJobs.delete(label.job.id);
        const delivered =
          outcome.ok && Boolean((outcome.value as { delivered?: boolean } | undefined)?.delivered);
        if (label.logNotified && delivered && !state.closed && !ctx.isClosed()) {
          const idx = state.persisted.shellJobs.findIndex((j) => j.id === label.job.id);
          if (idx >= 0 && !state.persisted.shellJobs[idx]!.notified) {
            state.persisted.shellJobs[idx] = { ...state.persisted.shellJobs[idx]!, notified: true };
            if (!(await ctx.save())) state.saveRetryPending = true;
          }
        }
        opRec?.done?.();
        return;
      }
    }
  }

  // ───────── 主执行器 ─────────

  let unsubConnection: (() => void) | null = null;

  const executor = createExecutor<SessionEvent, EffectLabel>({
    save: () => storeDep.save(state.persisted),
    log: (scope, err, detail) => {
      logError(scope, err, detail ? (detail as Record<string, string | number>) : {});
    },
    step: async (event, ctx) => {
      state.eventSeq += 1;

      if (event.type === "effectDone") {
        await handleEffectDone(ctx, event);
        return;
      }

      switch (event.type) {
        case "startup": {
          if (state.startupDone || state.closed || ctx.isClosed()) return;
          const possibleSentTexts: string[] = [];
          const directNotices: Array<{ agentId: string; messageId: string; chatId: string; text: string }> = [];
          let mutated = false;
          if (state.startupLeftovers.length > 0) {
            const notifyChat = state.persisted.binding?.chatId ?? "";
            for (const [agentId, item] of state.startupLeftovers) {
              const cur = state.persisted.inFlight[agentId];
              if (!cur || cur.id !== item.id) continue;
              if (cur.origin === "direct_immediate") {
                // steer / interrupt 直发不转入普通队列，也不能断言未发出；先登记核对提示，送达后再删记录。
                if (notifyChat) {
                  directNotices.push({ agentId, messageId: cur.id, chatId: notifyChat, text: cur.text });
                } else {
                  delete state.persisted.inFlight[agentId];
                  if (state.persisted.deliveries[cur.id]?.state === "claimed") {
                    state.persisted.deliveries[cur.id] = { state: "unknown", at: now() };
                  }
                  mutated = true;
                }
              } else if (cur.clientMessageId) {
                // 带稳定 clientMessageId 的记录由 Paseo MessageReceipts 幂等去重：重启安全放回队首。
                const q = state.persisted.queue[agentId] ?? (state.persisted.queue[agentId] = []);
                if (!q.some((existing) => existing.id === cur.id)) {
                  q.unshift(toQueuedMessage(cur));
                }
                if (state.persisted.deliveries[cur.id]?.state === "claimed") {
                  state.persisted.deliveries[cur.id] = { state: "accepted", at: now() };
                }
                delete state.persisted.inFlight[agentId];
                mutated = true;
              } else {
                // 无 clientMessageId 的旧版残留无法在 Paseo 去重：清理而不自动重发，提示核对。
                delete state.persisted.inFlight[agentId];
                mutated = true;
                if (notifyChat) {
                  possibleSentTexts.push(cur.text);
                }
              }
            }
            if (mutated) {
              if (!(await ctx.save())) state.saveRetryPending = true;
              if (ctx.isClosed()) return;
            }
            for (const notice of directNotices) {
              if (ctx.isClosed()) break;
              const noticeText = `重启前的打断/插话消息可能已发出，也可能没有，请先在 Paseo 核对再决定是否重发：「${notice.text.replace(/\s+/g, " ").slice(0, 120)}」`;
              ctx.effect({
                opId: ctx.nextOpId(),
                label: {
                  kind: "startupDirectNotice",
                  agentId: notice.agentId,
                  messageId: notice.messageId,
                  chatId: notice.chatId,
                  text: notice.text,
                  noticeText,
                },
                run: () => feishu.sendText(notice.chatId, noticeText),
              });
            }
            for (const text of possibleSentTexts) {
              emitSendText(
                ctx,
                notifyChat,
                `服务重启前有一条排队消息处于发送中状态，可能已发出，未重发（请到 Paseo 核对）：「${text.replace(/\s+/g, " ").slice(0, 120)}」`,
                [text],
              );
            }
          }
          const startingJobs = state.persisted.shellJobs.filter(
            (j) => j.endedAt === null && j.status === "starting",
          );
          if (startingJobs.length > 0 && !ctx.isClosed()) {
            ctx.effect({
              opId: ctx.nextOpId(),
              label: { kind: "shellRecoverStarting" },
              run: () =>
                Promise.all(
                  startingJobs.map(async (job) => {
                    try {
                      return { job, probe: await deps.shell.probeStarting(job) };
                    } catch (err) {
                      logErr("shell recover starting", err);
                      return { job, probe: { kind: "log_only", job } satisfies ShellStartingProbe };
                    }
                  }),
                ),
            });
          }
          ensureShellPoller();
          for (const job of state.persisted.shellJobs) {
            if (job.endedAt !== null && !job.notified && !notifyingShellJobs.has(job.id) && !ctx.isClosed()) {
              notifyingShellJobs.add(job.id);
              sendShellResultEffect(ctx, job, true);
            }
          }
          state.startupDone = true;
          if (
            state.connected &&
            paseo.isReady() &&
            state.bound &&
            !state.ops.get(state.bound.agentId)?.archived &&
            state.bound.view !== "ready"
          ) {
            startObservation(ctx, state.bound);
          }
          stepTail(ctx);
          return;
        }

        case "paseoConnection": {
          if (state.closed || ctx.isClosed()) return;
          state.connected = event.connected;
          if (!event.connected) {
            if (state.bound && !state.ops.get(state.bound.agentId)?.archived && state.bound.view !== "archived") {
              unsubscribeBound();
              state.bound.observationId += 1;
              state.bound.established = false;
              state.bound.dirty = false;
              state.bound.view = "unknown";
            }
            return;
          }
          if (state.saveRetryPending) {
            if (await ctx.save()) state.saveRetryPending = false;
            if (ctx.isClosed()) return;
          }
          if (state.bound) {
            const boundOps = state.ops.get(state.bound.agentId);
            if (boundOps) {
              boundOps.advanceAfter = 0;
              clearAdvanceTimer(state.bound.agentId);
            }
          }
          if (
            state.startupDone &&
            state.bound &&
            !state.ops.get(state.bound.agentId)?.archived &&
            state.bound.view !== "ready" &&
            (!activeSubscription ||
              activeSubscription.agentId !== state.bound.agentId ||
              activeSubscription.generation !== state.bound.generation ||
              activeSubscription.observationId !== state.bound.observationId)
          ) {
            startObservation(ctx, state.bound);
          }
          stepTail(ctx);
          return;
        }

        case "text": {
          await handleTextStep(ctx, event.msg, event.done);
          return;
        }

        case "cardAction": {
          await handleCardActionStep(ctx, event.evt, event.respond);
          return;
        }

        case "hookTurnStarted": {
          await handleHookTurnStarted(ctx, event.agentId, event.agentTitle, event.turnId);
          return;
        }

        case "hookTurnEnded": {
          await handleHookTurnEnded(ctx, event);
          return;
        }

        case "hookPermissionRequested": {
          await handleHookPermissionRequested(ctx, event.agentId, event.agentTitle, event.permission);
          return;
        }

        case "hookPermissionResolved": {
          await handlePermissionResolvedEvent(
            ctx,
            event.agentId,
            event.agentTitle,
            event.requestId,
            event.resolution,
          );
          return;
        }

        case "hookArchived": {
          if (!isTrackedAgent(state, event.agentId)) return;
          await handleArchived(ctx, event.agentId, event.agentTitle);
          return;
        }

        case "observationReady": {
          const bound = state.bound;
          if (
            state.closed ||
            !bound ||
            bound.agentId !== event.agentId ||
            bound.generation !== event.generation ||
            bound.observationId !== event.observationId ||
            state.ops.get(bound.agentId)?.archived ||
            bound.view === "faulted" ||
            bound.view === "archived"
          ) {
            return;
          }
          clearReadyTimer();
          bound.established = true;
          bound.dirty = true;
          scheduleRead(ctx, bound);
          return;
        }

        case "observationFailed":
        case "observationTimeout": {
          const bound = state.bound;
          if (
            state.closed ||
            !bound ||
            bound.agentId !== event.agentId ||
            bound.generation !== event.generation ||
            bound.observationId !== event.observationId ||
            state.ops.get(bound.agentId)?.archived ||
            bound.view === "archived"
          ) {
            return;
          }
          clearReadyTimer();
          faultBound(
            ctx,
            bound,
            event.type === "observationTimeout" && state.connected
              ? "观察超时，请稍后重试"
              : "观察中断，状态待核对（不会自动重发）",
          );
          return;
        }

        case "timelineEvent": {
          const bound = state.bound;
          if (
            state.closed ||
            !bound ||
            bound.agentId !== event.agentId ||
            bound.generation !== event.generation ||
            bound.observationId !== event.observationId ||
            state.ops.get(bound.agentId)?.archived ||
            bound.view === "archived"
          ) {
            return;
          }
          const e = event.event.event;
          if (e.type === "error") {
            faultBound(ctx, bound, "观察中断，状态待核对（不会自动重发）");
            return;
          }
          if (e.type === "replacement") {
            bound.history = null;
            bound.epoch = null;
            abandonTurn(bound);
            bound.minValidReadSeq = state.eventSeq;
            bound.lastReadAt = -Infinity;
            bound.view = "unknown";
            bound.dirty = true;
            scheduleRead(ctx, bound);
            return;
          }
          if (e.type === "subscription_restored") {
            bound.minValidReadSeq = state.eventSeq;
            bound.view = "unknown";
            bound.dirty = true;
            scheduleRead(ctx, bound);
            return;
          }
          if (bound.view === "faulted") return;

          if (e.type === "turn_started") {
            await handleHookTurnStarted(ctx, bound.agentId, bound.title, e.turnId ?? null);
          } else if (e.type === "permission_resolved") {
            bound.snapshotPendingIds.delete(e.requestId);
            if (bound.turn && !bound.turn.sealed) {
              bound.turn.view = { ...bound.turn.view, phase: "处理中", updatedAt: now() };
              queueTurnCardWrite(ctx, bound, bound.turn);
            }
            await handlePermissionResolvedEvent(
              ctx,
              bound.agentId,
              bound.title,
              e.requestId,
              e.resolution,
            );
          } else if (e.type === "timeline") {
            if (bound.turn && !bound.turn.sealed) {
              const phase =
                e.item.type === "tool_call"
                  ? "正在使用工具"
                  : e.item.type === "assistant_message"
                    ? "处理中"
                    : bound.turn.view.phase;
              bound.turn.view = { ...bound.turn.view, phase, updatedAt: now() };
            }
          }
          bound.dirty = true;
          scheduleRead(ctx, bound);
          return;
        }

        case "readDue": {
          const bound = state.bound;
          if (
            bound &&
            bound.agentId === event.agentId &&
            bound.generation === event.generation &&
            bound.observationId === event.observationId
          ) {
            scheduleRead(ctx, bound);
          }
          return;
        }

        case "cardDue": {
          const bound = state.bound;
          if (
            bound &&
            bound.agentId === event.agentId &&
            bound.generation === event.generation &&
            bound.turn &&
            bound.turn.startedSeq === event.turnStartedSeq
          ) {
            drainTurnCardWrite(ctx, bound.agentId, bound.generation, bound.chatId, bound.turn);
          }
          return;
        }

        case "shellPollDue": {
          dispatchShellPoll(ctx);
          return;
        }

        case "followUpWaitDue": {
          const ops = state.ops.get(event.agentId);
          if (!ops || ops.followUpWait?.opId !== event.opId) return;
          ops.followUpWait = null;
          stepTail(ctx);
          return;
        }

        case "advanceRetryDue": {
          stepTail(ctx);
          return;
        }

        case "close": {
          if (state.closed) return;
          state.closed = true;
          clearAllTimers();
          unsubConnection?.();
          unsubConnection = null;
          unsubscribeBound();
          state.activeTokens.clear();
          state.retiredTokens.clear();
          state.navigationCards.clear();
          notifyingShellJobs.clear();
          pendingHistory.length = 0;

          // 消费全部未调用的卡片回调与文字完成器（T22）；close 绝不等待外部 I/O（如 shell.start）
          for (const respond of [...pendingCardResponds]) {
            respond(toast("error", "服务已关闭"));
          }
          pendingCardResponds.clear();
          for (const done of [...pendingTextDones]) {
            done();
          }
          pendingTextDones.clear();
          pendingPickerDone?.();
          pendingPickerDone = undefined;

          for (const rec of opRecords.values()) {
            rec.respond?.(toast("error", "服务已关闭"));
            rec.done?.();
          }
          opRecords.clear();
          return;
        }
      }
    },
  });

  // 先投 startup 再订阅连接状态，确保 startup 永远位于队列首部且连接变化不丢事件。
  executor.post({ type: "startup" });
  unsubConnection = paseo.onConnectionState((connected) => {
    if (!state.closed && !executor.isClosing()) {
      executor.post({ type: "paseoConnection", connected });
    }
  });

  function currentScope(): BindingScope | null {
    if (state.closed || executor.isClosing() || state.switching !== null || !state.bound) return null;
    return {
      generation: state.bound.generation,
      agentId: state.bound.agentId,
      chatId: state.bound.chatId,
    };
  }

  return {
    handleText(msg: IncomingText): Promise<void> {
      if (state.closed || executor.isClosing()) return Promise.resolve();
      return new Promise<void>((resolve) => {
        executor.post({ type: "text", msg, done: trackDone(resolve) });
      });
    },

    handleCardAction(evt: IncomingCardAction): Promise<CardResponse> {
      if (state.closed || executor.isClosing()) return Promise.resolve(toast("error", "服务已关闭"));
      return new Promise<CardResponse>((resolve) => {
        executor.post({ type: "cardAction", evt, respond: trackRespond(resolve) });
      });
    },

    onTurnStarted(agentId: string, agentTitle: string, turnId: string | null): void {
      if (!state.closed && !executor.isClosing()) executor.post({ type: "hookTurnStarted", agentId, agentTitle, turnId });
    },

    onTurnEnded(
      agentId: string,
      agentTitle: string,
      turnId: string | null,
      outcome: TurnEndedOutcome,
      hookPaseo?: PaseoApi,
    ): void {
      if (!state.closed && !executor.isClosing()) {
        executor.post({ type: "hookTurnEnded", agentId, agentTitle, turnId, outcome, hookPaseo });
      }
    },

    onPermissionRequested(agentId: string, agentTitle: string, permission: PendingPermission): void {
      if (!state.closed && !executor.isClosing()) {
        executor.post({ type: "hookPermissionRequested", agentId, agentTitle, permission });
      }
    },

    onPermissionResolved(
      agentId: string,
      agentTitle: string,
      requestId: string,
      resolution?: AgentPermissionResponse,
    ): void {
      if (!state.closed && !executor.isClosing()) {
        executor.post({ type: "hookPermissionResolved", agentId, agentTitle, requestId, resolution });
      }
    },

    onAgentArchived(agentId: string, agentTitle: string): void {
      if (!state.closed && !executor.isClosing()) executor.post({ type: "hookArchived", agentId, agentTitle });
    },

    currentScope,

    idle(): Promise<void> {
      return executor.idle();
    },

    async close(): Promise<void> {
      await executor.close({ type: "close" });
    },
  };
}
