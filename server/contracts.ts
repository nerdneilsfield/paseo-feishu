import type { PaseoAgentTimelineEvent, PaseoAgentTimelineHandle, PaseoAgentTimelineSubscription, PaseoApi } from "@getpaseo/client";
import type { PluginTurnOutcome } from "@getpaseo/plugin/server";
import type { AgentPermissionResponse } from "@getpaseo/protocol/agent-types";

export interface BindingScope {
  readonly generation: number;
  readonly agentId: string;
  readonly chatId: string;
}

export type TimelineReadOptions = NonNullable<Parameters<PaseoAgentTimelineHandle["refetch"]>[0]>;
export type TimelinePage = Awaited<ReturnType<PaseoAgentTimelineHandle["refetch"]>>;

export type TimelineEvent = PaseoAgentTimelineEvent;
export type TimelineSubscription = PaseoAgentTimelineSubscription;
export type TurnEndedOutcome = PluginTurnOutcome;

export interface ReplyView {
  title: string;
  phase: string;
  reason?: string;
  updatedAt: number;
  text: string;
  incomplete: boolean;
}

export interface HistoryMessage {
  role: "user" | "assistant";
  timestamp: string;
  text: string;
}

export interface Binding {
  chatId: string;
  openId: string;
  agentId: string | null;
  /** 每次成功切换 +1，用于并发检查。 */
  bindingRevision: number;
  pickerMessageId: string | null;
  /** 每次发出新的选择卡 +1；旧版本卡片的点击一律拒绝。 */
  pickerRevision: number;
  /** 选择卡当前停在哪一层：null = workspace 列表，否则是展开中的 workspace。刷新时留在原层。 */
  pickerWorkspaceId: string | null;
}

/** claimed: 已占位未发送；accepted: Paseo 已受理；rejected: Paseo 明确拒绝；unknown: 结果不确定，禁止自动重发。 */
export type DeliveryState = "claimed" | "accepted" | "rejected" | "unknown";

export interface NotifiedMarker {
  /** `${agentId}:${turnId}` 或权限请求的去重键。 */
  key: string;
  at: number;
}

/** 去重记录的容量上限；内存与落盘用同一个值，避免只在写文件时裁剪。 */
export const RECORD_LIMIT = 500;

/** 持久化的在途发送记录：queue 含出队与空闲直发（重启放回队首幂等重放）；direct_immediate 为 steer/interrupt 直发（重启丢弃并提示重发）。 */
export type PersistedInFlight = QueuedMessage & {
  clientMessageId?: string;
  origin?: "queue" | "direct_immediate";
};

export type DecidedPermissionState = "allow" | "deny" | "answered" | "resolved_elsewhere" | "unconfirmed";

/** 持久化的全部内容。不得包含 transcript、权限命令全文、密码、App Secret。 */
export interface PersistedState {
  version: 1;
  binding: Binding | null;
  /** messageId → 投递状态；有上限，超出时丢弃最旧的。 */
  deliveries: Record<string, { state: DeliveryState; at: number }>;
  /** 已发送过通知的幂等键；有上限。 */
  notified: NotifiedMarker[];
  /** 已处理过的审批/提问 requestId → 终态；有上限。 */
  decidedPermissions: Record<
    string,
    { decision: DecidedPermissionState; at: number }
  >;
  /**
   * 排队等本轮结束后再发的消息，按 agentId 分组、先进先出。
   * 上游协议没有“队列”这个概念，所以队列由本插件管理并持久化。
   */
  queue: Record<string, QueuedMessage[]>;
  /** 已取队首、正在发送或待派发的在途排队消息，按 agentId 分组。 */
  inFlight: Record<string, PersistedInFlight>;
  /**
   * agent 忙时新消息怎么处理。steer：插入当前轮次；interrupt：打断后发；
   * queue：等本轮结束后再发。持久化，重启后保持用户的选择。
   */
  sendBehavior: SendBehavior;
  /** 后台 shell 任务，最新在后。进程与插件解耦，记录持久化，重启后继续跟进。 */
  shellJobs: ShellJob[];
  /** 等待二次确认的命令；同一时刻最多一条。 */
  shellPending: PendingShellCommand | null;
}

/**
 * 一条后台 shell 任务。命令一旦启动就与插件进程解耦：日志和退出码都写在文件里，
 * 所以插件重启后仍能判定它是死是活、并补发结果。
 */
export interface ShellJob {
  id: string;
  command: string;
  /** 实际工作目录。命令可以自己 cd 到别处。 */
  cwd: string;
  /** 发起它的聊天，结果回到这里。 */
  chatId: string;
  startedAt: number;
  /** null 表示还没结束。 */
  endedAt: number | null;
  /** 退出码；进程被杀或没写出退出码时为 null。 */
  exitCode: number | null;
  /** 进程 pid。detached 启动，用进程组 id 判断存活。 */
  pid: number | null;
  logPath: string;
  /** 结果是否已经推送过，避免重启后重复通知。 */
  notified: boolean;
  /** starting: spawn 前预落盘占位；running: 已进入执行或已发现日志。结束后省略。 */
  status?: "starting" | "running";
}

export type ShellStartingProbe =
  | { kind: "recovered"; job: ShellJob }
  | { kind: "log_only"; job: ShellJob }
  | { kind: "missing"; job: ShellJob };

/** 命中危险模式后暂存，等用户点确认。 */
export interface PendingShellCommand {
  id: string;
  command: string;
  cwd: string;
  chatId: string;
  /** 命中的风险标签，展示在确认卡上。 */
  risk: string;
  at: number;
}

/** 最多保留多少条 shell 任务记录。 */
export const SHELL_JOB_LIMIT = 20;

export type ShellKillResult =
  | { ok: true }
  | { ok: false; reason: "no_pid" | "mismatch" | "unverified" | "not_alive" };

/**
 * 执行宿主机命令的端口。故意不放进 PaseoPort：这条路径与 daemon 无关，
 * 是插件自己开进程，混在一起会让「端口只暴露 Paseo 操作」这条约束失效。
 */
export interface ShellPort {
  /** 根据任务 ID 生成对应的日志文件路径（spawn 前预落盘用）。 */
  logPath(id: string): string;
  /** 启动一条后台命令，立刻返回任务记录。 */
  start(input: { id: string; command: string; cwd: string; chatId: string }): Promise<ShellJob>;
  /** 启动期探测重启前遗留的 starting 记录（按 .exit / .pid / .log 找回或判失联）。 */
  probeStarting(job: ShellJob): Promise<ShellStartingProbe>;
  /** 补全任务的终态：读退出码文件，或判断进程已消失。已结束则原样返回。 */
  poll(job: ShellJob): Promise<ShellJob>;
  /** 日志尾部；超出 maxChars 时从尾部截断并注明。 */
  readTail(job: ShellJob, maxChars: number): Promise<string>;
  /** 校验目标进程身份后结束整个进程组。 */
  kill(job: ShellJob): Promise<ShellKillResult>;
}

/** 命令与宿主机交互的方式：默认继承 daemon 的 shell。 */
export interface ShellConfig {
  /** 用哪个 shell 跑 -c。默认取 daemon 环境里的 $SHELL。 */
  shell: string;
  /** 日志与退出码文件的目录。 */
  jobsDir: string;
  /** 可选覆盖平台（测试用，默认 process.platform）。 */
  platform?: NodeJS.Platform;
  /** 可选覆盖 /proc 目录（测试用，默认 "/proc"）。 */
  procDir?: string;
}

/** 用户可选的消息处置方式。queue 是插件实现的，另外两个对应上游协议。 */
export type SendBehavior = ActiveTurnBehavior | "queue";

/** 一条排队中的消息。behavior 决定它真正发出时怎么插队。 */
export interface QueuedMessage {
  id: string;
  text: string;
  behavior: ActiveTurnBehavior;
  /** 入队时间，用于展示与排序。 */
  at: number;
}

/** 队列长度上限：一个 agent 排太多说明用错了地方，早报错比默默堆积好。 */
export const QUEUE_LIMIT_PER_AGENT = 20;

export function emptyState(): PersistedState {
  return {
    version: 1,
    binding: null,
    deliveries: {},
    notified: [],
    decidedPermissions: {},
    queue: {},
    inFlight: {},
    sendBehavior: "queue",
    shellJobs: [],
    shellPending: null,
  };
}

export interface Store {
  /** 文件不存在 → emptyState()。文件损坏 → 抛 StoreCorruptError，不得静默覆盖。 */
  load(): Promise<PersistedState>;
  /** 临时文件写入 + rename，原子。 */
  save(state: PersistedState): Promise<void>;
}

export class StoreCorruptError extends Error {
  constructor(
    readonly path: string,
    cause?: unknown,
  ) {
    super(`state file is corrupt: ${path}`, { cause });
    this.name = "StoreCorruptError";
  }
}

// ───────── Paseo 端口 ─────────
// 只暴露本项目用到的操作；不暴露整个 PaseoApi，防止绕过 session 层直接动 Agent。
// 严禁在端口里出现 create / archive / detach / stop。

export type AgentStatus = "running" | "idle" | "error" | "closed" | "initializing" | "unknown";

export interface AgentSummary {
  id: string;
  title: string;
  provider: string;
  /** 已缩短的目录显示，不带用户名等敏感前缀。 */
  cwdLabel: string;
  status: AgentStatus;
  archived: boolean;
  /** epoch ms，用于排序。 */
  lastActivityAt: number;
  /** 待你处理的权限/提问数量：总览用它回答“现在需要我什么”。 */
  pendingCount: number;
  /** 所属 workspace；null 表示旧版 daemon 没给或该 agent 不属于任何 workspace。 */
  workspaceId: string | null;
}

/** 一个 workspace（Paseo 的工作区）以及它下面的会话。 */
export interface WorkspaceSummary {
  id: string;
  name: string;
  /** project 名，用来区分同名 workspace。 */
  projectName: string;
  /** 该 workspace 下的非归档会话。 */
  agents: AgentSummary[];
  /** 真实目录，用作 /shell 的默认工作目录。daemon 没给就是 null。 */
  directory: string | null;
}

export interface PermissionAction {
  id: string;
  label: string;
  behavior: "allow" | "deny";
  variant?: "primary" | "secondary" | "danger";
  intent?: "implement" | "implement_resume" | "dismiss";
  /** 无原生 actions（如 Claude/Codex 工具审批）时由插件补全的合成动作。 */
  synthetic?: boolean;
}

export interface QuestionOption {
  label: string;
  description?: string;
  preview?: string;
}

export interface QuestionItem {
  question: string;
  header: string;
  options: QuestionOption[];
  multiSelect: boolean;
  allowOther: boolean;
  allowEmpty: boolean;
  placeholder?: string;
  dismissLabel?: string;
}

export interface PendingPermission {
  requestId: string;
  agentId: string;
  kind: "tool" | "plan" | "question" | "mode" | "other";
  title: string;
  /** 已安全截断的摘要，不含环境变量或完整命令输出。 */
  summary: string;
  /** 仅 kind==="plan" 时安全提取并截断后的计划正文。 */
  planText?: string;
  /** 非 question 请求的可选按钮动作列表。 */
  actions?: PermissionAction[];
  /** kind==="question" 时按白名单解析的标准化问题列表。 */
  questions?: QuestionItem[];
  /** kind==="question" 时回传 updatedInput 所需的原始 input 浅拷贝（绝不展示到卡片或日志）。 */
  rawInput?: Record<string, unknown>;
  mappable: boolean;
}

export type PermissionDecision = "allow" | "deny";

/**
 * 用户对“agent 正在跑时又发来一条消息”的选择。
 * steer：插进当前轮次继续跑；interrupt：打断当前轮次再看新消息。
 * 上游协议只有这两个值；“排队”由本插件在本轮结束后自己发，见 session 的队列。
 */
export type ActiveTurnBehavior = "steer" | "interrupt";

export interface SendOptions {
  /** 队列出队前刷新看到仍有待处理审批/提问时放弃发送，避免服务端 clearPendingPermissions。 */
  abortIfPendingPermissions?: boolean;
  /** 仅当回合确认空闲且无 activeTurn 时才允许发送，避免抢跑 followUpPrompt。 */
  requireIdle?: boolean;
  /** 稳定客户端消息 ID（透传给 Paseo MessageReceipts 幂等去重）。 */
  messageId?: string;
}

export type PrecheckResult =
  | { ok: true }
  | {
      ok: false;
      reason: "not_connected" | "not_found" | "archived" | "pending_permission" | "busy" | "precheck_failed";
    };

export type SendResult =
  | { ok: true }
  | {
      ok: false;
      reason:
        | "not_connected"
        | "not_found"
        | "archived"
        | "rejected"
        | "pending_permission"
        | "busy"
        | "precheck_failed";
    }
  /** 请求已发出但结果不确定（超时/断线）。调用方必须标记 unknown 且不得自动重发。 */
  | { ok: false; reason: "unknown" };

export type RespondPermissionResult =
  | { ok: true }
  | { ok: false; reason: "not_pending" | "not_connected" | "failed" | "unconfirmed" | "unknown" };

/** daemon 自身的运行状态，来自 daemon.get_status。 */
export interface DaemonStatus {
  version: string | null;
  serverId: string;
  pid: number;
  startedAt: string | null;
  listen: string | null;
  relay: { enabled: boolean; endpoint: string } | null;
  providers: Array<{ provider: string; available: boolean; error: string | null }>;
}

/** 宿主机状态：插件与 daemon 同机，直接读本机即可。 */
export interface HostStatus {
  hostname: string;
  platform: string;
  cpuCount: number;
  loadAvg: [number, number, number];
  totalMemBytes: number;
  freeMemBytes: number;
  uptimeSec: number;
}

/** 一屏能回答“paseo 和这台机器现在怎么样”的全部信息。 */
export interface StatusSnapshot {
  daemon: DaemonStatus | null;
  /** daemon 状态读取失败的原因；null 表示读到了。 */
  daemonError: string | null;
  host: HostStatus;
  /** 插件进程自己持有的 Paseo 连接状态，未必等于 daemon 是否活着。 */
  paseoConnected: boolean;
  /** 插件进程的内存占用：判断插件是否在膨胀。 */
  pluginRssBytes: number;
}

export interface PaseoPort {
  /** client 当前是否已连通。未连通时所有操作应被调用方拒绝，而不是排队。 */
  isReady(): boolean;
  /** 订阅 Paseo 连接通断变化；注册时同步或立即通知当前连接状态。 */
  onConnectionState(listener: (connected: boolean) => void): () => void;
  /** daemon 与宿主机状态。daemon 读不到时返回 daemonError，不抛。 */
  readStatus(): Promise<StatusSnapshot>;
  listAgents(): Promise<AgentSummary[]>;
  /** 按 project/workspace 分组列出会话。排序与分组由实现决定，渲染层不再重排。 */
  listWorkspaces(): Promise<WorkspaceSummary[]>;
  subscribeTimeline(agentId: string, handler: (event: TimelineEvent) => void): TimelineSubscription;
  readTimeline(agentId: string, options: TimelineReadOptions): Promise<TimelinePage>;
  /** 返回 null 表示不存在。内部必须先 refresh()。 */
  refreshAgent(agentId: string): Promise<AgentSummary | null>;
  /** 只读发送前预检：核对未归档、无待处理权限、空闲，绝不调用 handle.send()。 */
  precheckAgent(agentId: string, options?: SendOptions): Promise<PrecheckResult>;
  /** 直接发送（已预检且写入 inFlight 后使用）：只调用一次 handle.send()，透传稳定 messageId 供 Paseo 幂等去重。 */
  dispatchSend(
    agentId: string,
    text: string,
    behavior?: ActiveTurnBehavior,
    messageId?: string,
  ): Promise<SendResult>;
  /** 预检并发送（直发与兼容调用）。 */
  send(
    agentId: string,
    text: string,
    behavior?: ActiveTurnBehavior,
    options?: SendOptions,
  ): Promise<SendResult>;
  respondToPermission(
    agentId: string,
    requestId: string,
    response: AgentPermissionResponse,
  ): Promise<RespondPermissionResult>;
  close(): Promise<void>;
}

// ───────── 飞书端口 ─────────
// 只表达本项目需要的发送与更新，不做通用 Channel Adapter。

export type FeishuCard = Record<string, unknown>;

export interface FeishuPort {
  sendText(chatId: string, text: string): Promise<void>;
  /** 返回新卡片的 messageId，供 pickerMessageId 使用。 */
  sendCard(chatId: string, card: FeishuCard): Promise<string>;
  updateCard(messageId: string, card: FeishuCard): Promise<void>;
}

// ───────── 卡片构造器（cards.ts 实现；session.ts / notifications.ts 注入使用，测试用 fake）─────────
// 所有按钮 value 只带指示性字段（action / agentId / requestId / revision），服务端必须重新校验。

export interface CardBuilders {
  reply(input: ReplyView): FeishuCard;
  help(input: { commands: boolean }): FeishuCard;
  history(input: { agent: AgentSummary; messages: HistoryMessage[]; hasOlder: boolean }): FeishuCard;
  /** 一屏状态：daemon、宿主机、所有会话。不改变绑定。 */
  overview(input: {
    agents: AgentSummary[];
    currentAgentId: string | null;
    boundChatId: string | null;
    status: StatusSnapshot;
  }): FeishuCard;
  /** shell 任务的输出。结果本身是卡片，不是一段裸文本。 */
  shellResult(input: { job: ShellJob; output: string }): FeishuCard;
  /** 危险命令的二次确认：把完整命令和风险一起摆出来。 */
  shellConfirm(input: { pending: PendingShellCommand; connected: boolean }): FeishuCard;
  /** 第一层：选 workspace。 */
  workspacePicker(input: {
    workspaces: WorkspaceSummary[];
    page: number;
    pickerRevision: number;
    currentAgentId: string | null;
    connected: boolean;
  }): FeishuCard;
  /** 第二层：某个 workspace 下的会话。 */
  sessionPicker(input: {
    workspace: WorkspaceSummary;
    workspaces: WorkspaceSummary[];
    pickerRevision: number;
    currentAgentId: string | null;
    connected: boolean;
  }): FeishuCard;
  current(input: { agent: AgentSummary }): FeishuCard;
  /** 仅当 permission.mappable 为 true 时调用；否则调用 notice。 */
  permission(input: {
    permission: PendingPermission;
    agentTitle: string;
    actions: Array<{ action: PermissionAction; token: string }>;
  }): FeishuCard;
  question(input: {
    permission: PendingPermission;
    agentTitle: string;
    optionTokens?: string[];
    submitToken?: string;
    dismissToken: string;
    validationError?: string;
  }): FeishuCard;
  permissionResolved(input: {
    agentTitle: string;
    outcome: "allow" | "deny" | "answered" | "resolved_elsewhere" | "unconfirmed" | "expired";
    detail?: string;
  }): FeishuCard;
  notice(input: { title: string; text: string }): FeishuCard;
}

// ───────── 卡片动作（channel.ts 解析后交给 session.ts）─────────

export type CardAction =
  | { action: "navigate"; destination: "sessions" | "status" | "overview" | "history" | "help" | "commands" }
  | { action: "history_page"; latest: boolean }
  | { action: "select_workspace"; workspaceId: string; pickerRevision: number }
  | { action: "back_workspaces"; pickerRevision: number }
  | { action: "shell_confirm"; id: string }
  | { action: "shell_cancel"; id: string }
  | { action: "select_agent"; agentId: string; pickerRevision: number }
  | { action: "refresh_agents"; pickerRevision: number }
  | { action: "page_agents"; page: number; pickerRevision: number }
  | { action: "permission_action"; t: string }
  | { action: "question_option"; t: string }
  | { action: "question_submit"; t: string }
  | { action: "question_dismiss"; t: string };

/** channel 已完成鉴权、私聊及消息类型校验。 */
export interface IncomingText {
  messageId: string;
  chatId: string;
  text: string;
}

export interface IncomingCardAction {
  messageId: string;
  chatId: string;
  action: CardAction;
  formValue?: Record<string, unknown>;
}

/** 卡片点击的同步响应：必须在 3 秒内由 channel.ts 返回，耗时工作放后台。 */
export type ToastType = "success" | "info" | "error" | "warning" | "loading";
// type 而非 interface：SDK 的 CardActionResponse 是 Record<string, unknown>，interface 没有索引签名，赋不过去。
export type CardResponse = { toast: { type: ToastType; content: string } };

// ───────── session 层对外接口（channel.ts / notifications.ts / index.server.ts 调用）─────────

export interface SessionController {
  /** 必须快速返回，不得等待 Agent turn。回复通过 FeishuPort 发出。 */
  handleText(msg: IncomingText): Promise<void>;
  /** 同步给出即时 toast；耗时处理自行放后台，完成后用 FeishuPort.updateCard 写回。 */
  handleCardAction(evt: IncomingCardAction): Promise<CardResponse>;
  /** daemon hook：回合开始（允许 turnId=null）。由执行器按 isTrackedAgent 过滤并入步。 */
  onTurnStarted(agentId: string, agentTitle: string, turnId: string | null): void;
  /** daemon hook：回合结束（允许 turnId=null），携带 hookPaseo 回读最终答复。 */
  onTurnEnded(
    agentId: string,
    agentTitle: string,
    turnId: string | null,
    outcome: TurnEndedOutcome,
    hookPaseo?: PaseoApi,
  ): void;
  /** daemon hook：请求权限或提问（无条件投递给执行器，按当前绑定与切换逻辑处置）。 */
  onPermissionRequested(agentId: string, agentTitle: string, permission: PendingPermission): void;
  /** daemon hook：外部已处理权限/提问（不过滤 currentScope，按 isTrackedAgent 接纳）。 */
  onPermissionResolved(
    agentId: string,
    agentTitle: string,
    requestId: string,
    resolution?: AgentPermissionResponse,
  ): void;
  /** daemon hook：会话被归档。 */
  onAgentArchived(agentId: string, agentTitle: string): void;
  currentScope(): BindingScope | null;
  /** 等待执行器排空（队列空、无步骤运行且无在途效果），供测试与有序检查使用。 */
  idle(): Promise<void>;
  /** 停止接收新事务、清理定时器并等待当前执行器步骤及在途写盘完成。 */
  close(): Promise<void>;
}

export interface FeishuChannel {
  port: FeishuPort;
  /** 注册 message / cardAction 监听并 connect()。session 就绪后才会被调用。 */
  start(session: SessionController): Promise<void>;
  /** 注销监听并 disconnect()。必须幂等，重复调用不报错。 */
  stop(): Promise<void>;
}

export interface ConnectablePaseoPort extends PaseoPort {
  /** 发起连接。由 index.server.ts 以 void 调用，失败需内部记录且 isReady() 保持 false，不得抛出未处理的 rejection。 */
  connect(): Promise<void>;
}

export interface SessionDeps {
  ownerOpenId: string;
  store: Store;
  paseo: PaseoPort;
  feishu: FeishuPort;
  cards: CardBuilders;
  /** 执行宿主机命令。与 Paseo 无关，所以单独注入。 */
  shell: ShellPort;
  /** 未绑定会话或拿不到目录时的默认工作目录。 */
  defaultCwd: string;
  /** 后台任务的结果轮询周期，默认 2 秒。测试用它把等待压到毫秒级。 */
  shellPollMs?: number;
  /** 权限/提问解决后确认未开启 followUpPrompt 再尝试出队的等待窗口，默认 1500ms。 */
  idleFlushDelayMs?: number;
  /** 单次快照读取超时，默认 20 秒。 */
  readTimelineTimeoutMs?: number;
  /** 最终正文回读超时，默认 15 秒。 */
  readFinalTextTimeoutMs?: number;
  /** 回复卡写/更新超时，默认 15 秒。 */
  cardWriteTimeoutMs?: number;
  /** 选择卡写入超时，默认 10 秒。 */
  pickerWriteTimeoutMs?: number;
  /** 订阅握手就绪超时，默认 10 秒。 */
  observationReadyTimeoutMs?: number;
  /** 历史单页读取超时，默认 10 秒。 */
  historyPageTimeoutMs?: number;
  /** 出队遇忙/待审批退避，默认 500ms。 */
  advanceBusyBackoffMs?: number;
  /** 出队预检异常退避，默认 1500ms。 */
  advancePrecheckBackoffMs?: number;
  /** 出队关键写盘失败退避，默认 2000ms。 */
  advanceSaveBackoffMs?: number;
  /** 回复卡最小写卡间隔，默认 1000ms。 */
  cardWriteIntervalMs?: number;
  /** 快照读取最小间隔，默认 1000ms。 */
  timelineReadIntervalMs?: number;
  /** 测试注入时钟。 */
  now?: () => number;
}

export interface NotificationDeps {
  /** session 尚未就绪时返回 null，此时 hook 直接忽略事件。 */
  session: () => SessionController | null;
}

// ───────── 配置（index.server.ts 读取并注入）─────────

export interface PluginConfig {
  feishuAppId: string;
  feishuAppSecret: string;
  /** 省略时为国内 Feishu；"lark" 为国际版；其余按完整 URL 处理。 */
  feishuDomain?: string;
  ownerOpenId: string;
  paseoUrl: string;
  paseoPassword?: string;
  stateFile: string;
}
