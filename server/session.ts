import { randomBytes } from "node:crypto";
import type { AgentPermissionRequest, AgentPermissionResponse } from "@getpaseo/protocol/agent-types";
import { RECORD_LIMIT } from "./contracts.js";
import type {
  AgentSummary,
  BindingScope,
  CardAction,
  CardResponse,
  FeishuCard,
  IncomingCardAction,
  IncomingText,
  PendingPermission,
  PermissionAction,
  PersistedState,
  SendOptions,
  SendResult,
  SessionController,
  SessionDeps,
  StatusSnapshot,
  WorkspaceSummary,
  ToastType,
} from "./contracts.js";
import { QUEUE_LIMIT_PER_AGENT, SHELL_JOB_LIMIT } from "./contracts.js";
import type { ActiveTurnBehavior, PendingShellCommand, QueuedMessage, SendBehavior, ShellJob } from "./contracts.js";
import { describeRisk } from "./shell.js";
import { createLiveReplies } from "./live-replies.js";
import { HistoryReadError, readHistory, type HistoryPosition } from "./history.js";
import { toPendingPermission } from "./paseo.js";
import { logError, logInfo } from "./log.js";
import {
  buildActionResponse,
  buildQuestionAnswerResponse,
  buildQuestionDismissResponse,
  buildQuestionSubmitAnswers,
  buildSingleOptionAnswer,
  questionCardMode,
} from "./permissions.js";

// channel 负责外部输入校验；这里负责绑定、去重、转发和卡片动作。
// SWITCHING 只存在于内存；持久化的永远是最后一次成功的 Binding。

let scopeGeneration = 0;

/** 写卡串行链的单次上限：超时后放行下一张卡，不让一次挂起的 API 阻断所有翻页。 */
const CARD_WRITE_TIMEOUT_MS = 10_000;
/** 审批/提问解决后确认未开启 followUpPrompt 再自动出队的等待窗口。 */
const DEFAULT_IDLE_FLUSH_DELAY_MS = 1500;

function short(id: string): string {
  return `…${id.slice(-6)}`;
}

function logErr(scope: string, err: unknown, sensitive: readonly string[] = []): void {
  logError("session.failed", err, { scope }, sensitive);
}

export async function createSession(deps: SessionDeps): Promise<SessionController> {
  const { ownerOpenId, store: storeDep, paseo, feishu, cards } = deps;
  const now = deps.now ?? Date.now;
  const idleFlushDelayMs = deps.idleFlushDelayMs ?? DEFAULT_IDLE_FLUSH_DELAY_MS;

  let state: PersistedState = await storeDep.load();
  let switching = false;
  // 审批/提问在途集合：同一 requestId 的第二次点击（含相反按钮）在首个结果落定前一律拒绝。
  const inFlightPermissions = new Set<string>();
  const observedResolutions = new Map<
    string,
    { resolution?: AgentPermissionResponse; agentTitle: string }
  >();
  // 每个 agent 的出队互斥锁与重试标记：避免并发 flushQueue 重复发送队首。
  const flushingAgents = new Set<string>();
  const flushPendingRecheck = new Set<string>();
  const idleFlushTimers = new Map<string, ReturnType<typeof setTimeout>>();

  function cancelIdleFlush(agentId?: string): void {
    if (agentId !== undefined) {
      const timer = idleFlushTimers.get(agentId);
      if (timer !== undefined) {
        clearTimeout(timer);
        idleFlushTimers.delete(agentId);
      }
      return;
    }
    for (const timer of idleFlushTimers.values()) clearTimeout(timer);
    idleFlushTimers.clear();
  }
  interface OpenRequest {
    requestId: string;
    agentId: string;
    chatId: string;
    generation: number;
    agentTitle: string;
    permission: PendingPermission;
    status: "open" | "in_flight" | "settled" | "expired";
    sendStarted: boolean;
    messageId: string | null;
    deferredFinalCard: FeishuCard | null;
    finalCard: FeishuCard | null;
    tokens: Set<string>;
    rotateChain: Promise<void>;
  }
  type TokenBinding =
    | { kind: "permission_action"; requestId: string; action: PermissionAction }
    | { kind: "question_option"; requestId: string; optionIndex: number }
    | { kind: "question_submit"; requestId: string }
    | { kind: "question_dismiss"; requestId: string };
  const openRequests = new Map<string, OpenRequest>();
  const activeTokens = new Map<string, TokenBinding>();
  const retiredTokens = new Map<string, string>();
  const backfilledRequests = new Set<string>();
  let closed = false;
  let generation = ++scopeGeneration;
  const navigationCards = new Map<string, { generation: number; chatId: string }>();
  let history: { position: HistoryPosition; messageId: string; chatId: string } | null = null;
  let historyChain: Promise<void> = Promise.resolve();
  // 最近一次列出的 workspace：点「展开」时直接从缓存渲染，避免在 3 秒回调里再跑一次 RPC。
  let workspaceCache: WorkspaceSummary[] | null = null;
  let workspaceCacheAt = 0;

  function setWorkspaceCache(next: WorkspaceSummary[]): void {
    workspaceCache = next;
    workspaceCacheAt = now();
  }

  /** 缓存只用于即时展开；超过这个时间就重新拉，避免展示过期分组。 */
  const WORKSPACE_CACHE_MS = 60_000;

  function currentScope(): BindingScope | null {
    const binding = state.binding;
    return !closed && !switching && binding?.agentId
      ? { generation, agentId: binding.agentId, chatId: binding.chatId }
      : null;
  }

  function isCurrentScope(scope: BindingScope): boolean {
    return !closed && !switching && generation === scope.generation && state.binding?.agentId === scope.agentId && state.binding.chatId === scope.chatId;
  }

  const liveReplies = createLiveReplies({
    paseo,
    feishu,
    cards,
    isCurrent: isCurrentScope,
    invalidateHistory: () => { history = null; },
    onTurnStarted: (s) => cancelIdleFlush(s.agentId),
    onSnapshotPendingPermissions: (scope, agentTitle, pendingList) => {
      for (const raw of pendingList) {
        void deliverPermissionRequest(scope, agentTitle, toPendingPermission(scope.agentId, raw), {
          backfill: true,
        }).catch((err: unknown) => logErr("snapshot permission backfill", err));
      }
    },
    now,
  });

  liveReplies.bind(currentScope());

  function rememberNavigation(messageId: string, chatId: string): void {
    navigationCards.set(messageId, { generation, chatId });
    if (navigationCards.size > 32) navigationCards.delete(navigationCards.keys().next().value!);
  }


  // 写盘串行化：所有 save 经同一条 promise 链，避免并发交错。
  let saveChain: Promise<void> = Promise.resolve();
  // close() 等待后台任务；最终关闭期限由宿主负责。
  const pending = new Set<Promise<void>>();
  // 选择、刷新、翻页画的是同一张卡。点击时同步取号，写卡串行，
  // 旧请求的结果回来时号已经变了就丢弃，避免盖住更新的点击。
  let sessionCardEpoch = 0;
  let cardWrite: Promise<void> = Promise.resolve();

  function nextCardEpoch(): number {
    sessionCardEpoch += 1;
    return sessionCardEpoch;
  }

  function paintSessionCard(epoch: number, messageId: string, card: FeishuCard, expectedGeneration: number): Promise<void> {
    // 串行链必须能自愈：一次挂住的写卡不能把之后所有翻页/刷新都排到天荒地老。
    // 同时 RPC 只能在轮到自己时才发：提前调用 write() 会让两次点击并发写同一张卡，
    // epoch 只能拦住还没开始的写入，拦不住已经上路的请求。
    const op = cardWrite.then(() => {
      if (closed || expectedGeneration !== generation || epoch !== sessionCardEpoch) return;
      return Promise.race([
        (async () => {
          await feishu.updateCard(messageId, card);
          if (!closed && expectedGeneration === generation) rememberNavigation(messageId, state.binding!.chatId);
        })(),
        new Promise<void>(resolve => setTimeout(resolve, CARD_WRITE_TIMEOUT_MS)),
      ]);
    });
    cardWrite = op.catch(() => undefined);
    return op;
  }

  function enqueueSave(): Promise<void> {
    const op = saveChain.then(() => storeDep.save(state));
    saveChain = op.catch(() => undefined);
    return op;
  }

  function runBackground(work: Promise<void>, scope: string): void {
    const tracked = work.catch((err: unknown) => {
      logErr(scope, err);
    });
    pending.add(tracked);
    void tracked.finally(() => {
      pending.delete(tracked);
    });
  }

  async function safeSendText(chatId: string, text: string): Promise<void> {
    try {
      await feishu.sendText(chatId, text);
    } catch (err) {
      logErr(`sendText to ${short(chatId)}`, err, [text]);
    }
  }

  function toast(type: ToastType, content: string): CardResponse {
    return { toast: { type, content } };
  }

  // 发出新的选择卡：revision +1，记录新 pickerMessageId。本条触发文本不转发。
  async function sendPicker(chatId: string, page = 0): Promise<void> {
    if (switching) {
      await safeSendText(chatId, "切换中，请稍后选择会话。");
      return;
    }
    const expectedGeneration = generation;
    const cardEpoch = nextCardEpoch();
    const nextRev = (state.binding?.pickerRevision ?? 0) + 1;
    const connected = paseo.isReady();
    let workspaces: WorkspaceSummary[] = [];
    let ok = connected;
    if (connected) {
      try {
        workspaces = await paseo.listWorkspaces();
      } catch (err) {
        logErr("listWorkspaces", err);
        ok = false;
        workspaces = [];
      }
    }
    if (closed || expectedGeneration !== generation || cardEpoch !== sessionCardEpoch) return;
    const currentAgentId = state.binding?.agentId ?? null;
    const card = cards.workspacePicker({ workspaces, page, pickerRevision: nextRev, currentAgentId, connected: ok });
    let messageId: string;
    try {
      messageId = await feishu.sendCard(chatId, card);
    } catch (err) {
      logErr(`sendCard to ${short(chatId)}`, err);
      return;
    }
    if (closed || expectedGeneration !== generation || cardEpoch !== sessionCardEpoch) return;
    rememberNavigation(messageId, chatId);
    state.binding = {
      chatId: state.binding?.chatId ?? chatId,
      openId: ownerOpenId,
      agentId: currentAgentId,
      bindingRevision: state.binding?.bindingRevision ?? 0,
      pickerMessageId: messageId,
      pickerRevision: nextRev,
      pickerWorkspaceId: null,
    };
    setWorkspaceCache(workspaces);
    try {
      await enqueueSave();
    } catch (err) {
      logErr("save picker state", err);
    }
  }

  /**
   * 第二层：展开某个 workspace 下的会话。缓存最近一次列举，
   * 点「展开」时不必再问 daemon（回调只有 3 秒）。
   */
  async function sendSessionPicker(chatId: string, workspaceId: string, messageId: string, rev: number): Promise<void> {
    const workspaces = workspaceCache ?? (paseo.isReady() ? await paseo.listWorkspaces().catch(() => []) : []);
    setWorkspaceCache(workspaces);
    if (closed || rev !== state.binding?.pickerRevision) return;
    const workspace = workspaces.find((w) => w.id === workspaceId);
    if (!workspace) {
      await safeSendText(chatId, "这个 workspace 已不可用，请重新打开选择卡。");
      return;
    }
    // 先画卡再记层级：层级落盘即代表这次绘制已经结束（成功或失败），
    // 否则「刷新留在原层」可能和用户眼前那张卡不一致。
    await paintSessionCard(
      nextCardEpoch(),
      messageId,
      cards.sessionPicker({
        workspace,
        workspaces,
        pickerRevision: rev,
        currentAgentId: state.binding?.agentId ?? null,
        connected: paseo.isReady(),
      }),
      generation,
    );
    if (state.binding && state.binding.pickerMessageId === messageId) {
      state.binding = { ...state.binding, pickerWorkspaceId: workspaceId };
      try {
        await enqueueSave();
      } catch (err) {
        logErr("save picker level", err);
      }
    }
  }

  async function sendNavigationCard(chatId: string, card: FeishuCard, expectedGeneration = generation): Promise<void> {
    if (closed || expectedGeneration !== generation) return;
    const messageId = await feishu.sendCard(chatId, card);
    if (!closed && expectedGeneration === generation) rememberNavigation(messageId, chatId);
  }

  async function sendStatus(chatId: string): Promise<void> {
    const scope = currentScope();
    if (!scope) {
      await safeSendText(chatId, switching ? "切换中，请稍后查询状态。" : "当前未绑定会话，请先选择会话。");
      return;
    }
    if (!paseo.isReady()) {
      await safeSendText(chatId, "Paseo 未连接，无法读取当前会话状态。");
      return;
    }
    try {
      const agent = await paseo.refreshAgent(scope.agentId);
      if (!isCurrentScope(scope)) return;
      if (!agent || agent.archived) {
        await safeSendText(chatId, "当前会话不可用（不存在或已归档），请重新选择会话。");
        return;
      }
      await sendNavigationCard(chatId, cards.current({ agent }), scope.generation);
    } catch (err) {
      logErr("read status", err);
      if (isCurrentScope(scope)) await safeSendText(chatId, "状态读取失败，请稍后重试。");
    }
  }

  function sendHistory(chatId: string, more: boolean, expected?: Extract<CardAction, { action: "history_page" }> & { messageId: string }): Promise<void> {
    const requestedGeneration = generation;
    const work = historyChain.then(async () => {
      if (closed || requestedGeneration !== generation) return;
      const scope = currentScope();
      if (!scope) {
        await safeSendText(chatId, switching ? "切换中，请稍后重新查询历史。" : "当前未绑定会话，请先选择会话。");
        return;
      }
      if (expected && (!history || history.messageId !== expected.messageId || history.chatId !== chatId)) {
        await safeSendText(chatId, "历史卡片已过期，请重新发送 /history。");
        return;
      }
      if (more && !history) {
        await safeSendText(chatId, "尚无历史位置，请先发送 /history。");
        return;
      }
      if (!paseo.isReady()) {
        await safeSendText(chatId, "Paseo 未连接，历史未读取。");
        return;
      }
      try {
        const agent = await paseo.refreshAgent(scope.agentId);
        if (!isCurrentScope(scope)) return;
        if (!agent || agent.archived) {
          await safeSendText(chatId, "当前会话不可用（不存在或已归档），无法读取历史。");
          return;
        }
        const candidate = await readHistory(paseo, scope, more ? history!.position : null, () => isCurrentScope(scope));
        if (!candidate) return;
        const messageId = await feishu.sendCard(chatId, cards.history({
          agent, messages: candidate.messages,
          hasOlder: candidate.position.hasOlder || candidate.position.buffer.length > 0,
        }));
        if (!isCurrentScope(scope)) return;
        if (history) navigationCards.delete(history.messageId);
        history = { position: candidate.position, messageId, chatId };
        rememberNavigation(messageId, chatId);
      } catch (err) {
        if (!isCurrentScope(scope)) return;
        if (err instanceof HistoryReadError && err.invalidCursor) history = null;
        // SDK/network errors may contain transcript text; never log their raw message.
        await safeSendText(chatId, err instanceof HistoryReadError ? err.message : "历史读取或发送失败，位置未推进，请稍后重试。");
      }
    });
    historyChain = work.catch(() => undefined);
    return work;
  }

  /** 结果回传的正文上限。完整日志留在文件里，正文只给结论。 */
  const SHELL_LOG_TAIL = 3000;
  /** 轮询周期。只为了知道「结束了没有」，不需要更密；有任务在跑时才转。 */
  const SHELL_POLL_MS = deps.shellPollMs ?? 2000;
  let shellPoll: NodeJS.Timeout | null = null;
  let shellPolling = false;
  let shellSeq = 0;

  /**
   * 后台任务的默认工作目录：当前绑定会话的 workspace 目录。
   * 拿不到就退回进程目录，而不是猜一个可能不存在的路径。
   */
  async function resolveShellCwd(): Promise<string> {
    const agentId = state.binding?.agentId;
    if (!agentId || !paseo.isReady()) return deps.defaultCwd;
    try {
      const workspaces = await paseo.listWorkspaces();
      setWorkspaceCache(workspaces);
      const holder = workspaces.find((w) => w.agents.some((a) => a.id === agentId));
      return holder?.directory ?? deps.defaultCwd;
    } catch (err) {
      logErr("shell cwd", err);
      return deps.defaultCwd;
    }
  }

  /**
   * 只在有未结束的任务时轮询。命令跑在独立进程里，退出码写在文件里，
   * 所以插件重启后照样能判定结果——这正是「重启 Paseo」这类命令要的。
   */
  function ensureShellPoller(): void {
    if (closed || shellPoll || !state.shellJobs.some((j) => j.endedAt === null)) return;
    shellPoll = setInterval(() => { void pollShellJobs(); }, SHELL_POLL_MS);
    shellPoll.unref();
  }

  function stopShellPoller(): void {
    if (shellPoll) clearInterval(shellPoll);
    shellPoll = null;
  }

  async function pollShellJobs(): Promise<void> {
    if (closed || shellPolling) return;
    shellPolling = true;
    try {
      let changed = false;
      for (const job of [...state.shellJobs]) {
        if (job.endedAt !== null) continue;
        const next = await deps.shell.poll(job).catch((err: unknown) => {
          logErr("shell poll", err);
          return job;
        });
        if (next.endedAt === job.endedAt && next.exitCode === job.exitCode) continue;
        const index = state.shellJobs.findIndex((j) => j.id === job.id);
        if (index < 0) continue;
        state.shellJobs[index] = next;
        changed = true;
        if (next.endedAt !== null) await reportShellJob(next);
      }
      if (changed) await enqueueSave().catch((err) => logErr("save shell jobs", err));
      if (!state.shellJobs.some((j) => j.endedAt === null)) stopShellPoller();
    } finally {
      shellPolling = false;
    }
  }

  /** 结果用卡片：命令、目录、退出码、耗时和输出要一起看才有意义。 */
  async function sendShellResult(job: ShellJob): Promise<void> {
    const output = await deps.shell.readTail(job, SHELL_LOG_TAIL).catch(() => "");
    try {
      await feishu.sendCard(job.chatId, cards.shellResult({ job, output }));
    } catch (err) {
      logErr("shell result card", err);
      // 卡片发不出去也不能让结果消失：退回一条文字，至少把退出码说清楚。
      await safeSendText(job.chatId, `#${job.id} 结果卡片发送失败；退出码 ${job.exitCode ?? "未知"}，日志：${job.logPath}`).catch(() => undefined);
    }
  }

  async function reportShellJob(job: ShellJob): Promise<void> {
    if (job.notified || closed) return;
    job.notified = true;
    await sendShellResult(job);
  }

  async function startShellJob(chatId: string, command: string, cwd: string): Promise<void> {
    const id = `${now().toString(36)}-${++shellSeq}`;
    let job: ShellJob;
    try {
      job = await deps.shell.start({ id, command, cwd, chatId });
    } catch (err) {
      logErr("shell start", err, [command]);
      await safeSendText(chatId, "命令未能启动。");
      return;
    }
    state.shellJobs.push(job);
    if (state.shellJobs.length > SHELL_JOB_LIMIT) {
      // 只丢已经结束的记录。丢掉还在跑的，就等于永远收不到它的结果，
      // 也丢掉了它的 pid，进程从此没人管。
      const over = state.shellJobs.length - SHELL_JOB_LIMIT;
      const doomed = new Set(
        state.shellJobs.filter((j) => j.endedAt !== null).slice(0, over).map((j) => j.id),
      );
      state.shellJobs = state.shellJobs.filter((j) => !doomed.has(j.id));
    }
    try {
      await enqueueSave();
    } catch (err) {
      logErr("save shell job", err);
    }
    logInfo("shell.started", { id, cwd, pid: job.pid });
    await safeSendText(chatId, `已启动 #${job.id}\n${command}\n工作目录：${cwd}\n结束时把结果发到这里；/shell log ${job.id} 看当前输出。`);
    ensureShellPoller();
    // 立刻看一次：大部分命令一秒内就结束了，没必要等一个轮询周期才回结果。
    void pollShellJobs();
  }

  async function handleShellCommand(chatId: string, rest: string): Promise<void> {
    if (rest === "") {
      await listShellJobs(chatId);
      return;
    }
    const [word, ...tail] = rest.split(/\s+/);
    if ((word === "log" || word === "kill") && tail.length === 1) {
      const job = state.shellJobs.find((j) => j.id === tail[0]);
      if (!job) {
        await safeSendText(chatId, `没有 #${tail[0]} 这条记录。发 /shell 看最近的任务。`);
        return;
      }
      if (word === "log") {
        await sendShellResult(job);
        return;
      }
      // 先确认一次死活：pid 可能早就被系统复用，不该对着一个陌生的进程组开枪。
      const settled = await deps.shell.poll(job).catch(() => job);
      const index = state.shellJobs.findIndex((j) => j.id === job.id);
      if (index >= 0) state.shellJobs[index] = settled;
      if (settled.endedAt !== null) {
        await enqueueSave().catch((err) => logErr("save shell kill", err));
        await safeSendText(chatId, `#${job.id} 已经结束了。`);
        return;
      }
      await deps.shell.kill(job).catch((err: unknown) => logErr("shell kill", err));
      await safeSendText(chatId, `已向 #${job.id} 发送终止信号。`);
      void pollShellJobs();
      return;
    }
    const cwd = await resolveShellCwd();
    const risk = describeRisk(rest);
    if (risk) {
      const pending: PendingShellCommand = { id: `${now().toString(36)}-p${++shellSeq}`, command: rest, cwd, chatId, risk, at: now() };
      state.shellPending = pending;
      try {
        await enqueueSave();
      } catch (err) {
        logErr("save shell pending", err);
      }
      try {
        await feishu.sendCard(chatId, cards.shellConfirm({ pending, connected: paseo.isReady() }));
      } catch (err) {
        logErr("shell confirm card", err);
        await safeSendText(chatId, "确认卡发送失败，命令未执行。");
      }
      return;
    }
    await startShellJob(chatId, rest, cwd);
  }

  async function listShellJobs(chatId: string): Promise<void> {
    const recent = state.shellJobs.slice(-5).reverse();
    const usage = "用法：/shell <命令>｜/shell log <id>｜/shell kill <id>";
    if (recent.length === 0) {
      await safeSendText(chatId, `还没有 shell 任务。\n${usage}`);
      return;
    }
    const lines = recent.map((j) => {
      const state = j.endedAt === null ? "运行中" : j.exitCode === null ? "已结束（无退出码）" : `退出码 ${j.exitCode}`;
      return `#${j.id} ${state}｜${j.command.replace(/\s+/g, " ").slice(0, 60)}`;
    });
    await safeSendText(chatId, `最近 ${recent.length} 条：\n${lines.join("\n")}\n\n${usage}`);
  }

  async function handleShellConfirm(evt: IncomingCardAction, id: string, approve: boolean): Promise<CardResponse> {
    const pending = state.shellPending;
    if (!pending || pending.id !== id) return toast("info", "这条确认已失效");
    if (evt.chatId !== pending.chatId) return toast("error", "无操作权限");
    state.shellPending = null;
    try {
      await enqueueSave();
    } catch (err) {
      logErr("save shell pending clear", err);
    }
    if (!approve) {
      await safeSendText(pending.chatId, "已取消，未执行。");
      return toast("success", "已取消");
    }
    runBackground(startShellJob(pending.chatId, pending.command, pending.cwd), "shell_confirm");
    return toast("loading", "正在执行…");
  }

  const BEHAVIOR_LABEL: Record<SendBehavior, string> = {
    queue: "排队（本轮结束后再发）",
    steer: "插入（插进当前轮次继续跑）",
    interrupt: "打断（中断当前轮次再发）",
  };

  /** /behavior 切换忙时处置方式；/queue 查看或清空队列。都是本地命令，不产生 agent turn。 */
  async function handleQueueCommands(
    chatId: string,
    command: "/behavior" | "/queue",
    args: string[],
  ): Promise<void> {
    if (command === "/behavior") {
      if (args.length === 0) {
        const lines = (Object.keys(BEHAVIOR_LABEL) as SendBehavior[])
          .map((k) => `${k === state.sendBehavior ? "**→**" : "　"} \`${k}\` ${BEHAVIOR_LABEL[k]}`)
          .join("\n");
        await safeSendText(chatId, `忙时新消息的处理方式：\n${lines}\n\n用 /behavior queue|steer|interrupt 切换。`);
        return;
      }
      const value = args[0];
      if (value !== "queue" && value !== "steer" && value !== "interrupt") {
        await safeSendText(chatId, "用法：/behavior queue|steer|interrupt");
        return;
      }
      state.sendBehavior = value;
      try {
        await enqueueSave();
      } catch (err) {
        logErr("save send behavior", err);
      }
      await safeSendText(chatId, `已切换为：${BEHAVIOR_LABEL[value]}`);
      return;
    }

    const agentId = state.binding?.agentId;
    if (!agentId) {
      await safeSendText(chatId, "当前未绑定会话，没有队列。");
      return;
    }
    if (args[0] === "clear") {
      const removed = queuedCount(agentId);
      delete state.queue[agentId];
      try {
        await enqueueSave();
      } catch (err) {
        logErr("save queue clear", err);
      }
      await safeSendText(chatId, `已清空 ${removed} 条排队消息。`);
      return;
    }
    if (args.length > 0) {
      await safeSendText(chatId, "用法：/queue 或 /queue clear");
      return;
    }
    const queue = queueFor(agentId);
    if (queue.length === 0) {
      await safeSendText(chatId, `队列为空。当前方式：${BEHAVIOR_LABEL[state.sendBehavior]}`);
      return;
    }
    const lines = queue
      .map((q, i) => `${i + 1}. ${q.text.replace(/\s+/g, " ").slice(0, 80)}`)
      .join("\n");
    await safeSendText(chatId, `排队中 ${queue.length} 条（本轮结束后逐条发送）：\n${lines}\n\n用 /queue clear 清空。`);
  }

  /** 当前绑定对应的队列（按 agentId），没有就是空数组。 */
  function queueFor(agentId: string): QueuedMessage[] {
    return state.queue[agentId] ?? [];
  }

  function queuedCount(agentId: string): number {
    return queueFor(agentId).length;
  }

  async function enqueueMessage(agentId: string, text: string, behavior: ActiveTurnBehavior): Promise<{ ok: true; depth: number } | { ok: false; reason: "full" }> {
    const list = queueFor(agentId);
    if (list.length >= QUEUE_LIMIT_PER_AGENT) return { ok: false, reason: "full" };
    const queue = state.queue[agentId] ?? (state.queue[agentId] = []);
    queue.push({ id: `q-${now()}-${queue.length}`, text, behavior, at: now() });
    try {
      await enqueueSave();
    } catch (err) {
      logErr("save queue", err, [text]);
    }
    return { ok: true, depth: queue.length };
  }

  function isAgentBlockedByPendingRequest(agentId: string): boolean {
    if (hasOpenPendingRequests(agentId)) return true;
    const scope = currentScope();
    return Boolean(scope && scope.agentId === agentId && liveReplies.hasPendingPermissions(scope));
  }

  /**
   * 本轮结束后把队列里的第一条发出去，一次只发一条：
   * 让每条排队的消息都能被单独的轮次承接，也避免一次塞爆 agent。
   * 有待处理审批/提问时绝不出队（Paseo daemon 发普通消息会 clearPendingPermissions）。
   */
  async function flushQueueOnce(agentId: string, options?: { requireIdle?: boolean }): Promise<void> {
    if (closed || !paseo.isReady() || isAgentBlockedByPendingRequest(agentId)) return;
    if (flushingAgents.has(agentId)) {
      flushPendingRecheck.add(agentId);
      return;
    }
    flushingAgents.add(agentId);
    let sent = false;
    try {
      if (closed || !paseo.isReady() || isAgentBlockedByPendingRequest(agentId)) return;
      const scope = currentScope();
      if (options?.requireIdle && (!scope || scope.agentId !== agentId || liveReplies.isTurnActive(scope))) {
        return;
      }
      const queue = state.queue[agentId];
      if (!queue || queue.length === 0) return;
      const next = queue[0]!;
      const sendOpts: SendOptions = {
        abortIfPendingPermissions: true,
        ...(options?.requireIdle ? { requireIdle: true } : {}),
      };
      const result = await paseo.send(agentId, next.text, next.behavior, sendOpts).catch((err: unknown) => {
        logErr("queue flush send", err, [next.text]);
        return { ok: false, reason: "unknown" } as SendResult;
      });
      if (!result.ok) {
        if (result.reason === "pending_permission" || result.reason === "busy") {
          logInfo("session.queue.flush.deferred", { agentId: short(agentId), reason: result.reason });
          return;
        }
        // 发不出去就留在队首，下轮再试；不悄悄丢掉用户的输入。
        logInfo("session.queue.flush.failed", { agentId: short(agentId), reason: result.reason });
        await safeSendText(state.binding?.chatId ?? "", `排队消息发送失败（${result.reason}），仍保留在队列中。`).catch(() => undefined);
        return;
      }
      sent = true;
      const currentQueue = state.queue[agentId];
      if (currentQueue && currentQueue[0]?.id === next.id) {
        currentQueue.shift();
        if (currentQueue.length === 0) delete state.queue[agentId];
        try {
          await enqueueSave();
        } catch (err) {
          logErr("save queue after flush", err);
        }
        logInfo("session.queue.flushed", { agentId: short(agentId), remaining: currentQueue.length });
      }
    } finally {
      flushingAgents.delete(agentId);
      const shouldRecheck = flushPendingRecheck.delete(agentId);
      if (
        shouldRecheck &&
        !sent &&
        !closed &&
        paseo.isReady() &&
        !isAgentBlockedByPendingRequest(agentId) &&
        queuedCount(agentId) > 0
      ) {
        runBackground(flushQueueOnce(agentId), "queue_flush_recheck");
      }
    }
  }

  /** 状态页：只读，不改绑定。daemon + 宿主机 + 会话三层一起看。 */
  async function sendOverview(chatId: string): Promise<void> {
    const expectedGeneration = generation;
    // listAgents 与 readStatus 互相独立，串行只是白白多等一轮。
    let status: StatusSnapshot;
    let agents: AgentSummary[];
    try {
      [status, agents] = await Promise.all([
        paseo.readStatus(),
        paseo.isReady()
          ? paseo.listAgents().catch((err: unknown) => {
              logErr("listAgents", err);
              return [] as AgentSummary[];
            })
          : Promise.resolve([] as AgentSummary[]),
      ]);
    } catch (err) {
      logErr("overview", err);
      await safeSendText(chatId, "状态读取失败，请稍后重试。");
      return;
    }
    if (closed || expectedGeneration !== generation) return;
    await sendNavigationCard(
      chatId,
      cards.overview({
        agents,
        currentAgentId: state.binding?.agentId ?? null,
        boundChatId: state.binding?.chatId ?? null,
        status,
      }),
      expectedGeneration,
    );
  }

  async function navigate(chatId: string, destination: "sessions" | "status" | "overview" | "history" | "help" | "commands"): Promise<void> {
    switch (destination) {
      case "sessions": return sendPicker(chatId);
      case "overview": return sendOverview(chatId);
      case "status": return sendStatus(chatId);
      case "history": return sendHistory(chatId, false);
      case "help":
      case "commands": return sendNavigationCard(chatId, cards.help({ commands: destination === "commands" }));
    }
  }

  /** 内存里的去重表也要封顶：只在落盘时裁剪会让长时间运行越走越慢。 */
  function trimInMemory(): void {
    const deliveries = Object.keys(state.deliveries);
    if (deliveries.length > RECORD_LIMIT) {
      for (const key of deliveries.slice(0, deliveries.length - RECORD_LIMIT)) delete state.deliveries[key];
    }
    const decided = Object.keys(state.decidedPermissions);
    if (decided.length > RECORD_LIMIT) {
      for (const key of decided.slice(0, decided.length - RECORD_LIMIT)) delete state.decidedPermissions[key];
    }
    if (state.notified.length > RECORD_LIMIT) state.notified.splice(0, state.notified.length - RECORD_LIMIT);
  }

  function recordDelivery(
    messageId: string,
    result: SendResult,
  ): "accepted" | Exclude<SendResult, { ok: true }>["reason"] {
    if (result.ok) {
      state.deliveries[messageId] = { state: "accepted", at: now() };
      trimInMemory();
      return "accepted";
    }
    const mapped = result.reason === "not_connected" ? "rejected" : result.reason;
    state.deliveries[messageId] = {
      state: result.reason === "unknown" ? "unknown" : "rejected",
      at: now(),
    };
    trimInMemory();
    return mapped;
  }

  async function handleText(msg: IncomingText): Promise<void> {
    try {
      await routeText(msg);
    } catch (err) {
      // 没有这一层，handler 抛错就等于消息凭空消失：用户看不到任何回应。
      logErr(`handleText ${short(msg.messageId)}`, err, [msg.text]);
      await safeSendText(msg.chatId, "处理这条消息时出错，未发送，请稍后重试。");
    }
  }

  async function routeText(msg: IncomingText): Promise<void> {
    if (closed) {
      logInfo("session.message.ignored", { messageId: msg.messageId, reason: "closed" });
      return;
    }
    // 去重放在入口：未绑定/切换中/命令这些不转发的消息也要记一笔，
    // 否则重投后已绑定，它们会被当成普通提示词转给 Agent（A01/A10）。
    if (state.deliveries[msg.messageId]) {
      logInfo("session.message.ignored", { messageId: msg.messageId, reason: "duplicate", deliveryState: state.deliveries[msg.messageId]?.state });
      return;
    }
    const consume = async (): Promise<void> => {
      state.deliveries[msg.messageId] = { state: "rejected", at: now() };
      try {
        logInfo("session.consume.started", { messageId: msg.messageId });
        await enqueueSave();
        logInfo("session.consume.succeeded", { messageId: msg.messageId });
      } catch (err) {
        logErr("save consumed", err);
      }
    };
    const cmd = msg.text.trim();
    const [first, ...args] = cmd.split(/\s+/);
    if (first === "/help" || first === "/history") {
      logInfo("session.routed", { messageId: msg.messageId, action: first === "/help" ? "help" : "history" });
      await consume();
      if (first === "/help") {
        if (args.length) await safeSendText(msg.chatId, "用法：/help");
        else await navigate(msg.chatId, "help");
      } else if (!args.length || (args.length === 1 && args[0] === "more")) {
        await sendHistory(msg.chatId, args.length === 1);
      } else await safeSendText(msg.chatId, "用法：/history 或 /history more");
      return;
    }
    if (first === "/behavior" || first === "/queue") {
      await consume();
      await handleQueueCommands(msg.chatId, first, args);
      return;
    }
    if (first === "/shell") {
      await consume();
      // 命令原样取用：`/shell` 之后到行尾都是命令，不按空格切词，
      // 否则引号、管道、重定向都会被切碎。
      await handleShellCommand(msg.chatId, cmd.slice(first.length).trim());
      return;
    }
    if (cmd === "/sessions" || cmd === "/status" || cmd === "/overview") {
      const action = cmd === "/sessions" ? "picker" : cmd === "/overview" ? "overview" : "status";
      logInfo("session.routed", { messageId: msg.messageId, action });
      await consume();
      await navigate(msg.chatId, action === "picker" ? "sessions" : action === "overview" ? "overview" : "status");
      return;
    }
    if (switching) {
      logInfo("session.routed", { messageId: msg.messageId, action: "switching" });
      await consume();
      await safeSendText(msg.chatId, "切换中：此消息未发送，请切换后重发。");
      return;
    }
    const agentId = state.binding?.agentId;
    if (!agentId) {
      logInfo("session.routed", { messageId: msg.messageId, action: "picker", reason: "unbound" });
      await consume();
      await sendPicker(msg.chatId);
      return;
    }
    // 同一原子快照的目标：此后不再重新读取绑定。
    const targetScope = currentScope();
    const targetAgentId = agentId;
    logInfo("session.routed", { messageId: msg.messageId, action: "forward", agentId: short(agentId), paseoConnected: paseo.isReady() });
    const targetChatId = msg.chatId;
    const body = msg.text;
    state.deliveries[msg.messageId] = { state: "claimed", at: now() };
    try {
      await enqueueSave();
    } catch (err) {
      logErr("save claim", err);
    }
    if (!paseo.isReady()) {
      state.deliveries[msg.messageId] = { state: "rejected", at: now() };
      try {
        await enqueueSave();
      } catch (err) {
        logErr("save rejected", err);
      }
      await safeSendText(targetChatId, "Paseo 未连接，消息未发送");
      return;
    }
    if (!targetScope || !(await liveReplies.ensureReady(targetScope)) || !isCurrentScope(targetScope)) {
      state.deliveries[msg.messageId] = { state: "rejected", at: now() };
      await enqueueSave().catch((err) => logErr("save observation rejection", err));
      if (targetScope && isCurrentScope(targetScope)) await safeSendText(targetChatId, "动态回复观察尚未就绪，消息未发送，请稍后重试。");
      return;
    }
    // agent 忙的时候，按用户选的行为处理：排队，或带 steer/interrupt 立即发。
    // 待处理审批/提问同样算忙（例如 Codex plan / async question 回合空闲但仍等待确认）。
    const agentBusy =
      liveReplies.isTurnActive(targetScope) ||
      isAgentBlockedByPendingRequest(targetAgentId);
    const behavior = state.sendBehavior;
    // queue 真正发出时用 steer：那时本轮已结束，steer 等于“在当前上下文继续”。
    const steerBehavior: ActiveTurnBehavior = "steer";
    if (behavior === "queue" && agentBusy) {
      const queued = await enqueueMessage(targetAgentId, body, steerBehavior);
      if (!queued.ok) {
        state.deliveries[msg.messageId] = { state: "rejected", at: now() };
        await enqueueSave().catch((err) => logErr("save queue rejection", err));
        await safeSendText(targetChatId, `队列已满（上限 ${QUEUE_LIMIT_PER_AGENT} 条），本条未加入。先发 /queue 查看或清空。`);
        return;
      }
      state.deliveries[msg.messageId] = { state: "accepted", at: now() };
      await enqueueSave().catch((err) => logErr("save queued delivery", err));
      logInfo("session.forward.queued", { messageId: msg.messageId, agentId: short(targetAgentId), depth: queued.depth });
      if (isCurrentScope(targetScope)) {
        await safeSendText(targetChatId, `已排队（第 ${queued.depth} 条），本轮结束后发送。发 /queue 可查看。`);
      }
      return;
    }
    let result: SendResult;
    try {
      // agent 空闲时没有“忙时行为”可言：不传参数，交给 daemon 的默认处置。
      const explicit = agentBusy && behavior !== "queue" ? behavior : undefined;
      result = explicit ? await paseo.send(targetAgentId, body, explicit) : await paseo.send(targetAgentId, body);
    } catch (err) {
      logErr(`send to ${short(targetAgentId)}`, err, [body]);
      result = { ok: false, reason: "unknown" };
    }
    const outcome = recordDelivery(msg.messageId, result);
    logInfo("session.forward.result", { messageId: msg.messageId, agentId: short(targetAgentId), outcome });
    try {
      await enqueueSave();
    } catch (err) {
      logErr("save delivery", err);
    }
    if (!isCurrentScope(targetScope)) return;
    if (outcome === "accepted") {
      await safeSendText(targetChatId, "Paseo 已受理（非任务完成），进展将在回复卡显示。");
    } else if (outcome === "unknown") {
      await safeSendText(targetChatId, "发送结果不确定，请到 Paseo 核对，未自动重发");
    } else if (outcome === "not_found" || outcome === "archived") {
      await safeSendText(targetChatId, "当前会话不可用（不存在或已归档），消息未发送，请重新选择会话。");
    } else if (result.ok === false && result.reason === "not_connected") {
      await safeSendText(targetChatId, "Paseo 未连接，消息未发送");
    } else {
      await safeSendText(targetChatId, "Paseo 拒绝了这条消息，消息未发送。");
    }
  }

  async function handleSelect(evt: IncomingCardAction, agentId: string, rev: number): Promise<CardResponse> {
    const binding = state.binding;
    if (binding && evt.chatId !== binding.chatId) {
      return toast("error", "无操作权限");
    }
    if (!binding || binding.pickerMessageId !== evt.messageId || binding.pickerRevision !== rev) {
      return toast("warning", "卡片已过期，请重新打开");
    }
    // 幂等：重复点击同一 Agent 无任何副作用。
    if (binding.agentId === agentId) {
      return toast("info", "已是当前会话，无需切换");
    }
    if (switching) return toast("loading", "正在切换，请稍候");
    if (!paseo.isReady()) return toast("error", "Paseo 未连接，消息未发送");
    switching = true;
    cancelIdleFlush();
    liveReplies.bind(null);
    generation = ++scopeGeneration;
    history = null;
    const expectedGeneration = generation;
    const cardEpoch = nextCardEpoch();
    const prevChatId = binding.chatId;
    runBackground(
      (async () => {
        let summary: AgentSummary | null;
        try {
          summary = await paseo.refreshAgent(agentId);
        } catch (err) {
          logErr(`refresh ${short(agentId)}`, err);
          if (closed || generation !== expectedGeneration) return;
          switching = false;
          liveReplies.bind(currentScope());
          await safeSendText(prevChatId, "未切换：验证会话时发生错误，保留原绑定。");
          return;
        }
        if (closed || generation !== expectedGeneration) return;
        if (!summary || summary.archived) {
          switching = false;
          liveReplies.bind(currentScope());
          await safeSendText(
            prevChatId,
            `未切换：目标会话${summary ? "已归档" : "不存在"}，保留原绑定。`,
          );
          return;
        }
        const prevAgentId = state.binding?.agentId ?? null;
        const nextRev = (state.binding?.pickerRevision ?? 0) + 1;
        const nextBindingRev = (state.binding?.bindingRevision ?? 0) + 1;
        state.binding = {
          chatId: prevChatId,
          openId: ownerOpenId,
          agentId,
          bindingRevision: nextBindingRev,
          pickerMessageId: evt.messageId,
          pickerRevision: nextRev,
          pickerWorkspaceId: state.binding?.pickerWorkspaceId ?? null,
        };
        // 可观测翻转必须是原子的：绑定与 switching 在同一同步块内一起变，
        // 落盘只影响崩溃恢复，不影响当前内存路由。
        switching = false;
        liveReplies.bind(currentScope());
        if (prevAgentId && prevAgentId !== agentId) {
          expireAgentRequests(prevAgentId, "会话已切换");
        }
        try {
          await enqueueSave();
        } catch (err) {
          logErr("save binding", err);
        }
        if (closed || generation !== expectedGeneration) return;
        rememberNavigation(evt.messageId, prevChatId);
        const card = cards.current({ agent: summary });
        try {
          await paintSessionCard(cardEpoch, evt.messageId, card, expectedGeneration);
        } catch (err) {
          // 已成功保存的绑定不得回滚，只发文字确认。
          logErr(`updateCard ${short(evt.messageId)}`, err);
          await safeSendText(prevChatId, "已切换到新会话，但卡片更新失败，下次打开选择卡即可看到最新状态。");
        }
      })(),
      "select_agent",
    );
    return toast("loading", "正在切换会话…");
  }

  async function handlePickerRefresh(evt: IncomingCardAction, rev: number, page: number): Promise<CardResponse> {
    if (switching) return toast("loading", "正在切换，请稍候");
    const binding = state.binding;
    if (binding && evt.chatId !== binding.chatId) {
      return toast("error", "无操作权限");
    }
    if (!binding || binding.pickerMessageId !== evt.messageId || binding.pickerRevision !== rev) {
      return toast("warning", "卡片已过期，请重新打开");
    }
    // 列表查询和卡片更新都是网络调用。卡片回调必须在 3 秒内返回，
    // 所以这里只做同步校验，耗时工作放后台。
    const chatId = binding.chatId;
    const pickerRevision = binding.pickerRevision;
    const currentAgentId = binding.agentId;
    const expectedGeneration = generation;
    const cardEpoch = nextCardEpoch();
    runBackground(
      (async () => {
        const connected = paseo.isReady();
        let workspaces: WorkspaceSummary[] = [];
        let ok = connected;
        if (connected) {
          try {
            workspaces = await paseo.listWorkspaces();
          } catch (err) {
            logErr("listWorkspaces", err);
            ok = false;
            workspaces = [];
          }
        }
        if (closed || generation !== expectedGeneration) return;
        setWorkspaceCache(workspaces);
        // 刷新留在用户当前那一层：在会话列表里点刷新不该被弹回 workspace 列表。
        const openWorkspaceId = state.binding?.pickerWorkspaceId ?? null;
        const openWorkspace = openWorkspaceId ? workspaces.find((w) => w.id === openWorkspaceId) : undefined;
        try {
          await paintSessionCard(
            cardEpoch,
            evt.messageId,
            openWorkspace
              ? cards.sessionPicker({ workspace: openWorkspace, workspaces, pickerRevision, currentAgentId, connected: ok })
              : cards.workspacePicker({
                  workspaces,
                  page,
                  pickerRevision,
                  currentAgentId,
                  connected: ok,
                }),
            expectedGeneration,
          );
        } catch (err) {
          logErr(`updateCard ${short(evt.messageId)}`, err);
          await safeSendText(chatId, "刷新失败：卡片更新失败");
        }
      })(),
      "refresh_picker",
    );
    return toast("loading", "正在刷新…");
  }

  function mintToken(): string {
    return randomBytes(8).toString("hex");
  }

  function rememberRetiredToken(token: string, reason: string): void {
    retiredTokens.set(token, reason);
    if (retiredTokens.size > RECORD_LIMIT) {
      const oldest = retiredTokens.keys().next();
      if (!oldest.done) retiredTokens.delete(oldest.value);
    }
  }

  function revokeRequestTokens(req: OpenRequest, reason: string): void {
    for (const token of req.tokens) {
      activeTokens.delete(token);
      rememberRetiredToken(token, reason);
    }
    req.tokens.clear();
  }

  function hasOpenPendingRequests(agentId: string): boolean {
    for (const req of openRequests.values()) {
      if (req.agentId === agentId && (req.status === "open" || req.status === "in_flight")) {
        return true;
      }
    }
    return false;
  }

  function finalizeRequestCard(req: OpenRequest, finalCard: FeishuCard): void {
    req.finalCard = finalCard;
    if (req.messageId) {
      const messageId = req.messageId;
      if (openRequests.get(req.requestId) === req) openRequests.delete(req.requestId);
      runBackground(feishu.updateCard(messageId, finalCard), "permission_card_finalize");
    } else if (req.sendStarted) {
      req.deferredFinalCard = finalCard;
    } else {
      if (openRequests.get(req.requestId) === req) openRequests.delete(req.requestId);
    }
  }

  function matchesLocalPermissionResponse(
    local: AgentPermissionResponse,
    actual: AgentPermissionResponse | undefined,
  ): boolean {
    if (!actual) return true;
    if (actual.behavior !== local.behavior) return false;
    if (
      local.selectedActionId !== undefined &&
      actual.selectedActionId !== undefined &&
      actual.selectedActionId !== local.selectedActionId
    ) {
      return false;
    }
    if (
      local.behavior === "allow" &&
      actual.behavior === "allow" &&
      local.updatedInput?.answers !== undefined &&
      actual.updatedInput?.answers !== undefined &&
      JSON.stringify(local.updatedInput.answers) !== JSON.stringify(actual.updatedInput.answers)
    ) {
      return false;
    }
    return true;
  }

  function rotateRequestCard(
    req: OpenRequest,
    cardMessageId: string,
    validationError?: string,
  ): Promise<boolean> {
    const work = req.rotateChain.then(async (): Promise<boolean> => {
      if (closed || req.status !== "open") return false;
      const oldTokens = new Set(req.tokens);
      const refreshed = buildInteractiveCard(req, validationError);
      const newTokens = [...req.tokens].filter((t) => !oldTokens.has(t));
      try {
        await feishu.updateCard(cardMessageId, refreshed);
      } catch (err) {
        // 更新卡片失败时保留仍显示在用户端卡片上的旧 token，只回收未送达的新 token。
        for (const token of newTokens) {
          activeTokens.delete(token);
          req.tokens.delete(token);
        }
        logErr(`updateCard ${short(cardMessageId)}`, err);
        if (req.status === "open" && !closed) {
          await safeSendText(req.chatId, "卡片刷新失败，可尝试点击其他按钮，或回 Paseo 处理。");
        }
        return false;
      }
      if (req.status === "open" || req.status === "in_flight") {
        for (const token of oldTokens) {
          if (activeTokens.delete(token)) {
            rememberRetiredToken(token, "请求已更新，请使用最新卡片重试");
          }
          req.tokens.delete(token);
        }
        return true;
      }
      // 刷新期间请求已落终态：撤回新 token 并恢复终态卡，避免卡片停在可点击样式。
      for (const token of newTokens) {
        activeTokens.delete(token);
        req.tokens.delete(token);
      }
      if (req.finalCard) {
        await feishu
          .updateCard(cardMessageId, req.finalCard)
          .catch((err) => logErr(`restore finalCard ${short(cardMessageId)}`, err));
      }
      return false;
    });
    req.rotateChain = work.then(
      () => undefined,
      () => undefined,
    );
    return work;
  }

  async function settleRequestElsewhere(
    req: OpenRequest,
    agentTitle: string,
    fallbackMsgId?: string,
    notifyText?: string,
  ): Promise<void> {
    const wasExpired = req.status === "expired";
    if (!wasExpired) req.status = "settled";
    revokeRequestTokens(req, wasExpired ? "卡片已过期" : "该请求已处理");
    liveReplies.resolvePendingPermission(req.requestId);
    await markPermissionDecided(req.requestId, "resolved_elsewhere", "local");
    if (!wasExpired) {
      const resolvedCard = cards.permissionResolved({
        agentTitle: agentTitle || req.agentTitle,
        outcome: "resolved_elsewhere",
      });
      const cardId = req.messageId ?? fallbackMsgId;
      if (cardId) {
        req.finalCard = resolvedCard;
        if (openRequests.get(req.requestId) === req) openRequests.delete(req.requestId);
        await feishu
          .updateCard(cardId, resolvedCard)
          .catch((err) => logErr("updateCard resolved_elsewhere", err));
      } else {
        finalizeRequestCard(req, resolvedCard);
      }
    }
    if (notifyText) await safeSendText(req.chatId, notifyText);
    scheduleIdleFlushAfterRequestResolved(req.agentId);
  }

  function expireAgentRequests(agentId: string, reason: string): void {
    for (const req of [...openRequests.values()]) {
      if (req.agentId !== agentId || (req.status !== "open" && req.status !== "in_flight")) continue;
      req.status = "expired";
      revokeRequestTokens(req, "卡片已过期");
      finalizeRequestCard(
        req,
        cards.permissionResolved({ agentTitle: req.agentTitle, outcome: "expired", detail: reason }),
      );
    }
  }

  /**
   * 审批/提问解决后不立即出队：plan 批准或异步提问提交后 Paseo 会随后触发 followUpPrompt 开新轮，
   * 立即发消息会在 turn_started 前抢跑。延迟短暂窗口并在发送前复核空闲，若随后确实开了新轮则取消、
   * 交回该轮结束后的 flushQueue；若确认仍空闲且未再被阻塞，再安全出队。
   */
  function scheduleIdleFlushAfterRequestResolved(agentId: string): void {
    cancelIdleFlush(agentId);
    const scope = currentScope();
    if (
      closed ||
      !paseo.isReady() ||
      !scope ||
      scope.agentId !== agentId ||
      liveReplies.isTurnActive(scope) ||
      isAgentBlockedByPendingRequest(agentId) ||
      queuedCount(agentId) === 0
    ) {
      return;
    }
    const timer = setTimeout(() => {
      idleFlushTimers.delete(agentId);
      const latestScope = currentScope();
      if (
        closed ||
        !paseo.isReady() ||
        !latestScope ||
        latestScope.agentId !== agentId ||
        liveReplies.isTurnActive(latestScope) ||
        isAgentBlockedByPendingRequest(agentId) ||
        queuedCount(agentId) === 0
      ) {
        return;
      }
      runBackground(flushQueueOnce(agentId, { requireIdle: true }), "queue_idle_flush");
    }, idleFlushDelayMs);
    timer.unref();
    idleFlushTimers.set(agentId, timer);
  }

  function buildInteractiveCard(req: OpenRequest, validationError?: string): FeishuCard {
    const { permission, agentTitle } = req;
    if (permission.kind === "question" && permission.questions) {
      const questions = permission.questions;
      const mode = questionCardMode(questions);
      const optionTokens: string[] = [];
      let submitToken: string | undefined;
      if (mode === "buttons" || mode === "buttons_with_other") {
        questions[0]!.options.forEach((_, optionIndex) => {
          const t = mintToken();
          optionTokens.push(t);
          req.tokens.add(t);
          activeTokens.set(t, { kind: "question_option", requestId: req.requestId, optionIndex });
        });
      }
      if (mode === "buttons_with_other" || mode === "form") {
        submitToken = mintToken();
        req.tokens.add(submitToken);
        activeTokens.set(submitToken, { kind: "question_submit", requestId: req.requestId });
      }
      const dismissToken = mintToken();
      req.tokens.add(dismissToken);
      activeTokens.set(dismissToken, { kind: "question_dismiss", requestId: req.requestId });
      return cards.question({
        permission,
        agentTitle,
        ...(optionTokens.length > 0 ? { optionTokens } : {}),
        ...(submitToken ? { submitToken } : {}),
        dismissToken,
        ...(validationError ? { validationError } : {}),
      });
    }

    const actions = permission.actions ?? [];
    const pairs = actions.map((action) => {
      const token = mintToken();
      req.tokens.add(token);
      activeTokens.set(token, { kind: "permission_action", requestId: req.requestId, action });
      return { action, token };
    });
    return cards.permission({ permission, agentTitle, actions: pairs });
  }

  async function deliverPermissionRequest(
    scope: BindingScope,
    agentTitle: string,
    permission: PendingPermission,
    options: { backfill: boolean },
  ): Promise<void> {
    if (closed || !isCurrentScope(scope)) return;
    if (state.decidedPermissions[permission.requestId]) return;
    const existing = openRequests.get(permission.requestId);
    if (
      existing &&
      existing.generation === scope.generation &&
      (existing.status === "open" || existing.status === "in_flight")
    ) {
      return;
    }
    if (
      existing &&
      existing.generation !== scope.generation &&
      (existing.status === "open" || existing.status === "in_flight")
    ) {
      existing.status = "expired";
      revokeRequestTokens(existing, "卡片已过期");
      finalizeRequestCard(
        existing,
        cards.permissionResolved({
          agentTitle: existing.agentTitle,
          outcome: "expired",
          detail: "卡片已过期",
        }),
      );
    }
    const backfillKey = `${scope.generation}:${permission.requestId}`;
    if (options.backfill) {
      if (backfilledRequests.has(backfillKey)) return;
      backfilledRequests.add(backfillKey);
      if (backfilledRequests.size > RECORD_LIMIT) {
        const oldest = backfilledRequests.values().next();
        if (!oldest.done) backfilledRequests.delete(oldest.value);
      }
    }
    cancelIdleFlush(permission.agentId);

    const req: OpenRequest = {
      requestId: permission.requestId,
      agentId: permission.agentId,
      chatId: scope.chatId,
      generation: scope.generation,
      agentTitle,
      permission,
      status: "open",
      sendStarted: false,
      messageId: null,
      deferredFinalCard: null,
      finalCard: null,
      tokens: new Set(),
      rotateChain: Promise.resolve(),
    };
    openRequests.set(permission.requestId, req);

    if (!options.backfill) {
      const notified = await markNotified(`perm:${permission.requestId}`);
      if (
        !notified ||
        closed ||
        !isCurrentScope(scope) ||
        req.status !== "open" ||
        state.decidedPermissions[permission.requestId]
      ) {
        if (openRequests.get(permission.requestId) === req) openRequests.delete(permission.requestId);
        return;
      }
      backfilledRequests.add(backfillKey);
    } else if (!state.notified.some((n) => n.key === `perm:${permission.requestId}`)) {
      state.notified.push({ key: `perm:${permission.requestId}`, at: now() });
      trimInMemory();
      await enqueueSave().catch((err) => logErr("save backfill notified", err));
      if (
        closed ||
        !isCurrentScope(scope) ||
        req.status !== "open" ||
        state.decidedPermissions[permission.requestId]
      ) {
        if (openRequests.get(permission.requestId) === req) openRequests.delete(permission.requestId);
        return;
      }
    }

    const noticeCard = cards.notice({
      title: permission.kind === "question" ? "Paseo · 需要回答" : "Paseo · 需要操作",
      text: `**${agentTitle}**\n\n${permission.summary}\n\n请回 Paseo ${permission.kind === "question" ? "回答" : "处理"}。`,
    });
    const card = permission.mappable ? buildInteractiveCard(req) : noticeCard;

    req.sendStarted = true;
    runBackground(
      (async () => {
        let messageId: string | null = null;
        try {
          messageId = await feishu.sendCard(scope.chatId, card);
        } catch (err) {
          logErr("permission card send", err);
          if (permission.mappable && req.status === "open" && !closed && isCurrentScope(scope)) {
            revokeRequestTokens(req, "卡片已过期");
            try {
              messageId = await feishu.sendCard(scope.chatId, noticeCard);
            } catch (fallbackErr) {
              logErr("permission notice fallback send", fallbackErr);
            }
          }
        }
        if (messageId === null) {
          req.sendStarted = false;
          if (req.status === "open" && !closed && isCurrentScope(scope)) {
            const actionWord = permission.kind === "question" ? "回答" : "处理";
            const kindWord = permission.kind === "question" ? "提问" : "审批/操作";
            await safeSendText(
              scope.chatId,
              `${agentTitle} 有待处理的${kindWord}（${permission.summary}），卡片发送失败，请回 Paseo ${actionWord}。`,
            );
          }
          if (req.status !== "open" && openRequests.get(req.requestId) === req) {
            openRequests.delete(req.requestId);
          }
          return;
        }
        req.messageId = messageId;
        if (req.deferredFinalCard) {
          const finalCard = req.deferredFinalCard;
          req.deferredFinalCard = null;
          if (req.status !== "open" && openRequests.get(req.requestId) === req) {
            openRequests.delete(req.requestId);
          }
          await feishu.updateCard(messageId, finalCard);
          return;
        }
        if (closed || !isCurrentScope(scope)) {
          req.status = "expired";
          revokeRequestTokens(req, "卡片已过期");
          if (openRequests.get(req.requestId) === req) openRequests.delete(req.requestId);
          await feishu.updateCard(
            messageId,
            cards.permissionResolved({ agentTitle, outcome: "expired", detail: "会话已切换" }),
          );
        }
      })(),
      "permission_requested",
    );
  }

  async function onPermissionRequested(
    scope: BindingScope,
    agentTitle: string,
    permission: PendingPermission,
  ): Promise<void> {
    await deliverPermissionRequest(scope, agentTitle, permission, { backfill: false });
  }

  async function onPermissionResolved(
    scope: BindingScope,
    agentTitle: string,
    requestId: string,
    resolution?: AgentPermissionResponse,
  ): Promise<void> {
    if (closed || !isCurrentScope(scope)) return;
    liveReplies.resolvePendingPermission(requestId);
    if (inFlightPermissions.has(requestId)) {
      observedResolutions.set(requestId, { resolution, agentTitle });
      return;
    }
    if (!(await markPermissionDecided(requestId, "resolved_elsewhere", "external"))) return;
    if (closed || !isCurrentScope(scope)) return;
    const req = openRequests.get(requestId);
    if (req) {
      req.status = "settled";
      revokeRequestTokens(req, "该请求已处理");
      finalizeRequestCard(
        req,
        cards.permissionResolved({ agentTitle, outcome: "resolved_elsewhere" }),
      );
    }
    scheduleIdleFlushAfterRequestResolved(scope.agentId);
  }

  async function onAgentArchived(scope: BindingScope, agentTitle: string): Promise<void> {
    if (closed || !isCurrentScope(scope)) return;
    cancelIdleFlush(scope.agentId);
    liveReplies.clearActive(scope);
    expireAgentRequests(scope.agentId, "会话已归档");
    const dropped = [...(state.queue[scope.agentId] ?? [])];
    if (dropped.length > 0) {
      delete state.queue[scope.agentId];
      try {
        await enqueueSave();
      } catch (err) {
        logErr("save queue clear on archive", err);
      }
    }
    runBackground(
      (async () => {
        await safeSendText(scope.chatId, `${agentTitle} 已归档，当前绑定不可用，请重新选择会话。`);
        if (dropped.length > 0) {
          const lines = dropped
            .map((q, i) => `${i + 1}. ${q.text.replace(/\s+/g, " ").slice(0, 200)}`)
            .join("\n");
          await safeSendText(
            scope.chatId,
            `以下 ${dropped.length} 条排队消息因会话归档已清空，未发出：\n${lines}`,
          );
        }
      })(),
      "agent_archived",
    );
  }

  async function handleTokenAction(
    evt: IncomingCardAction,
    action: Extract<
      CardAction,
      { action: "permission_action" | "question_option" | "question_submit" | "question_dismiss" }
    >,
  ): Promise<CardResponse> {
    const binding = state.binding;
    if (!binding) return toast("info", retiredTokens.get(action.t) ?? "卡片已过期");
    if (evt.chatId !== binding.chatId) return toast("error", "无操作权限");

    const entry = activeTokens.get(action.t);
    if (!entry) {
      return toast("info", retiredTokens.get(action.t) ?? "卡片已过期");
    }
    if (entry.kind !== action.action) {
      return toast("error", "请求无效，请使用最新卡片重试");
    }
    const req = openRequests.get(entry.requestId);
    if (
      !req ||
      !binding.agentId ||
      req.generation !== generation ||
      req.agentId !== binding.agentId ||
      req.chatId !== evt.chatId
    ) {
      return toast("info", "卡片已过期");
    }
    if (state.decidedPermissions[req.requestId] || req.status === "settled") {
      return toast("info", "该请求已处理");
    }
    if (req.status === "expired") {
      return toast("info", "卡片已过期");
    }
    if (req.status === "in_flight" || inFlightPermissions.has(req.requestId)) {
      return toast("info", "该请求已处理或正在处理");
    }
    if (!paseo.isReady()) {
      // 被 SDK 12h dedup 记录的这次点击已不可复用，先刷出新 token 再提示未连接。
      runBackground(
        rotateRequestCard(req, req.messageId ?? evt.messageId).then(() => undefined),
        "permission_offline_refresh",
      );
      return toast("error", "Paseo 未连接，消息未发送");
    }

    let response: AgentPermissionResponse;
    let outcome: "allow" | "deny" | "answered";
    let detail: string | undefined;

    if (entry.kind === "permission_action") {
      response = buildActionResponse(entry.action);
      outcome = entry.action.behavior;
      detail = entry.action.label;
    } else if (entry.kind === "question_option") {
      const q0 = req.permission.questions?.[0];
      const built = q0 ? buildSingleOptionAnswer(q0, entry.optionIndex) : null;
      if (!built) return toast("error", "请求无效，请使用最新卡片重试");
      response = buildQuestionAnswerResponse(built.answers, req.permission.rawInput);
      outcome = "answered";
      detail = built.summary;
    } else if (entry.kind === "question_dismiss") {
      const questions = req.permission.questions ?? [];
      response = buildQuestionDismissResponse(questions, req.permission.rawInput);
      outcome = response.behavior === "allow" ? "answered" : "deny";
      detail = response.behavior === "allow" ? "已跳过" : "已取消";
    } else {
      const questions = req.permission.questions ?? [];
      const mode = questionCardMode(questions) === "buttons_with_other" ? "buttons_with_other" : "form";
      const validated = buildQuestionSubmitAnswers(questions, evt.formValue, mode);
      if (!validated.ok) {
        // @larksuite/channel 去重键不含 formValue：需更新卡片并换新 token，且仅在 updateCard 成功后吊销旧 token。
        const cardMessageId = req.messageId ?? evt.messageId;
        runBackground(
          rotateRequestCard(req, cardMessageId, validated.error).then(() => undefined),
          "question_validation_refresh",
        );
        return toast("warning", validated.error);
      }
      response = buildQuestionAnswerResponse(validated.answers, req.permission.rawInput);
      outcome = "answered";
      detail = validated.summary;
    }

    // 同步占位：同一 requestId 的第二次点击（包括相反按钮）在首个结果落定前一律拒绝。
    req.status = "in_flight";
    inFlightPermissions.add(req.requestId);
    observedResolutions.delete(req.requestId);
    const requestId = req.requestId;
    const targetAgent = req.agentId;
    const targetChat = req.chatId;
    const fallbackMsgId = evt.messageId;
    runBackground(
      (async () => {
        try {
          let res: { ok: true } | { ok: false; reason: string };
          try {
            res = await paseo.respondToPermission(targetAgent, requestId, response);
          } catch (err) {
            logErr("respondToPermission", err);
            const observed = observedResolutions.get(requestId);
            if (observed) {
              observedResolutions.delete(requestId);
              inFlightPermissions.delete(requestId);
              await settleRequestElsewhere(req, observed.agentTitle, fallbackMsgId);
              return;
            }
            if (req.status === "in_flight") req.status = "open";
            inFlightPermissions.delete(requestId);
            await rotateRequestCard(req, req.messageId ?? fallbackMsgId);
            await safeSendText(targetChat, "审批提交时发生错误，未重复提交，请到 Paseo 核对。");
            return;
          }
          if (!res.ok) {
            if (res.reason === "not_pending") {
              await settleRequestElsewhere(req, req.agentTitle, fallbackMsgId, "该请求已处理。");
              return;
            }
            const observed = observedResolutions.get(requestId);
            if (observed) {
              observedResolutions.delete(requestId);
              inFlightPermissions.delete(requestId);
              await settleRequestElsewhere(req, observed.agentTitle, fallbackMsgId);
              return;
            }
            if (req.status === "in_flight") req.status = "open";
            inFlightPermissions.delete(requestId);
            await rotateRequestCard(req, req.messageId ?? fallbackMsgId);
            await safeSendText(targetChat, `审批未成功（${res.reason}），未重复提交，请到 Paseo 核对。`);
            return;
          }

          const observed = observedResolutions.get(requestId);
          if (observed && !matchesLocalPermissionResponse(response, observed.resolution)) {
            observedResolutions.delete(requestId);
            inFlightPermissions.delete(requestId);
            await settleRequestElsewhere(req, observed.agentTitle, fallbackMsgId);
            return;
          }

          const wasExpired = req.status === "expired";
          if (!wasExpired) {
            req.status = "settled";
          }
          revokeRequestTokens(req, wasExpired ? "卡片已过期" : "该请求已处理");
          liveReplies.resolvePendingPermission(requestId);
          state.decidedPermissions[requestId] = { decision: outcome, at: now() };
          trimInMemory();
          try {
            await enqueueSave();
          } catch (err) {
            logErr("save permission decision", err);
          }

          if (!wasExpired) {
            const resolvedCard = cards.permissionResolved({ agentTitle: req.agentTitle, outcome, detail });
            req.finalCard = resolvedCard;
            const cardId = req.messageId ?? fallbackMsgId;
            if (req.messageId || !req.sendStarted) {
              if (openRequests.get(requestId) === req) openRequests.delete(requestId);
            }
            try {
              await feishu.updateCard(cardId, resolvedCard);
            } catch (err) {
              logErr(`updateCard ${short(cardId)}`, err);
              await safeSendText(targetChat, `已提交（${detail ?? outcome}），但卡片更新失败。`);
            }
          }
          scheduleIdleFlushAfterRequestResolved(targetAgent);
        } finally {
          inFlightPermissions.delete(requestId);
          observedResolutions.delete(requestId);
        }
      })(),
      "permission_decision",
    );
    return toast("loading", req.permission.kind === "question" ? "正在提交回答…" : "正在处理审批…");
  }

  async function handleCardAction(evt: IncomingCardAction): Promise<CardResponse> {
    if (closed) return toast("error", "服务已关闭");
    const action = evt.action;
    switch (action.action) {
      case "navigate": {
        const card = navigationCards.get(evt.messageId);
        if (!card || card.generation !== generation || card.chatId !== evt.chatId || switching) return toast("warning", "卡片已过期，请重新打开 /help");
        runBackground(navigate(evt.chatId, action.destination), "navigate");
        return toast("loading", "正在打开…");
      }
      case "history_page":
        runBackground(sendHistory(evt.chatId, !action.latest, { ...action, messageId: evt.messageId }), "history_page");
        return toast("loading", "正在读取历史…");
      case "select_workspace": {
        const binding = state.binding;
        if (binding && evt.chatId !== binding.chatId) return toast("error", "无操作权限");
        if (!binding || binding.pickerMessageId !== evt.messageId || binding.pickerRevision !== action.pickerRevision) {
          return toast("warning", "卡片已过期，请重新打开");
        }
        runBackground(sendSessionPicker(evt.chatId, action.workspaceId, evt.messageId, action.pickerRevision), "select_workspace");
        return toast("loading", "正在打开…");
      }
      case "back_workspaces": {
        const binding = state.binding;
        if (binding && evt.chatId !== binding.chatId) return toast("error", "无操作权限");
        if (!binding || binding.pickerMessageId !== evt.messageId || binding.pickerRevision !== action.pickerRevision) {
          return toast("warning", "卡片已过期，请重新打开");
        }
        runBackground(sendPicker(evt.chatId), "back_workspaces");
        return toast("loading", "正在返回…");
      }
      case "select_agent":
        return handleSelect(evt, action.agentId, action.pickerRevision);
      case "shell_confirm":
        return handleShellConfirm(evt, action.id, true);
      case "shell_cancel":
        return handleShellConfirm(evt, action.id, false);
      case "refresh_agents":
        return handlePickerRefresh(evt, action.pickerRevision, 0);
      case "page_agents":
        return handlePickerRefresh(evt, action.pickerRevision, action.page);
      case "permission_action":
      case "question_option":
      case "question_submit":
      case "question_dismiss":
        return handleTokenAction(evt, action);
    }
  }

  async function markNotified(key: string): Promise<boolean> {
    if (closed) return false;
    if (state.notified.some((n) => n.key === key)) return false;
    state.notified.push({ key, at: now() });
    trimInMemory();
    try {
      await enqueueSave();
    } catch (err) {
      logErr("save notified", err);
    }
    return true;
  }

  async function markPermissionDecided(
    requestId: string,
    decision: "allow" | "deny" | "answered" | "resolved_elsewhere",
    origin: "local" | "external" = "external",
  ): Promise<boolean> {
    if (closed) return false;
    if (state.decidedPermissions[requestId]) return false;
    // 外部 resolved 事件到达时，若这次提交正由本地下发，就不是“已在别处处理”。
    // 本地自己的 not_pending 记录要放行，所以由调用方声明来源。
    if (origin === "external" && inFlightPermissions.has(requestId)) return false;
    state.decidedPermissions[requestId] = { decision, at: now() };
    trimInMemory();
    try {
      await enqueueSave();
    } catch (err) {
      logErr("save permission decided", err);
    }
    return true;
  }

  async function close(): Promise<void> {
    closed = true;
    stopShellPoller();
    cancelIdleFlush();
    liveReplies.close();
    generation = ++scopeGeneration;
    history = null;
    navigationCards.clear();
    openRequests.clear();
    activeTokens.clear();
    retiredTokens.clear();
    observedResolutions.clear();
    backfilledRequests.clear();
    await saveChain;
    await Promise.allSettled([...pending]);
    await saveChain;
  }

  const controller: SessionController = {
    liveReplies,
    /** 由 notifications 在轮次结束时调用：把队列里的下一条发出去。 */
    flushQueue(agentId: string) {
      if (!closed && paseo.isReady() && !isAgentBlockedByPendingRequest(agentId)) {
        cancelIdleFlush(agentId);
        runBackground(flushQueueOnce(agentId), "queue_flush");
      }
    },
    onPermissionRequested,
    onPermissionResolved,
    onAgentArchived,
    resumeObservation() {
      const scope = currentScope();
      if (scope && paseo.isReady()) void liveReplies.ensureReady(scope, false);
    },
    handleText,
    handleCardAction,
    currentScope,
    isCurrentScope,
    markNotified,
    markPermissionDecided,
    close,
  };
  // 上次进程留下的任务：可能已经跑完（补发结果），也可能还在跑（继续跟进）。
  ensureShellPoller();
  return controller;
}
