# `paseo-feishu` 串行执行器重构设计

Plan status: implemented-v4（第四版·实施版，2026-11-26；已完整吸收第四轮复审 A1–A8 与 B1–B3，见第 12 节）。

---

## 1. 背景、目标与范围

### 1.1 背景与根因
第一期提交（`4237cc0..82bf217`）完成 5 类审批/提问/选项交互与环境变量收口后，两轮审阅暴露出 8 类并发缺陷：出队重查错发与吞事件、归档将发送在途误报未发出、权限应答仅靠 `refresh()` 错猜终态与重试 `finally` 互抹、1500ms `followUpPrompt` 等待被绕过/断线丢/窗口内插队、在途补发覆盖 `openRequests` 死锁、归档后迟到 `turn_started` 重新判忙、切换失败期间 `permission_resolved` 被 `currentScope()` 丢弃并跨代次死锁、以及重查旁路丢失 `requireIdle`。根因统一在于多个异步入口与定时器在 `await` 之间交错读写同一份状态。

### 1.2 目标与非目标
- **目标**：引入单线程 FIFO **串行执行器**（参考 `orca-feishu` `server/executor.ts`、`server/state.ts`、`server/session.ts`），基于 Paseo 实际事件推送与定向回执协议建模，从结构上收口全部状态转移；建立启动闸门、出队预核对+在途持久化，写盘失败不谎报，保留全部现有命令与交互卡片能力。
- **非目标**：不修改 Paseo daemon 协议（不增加 `unarchive: false` 或服务端原子抢占拒绝）；不改环境变量或飞书卡片契约；不引入 Orca 的 2 秒轮询差分、终端 PTY、`/close`、`/new` 或按键 FIFO。

---

## 2. Paseo 协议与运行模型事实（与 Orca 的差异）

以下事实全部核实自本地 Paseo 源码（`e03fe0d`）与 `@larksuite/channel` `0.7.1`：

| 维度 | Paseo 源码事实与引用 | 对本设计的要求 |
| --- | --- | --- |
| **事件推送与订阅** | 1. 插件 hook（`lifecycle/index.ts:193-227`、`lifecycle.ts:109-120`、`agent-manager.ts:2370-2373,2471,6282`）推送 `agent.turn_started`/`agent.turn_ended`（注意 `turnId` 类型为 **`string \| null`**）、`agent.permission_requested`/`agent.permission_resolved`、`agent.archived`（在 `closeAgentRuntime` 前发出，归档后确有迟到流事件）。<br>2. 客户端 `DaemonClient` + `createPaseoApi(daemonClient)`（`index.d.ts:514`、`daemon-client.ts:2024-2026`、`index.ts:619-625`）：`subscribeConnectionStatus` 注册时**同步**回调初值；`close()` 先 `api.dispose()` 再 `daemonClient.close()`；`timeline.subscribe` 推实时流，`timeline.refetch(tail, 50)` 按需读快照。 | 不设 2 秒周期轮询；连接态、5 类 hook（含 `turnId: null`）、timeline 流、受读槽保护的按需快照共同驱动状态机；`notifications.ts` 不过滤 `currentScope()`，由执行器按 `isTrackedAgent` 接纳。 |
| **归档与发送窗口** | `agent-prompt.ts:413-438`、`messages.ts:1529-1544`：`unarchive` 默认 `true` 且外部发送不暴露 `unarchive: false`。 | 已知已归档由插件前置拦截；支持重选已归档的当前会话核实恢复；在途期间收到 `hookArchived` 不动 `inFlight`，由 `doneSend` 按回执诚实报告。 |
| **权限应答定向回执** | `DaemonClient.respondToPermissionAndWait`（`daemon-client.ts:6901-6931`、`daemon-client.d.ts:1528`）在 `ownedSubscriptions`（v0.8.0+）连接上仅于 `respondToAgentPermission` 成功（含 `followUpPrompt` 启动调用后）收到 `session.ts:5722-5742` `delivery.reply` 定向回发的 `agent_permission_resolved`；失败或竞争落败时不回发并超时。<br>`paseo.ts` **严禁**在同一 `DaemonClient` 上调 `observeEvents(["agent_permission_resolved"])`，防止他端广播污染定向回执（`session.ts:2301,9437,9496`）。<br>另：OpenCode 权限/表单事件仅携带 `behavior: "allow" \| "deny"`（`opencode/v2/permissions.ts:22-30`），无答案内容。 | **不用 `confirming` 猜测窗口**。以定向回执判本地胜出；超时且刷新已消失（含 OpenCode 仅携带 `behavior` 的模糊领域事件）时统一写中性 **`unconfirmed`（“请求已处理，结果待核对”）**，绝不猜写具体答案。 |
| **`followUpPrompt` 与权限清理** | 仅 Codex `plan` `allow` 与空闲态异步 `question` `allow` 返回 `followUpPrompt`（`codex-app-server-agent.ts:5336-5375`）；活跃回合内提问走 `steerActiveTurn`。`permission-response.ts:36` 不等 `promptStart.started`，`agent-manager.ts:4058` 先发 `permission_resolved` 且桌面端应答无发往插件的定向回执。<br>另：`session.ts:9202-9214` 对人类消息设 `activeTurnBehavior: "interrupt"` 与 `clearPendingPermissions: true`；`turn_started` 回执前等待 `waitForAgentRunStartWithTimeout`（`agent-prompt.ts:317`）；存在不发 `turn_started` 的 `out_of_band` 命令（`agent-prompt.ts:135-147`）。 | 删除 `pendingFollowUp`；收窄 `followUpWait` 为“无活跃回合 + `plan`/`question` + 非 `deny`”并移至 **`TargetOps`**；发送路径均经 `refresh()` 检查 `abortIfPendingPermissions`（跨进程竞态窗口列为已知限制）。 |
| **SDK 去重与回调限时** | `@larksuite/channel 0.7.1`（`dist/index.mjs:5207-5229,6356-6360`）：`cardActionId` 为 `${tag}\|${name}\|${option}\|${valuePart}`（**不含 `formValue`**），`guardAction` 在 `finally` 恒入 12h `seenCache`；飞书回调 3 秒上限（`channel.ts` `CARD_ACTION_TIMEOUT_MS = 2500`）。 | 被点过的按钮 token 当步退休；PATCH 明确拒收保其余未点按钮、超时保新旧未点按钮；写卡中再次换卡靠 `pendingRotate` 串行。 |

---

## 3. 核心规则（执行器硬不变量）

1. **状态只在执行器步骤内读写**：`server/executor.ts` 维护单一 FIFO 队列与串行 `loop`，除 `createSession` 构造加载外，所有入口仅调用 `executor.post(event)`。每个步骤开头固定执行 `state.eventSeq += 1`（全系统唯一严格递增序号）。单个步骤抛错时捕获记日志、照常派发已登记效果并继续循环。
2. **步骤内只允许 `await ctx.save()`，且必须使用 `boolean` 返回值（绝不 `void ctx.save()` 或伪造 `true`）**：
   - **事前关键确认写盘（返回 `false` 立即回滚内存并明确报错，绝不谎报成功）**：队列入队（含忙退回队首）、出队转 `inFlight`（不派发发送并退避）、`/queue clear`、`/behavior <val>`、`select_agent` 切换、`shellPending` 创建/确认/取消。
   - **事后不可撤回结清写盘（外部结果已发生，内存保持准确，仅置 `state.saveRetryPending = true`）**：`doneSend` 删 `inFlight`、`deliveries` 终态、`notified`、`decidedPermissions`、`hookArchived` 清队列、`shellJobs` 状态/已通知。由后续常规写盘或重连顺带全量覆盖补写（**不使用 `saveRetryDue` 指数定时器**；仅在 `doneSend(ok)` 删 `inFlight` 写盘失败时额外发文本提示用户“状态写盘失败，请检查磁盘”）。`hookArchived` 清队列写盘失败时附注“重启后已清空队列可能恢复”。
3. **所有外部 I/O 均为带 `opId` 与 `label` 的效果**：在步骤结束后由执行器包 `try / catch` 派发并配备超时兜底（`readTimeline` 20s、`readFinalText` 15s、写卡 15s、`respondToPermissionAndWait` 5s），同步抛错、拒绝与超时必回投为 `effectDone`。
4. **`effectDone` 拆成两段处理**：
   - **第一段（结清本操作，无条件执行）**：按 `opId` 释放 `writeSlot`/`readSlot`（释 `readSlot` 后若当前绑定同 `agentId` 需读取则立刻唤醒）、清理 `ops.inFlightSend`、结清 `inFlight`/`deliveries`/`RequestRecord`/`shellJobs`、更新已发出却过期的卡片（包含覆盖迟到换卡 PATCH）、消费 `opRecords.get(opId)` 的 `respond` 回调。
   - **第二段（更新当前视图，仅匹配 `state.bound` 的 `agentId` 与 `generation` 时执行）**：同步 `bound.turn`/`bound.sent`/`bound.view`/`bound.snapshotPendingIds`/`bound.history`，最后调 `stepTail(ctx)`。
5. **每 `agentId` 独立的 `writeSlot` 与 `readSlot`**：每次 `claimSlot(state, agentId, kind, opId)` 必须检验返回 `boolean`；每次释放必须校验 `ops[slot] === opId`。权限应答按单个 `RequestRecord.activeOpId` 互斥，不占 `writeSlot`。

---

## 4. 两层状态模型

### 4.1 持久化状态 `PersistedState`（`contracts.ts` / `store.ts`）
在现有 `version: 1` 格式上向后兼容地新增与扩展：
- `inFlight: Record<string, PersistedInFlight>`（`QueuedMessage & { clientMessageId?: string }`，`.optional()`，加载旧文件补 `{}`，不改 `version`；覆盖队列出队与直发两条路径，写入带稳定 `clientMessageId` 与归一化 `behavior` 供 Paseo `MessageReceipts` 幂等重放）；
- `shellJobs[].status?: "starting" | "running"`（spawn 前预落盘 `starting`，spawn 后补写 `pid` 与 `running`，结束后省略）；
- `decidedPermissions[reqId].decision` 新增 `"unconfirmed"` 枚举值。

### 4.2 第一层状态：`TargetOps`（按 `agentId`）与唯一 `RequestRecord`（按 `requestId`）

```ts
export interface InFlightSendMeta {
  opId: OpId;
  source: "direct" | "queue";
  chatId: string;
  text: string;
  messageId?: string;
  queuedItem?: QueuedMessage;
  fromQueueModeDirect?: boolean;
}

export interface TargetOps {
  agentId: string;
  writeSlot: OpId | null;
  readSlot: OpId | null;
  inFlightSend: InFlightSendMeta | null;
  followUpWait: { requestId: string; opId: OpId; armedAtSeq: number; until: number } | null;
  archived: boolean;
  archivedAtSeq: number;
  /** 仅通过 scheduleAdvanceBackoff 设置并同步挂 advanceRetryDue。 */
  advanceAfter: number;
  backoffNotified: boolean;
}

export type RequestLifecycle = "open" | "in_flight" | "settled" | "archived";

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
  finalCard: FeishuCard | null; // 终态、归档或切换过期时均写入最终卡面，供防覆盖补写
}

export interface RetiredRequestCard {
  messageId: string | null;
  sendOpId: OpId | null;
  rotateOpId: OpId | null;
  finalCard: FeishuCard;
}

export interface RequestRecord {
  readonly requestId: string;   // state.requests 以 requestId 为唯一主键
  readonly agentId: string;
  agentTitle: string;
  permission: PendingPermission;
  createdSeq: number;
  lifecycle: RequestLifecycle;
  activeOpId: OpId | null;
  submitted: { response: AgentPermissionResponse; outcome: "allow" | "deny" | "answered"; detail?: string } | null;
  observedResolution: { kind: "match" | "mismatch" | "ambiguous"; resolution?: AgentPermissionResponse; agentTitle: string } | null;
  card: RequestCardView;
  retiredCards: RetiredRequestCard[];
}
```
> 当 `RequestRecord` 落入 `"settled"`/`"archived"` 且 `card.sendOpId === null && card.rotateOpId === null && retiredCards.length === 0` 时从 `state.requests` 移除（若仍有在途发卡/换卡或已退位旧卡未结清，则待其覆盖终态后再删）。

### 4.3 第二层状态：`BoundView` 与顶层状态

```ts
export interface TurnCard {
  id: string | null;
  sealed: boolean;
  messageId: string | null;
  creationFailed: boolean;
  startedSeq: number;
  view: ReplyView;
}

export interface SentTracker {
  opId: OpId;
  armedAtSeq: number;
  /** doneSend(ok) 返回时的 eventSeq；此后开启的 IDLE 快照可视为 out_of_band/已结束。 */
  sendSettledSeq: number | null;
}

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
  sent: SentTracker | null;
  snapshotPendingIds: Set<string>;
  history: { position: HistoryPosition; messageId: string; chatId: string } | null;
}
```

- **顶层状态 `SessionState`**：包含 `persisted`、`ops`、`requests`、`bound`、`switching`、`startupDone`、`startupLeftovers`、`connected`、`closed`、`eventSeq`、`saveRetryPending`、`shellSeq`、`shellPolling`、`sessionCardEpoch`、`workspaceCache`、`navigationCards`、`activeTokens`、`retiredTokens`。
- **关键事件**：`startup`、`text`、`cardAction`、`paseoConnection`、`hookTurnStarted`、`hookTurnEnded(turnId: string | null)`、`hookPermissionRequested`、`hookPermissionResolved`、`hookArchived`、`observationReady`、`observationFailed`、`observationTimeout`、`timelineEvent`、`readDue`、`cardDue`、`shellPollDue`、`followUpWaitDue({ agentId, opId })`、`advanceRetryDue({ agentId })`。
- **关键效果**：`precheckSend`、`dispatchSend`、`directSend`、`readTimeline(startedSeq)`、`readFinalText`、`respondPermission`、`requestCardSend`、`requestCardRotate`、`replyCardWrite`、`verifySwitch(startedSeq)`、`readStatusSnapshot`、`readHistory`、`shellStart`/`shellPoll`/`shellKill`/`shellReadTail`、`sendText`/`cardSend`/`cardUpdate`。

---

## 5. 忙闲判定与发送路由

### 5.1 纯忙闲判定与无关 agent 过滤

```ts
export function hasBlockingRequest(state: SessionState, agentId: string): boolean {
  for (const req of state.requests.values()) {
    if (req.agentId === agentId && (req.lifecycle === "open" || req.lifecycle === "in_flight")) return true;
  }
  return false;
}

export function isBusy(state: SessionState, bound: BoundView): boolean {
  const ops = state.ops.get(bound.agentId);
  return (
    (bound.turn !== null && !bound.turn.sealed) ||
    bound.sent !== null ||
    (ops?.followUpWait ?? null) !== null ||
    hasBlockingRequest(state, bound.agentId) ||
    bound.snapshotPendingIds.size > 0 ||
    (ops?.writeSlot ?? null) !== null
  );
}

export function isTrackedAgent(state: SessionState, agentId: string): boolean {
  if (state.bound?.agentId === agentId || state.switching?.targetAgentId === agentId) return true;
  if (state.ops.has(agentId) || (state.persisted.queue[agentId]?.length ?? 0) > 0 || state.persisted.inFlight[agentId]) return true;
  for (const req of state.requests.values()) if (req.agentId === agentId) return true;
  return false;
}
```
> 非 `isTrackedAgent` 的插件 hook 一律在步骤入口丢弃，避免污染 `persisted.decidedPermissions`（上限 500）与 `state.ops`。

### 5.2 普通用户文字路由真值表（已完成 `deliveries` 去重；命令另记 `"rejected"` 后就地执行）

| 条件优先级 | 状态 / 方式 | 动作与写盘判定 | 反馈 |
| --- | --- | --- | --- |
| 1–4 | `switching !== null` / 无 `bound` / `!connected` / `ops.archived` | 记 `deliveries = "rejected"` + `await ctx.save()` | 分别提示切换中 / 弹选择卡 / 未连接 / 已归档 |
| 5–7 | `steer`/`interrupt` 且（`writeSlot !== null` / `view === "faulted"` / `view === "unknown"`） | 记 `deliveries = "rejected"` + `await ctx.save()`（`faulted` 重启观测） | 提示上一条发送中 / 观察中断重连 / 状态同步中 |
| 8 | `queue` 且（`view !== "ready"` / `isBusy` / `queue.length > 0` / `inFlight` 存在） | 检查 `queue.length + (ops.inFlightSend?.fromQueueModeDirect ? 1 : 0) >= 20` 拒发；否则入队、`deliveries = "accepted"`，**`await ctx.save()`**：**`false` 立即回滚弹出并记 `"rejected"`** | 成功报“已排队（第 N 条）”；失败报“状态写盘失败，消息未入队，请稍后重试” |
| 9 | `queue` 且 `view === "ready" && !isBusy && queue.length === 0 && !inFlight` | 占 `writeSlot`、设 `bound.sent`、置 `deliveries = "claimed"` + `await ctx.save()`（失败记日志并仍发）、派发 `directSend(text, undefined, { abortIfPendingPermissions: true, requireIdle: true })` | 见 §6.4（遇忙/待审批自动退回队首） |
| 10 | `steer`/`interrupt` 且 `view === "ready" && !writeSlot` | `steer` 先检查未决审批/提问（有则拒发）；占 `writeSlot`、**仅当 `!(sendBehavior === "steer" && bound.turn && !bound.turn.sealed)` 时才设 `bound.sent`**、置 `deliveries = "claimed"` + `await ctx.save()`（失败记日志照发），按模式派发 `directSend(text, busyNow ? sendBehavior : undefined, sendBehavior === "steer" ? { abortIfPendingPermissions: true } : undefined)` | `steer` 注入活跃回合不设 `bound.sent`，若此时恰好撞上新审批由 `abortIfPendingPermissions` 拦退；显式 `/behavior interrupt` 保留原生打断行为 |

---

## 6. 各事件的关键流程

### 6.1 启动闸门（`startupDone`）与遗留 `inFlight`
1. `createSession` 早于 `channel.start` 执行：`await store.load()`；若 `persisted.binding?.agentId` 非空则立即装入 `BoundView(view: "unknown")`；快照 `startupLeftovers = Object.entries(persisted.inFlight)`；设 `startupDone = false`；注册 `paseo.onConnectionState` 写入初始 `connected`；投递 `startup`。
2. `startupDone === false` 时不允许推进队列与发 `readTimeline`；早到文字按 `unknown` 规则安全入队或提示。
3. `startup` 步骤：遍历仍匹配 `startupLeftovers` 的 `inFlight`——若携带 `item.clientMessageId`，安全放回 `queue[0]` 交由 Paseo `MessageReceipts` 按同一 `messageId` 幂等重放（已完成的直接返回成功而不重发、`pending` 态返回 `agent_request_outcome_unknown` 收敛并提醒核对、未达的正常发送）；若为无 `clientMessageId` 的旧版残留，删除并发送“服务重启前有一条排队消息处于发送中状态，可能已发出，未重发（请到 Paseo 核对）：「…」”；统一 `await ctx.save()`（失败置 `saveRetryPending = true`）；存在未完结 `shellJobs` 则启 2 秒轮询；置 `startupDone = true`；若在线且未归档立即启动观测；调 `stepTail(ctx)`。

### 6.2 连接变化、观测生命周期与 `doneReadTimeline`
- **断线 `paseoConnection(false)`**：置 `connected = false`；非归档 `bound` 退订 timeline、递增 `observationId`、置 `established = false`、`view = "unknown"`、`dirty = false`；保留 `bound.turn`、`bound.sent`、`ops.followUpWait`、`snapshotPendingIds` 与队列。
- **重连 `paseoConnection(true)`**：置 `connected = true`；`startupDone && bound && !ops.archived && bound.view !== "ready"` 时调 `startObservation`；若 `saveRetryPending` 顺带尝试一次全量 `await ctx.save()`；调 `stepTail(ctx)`。
- **`doneReadTimeline(opId)`**：
  - **第一段（无条件）**：按 `opId` 释 `ops.readSlot`；随后若当前 `state.connected && state.bound?.agentId === label.agentId && state.bound.established && state.bound.dirty && state.bound.view !== "archived" && state.bound.view !== "faulted"`，立刻调 `scheduleRead(ctx, state.bound)` 唤醒等待读槽的新观测（修复 `A->B->A` 饿死）。
  - **第二段（仅 `(agentId, generation, observationId)` 仍匹配当前绑定且非归档）**：
    1. 读取失败：超时保 `dirty = true` 重试；其余报错置 `bound.view = "faulted"`。
    2. `page.agent?.archivedAt != null` → 转 §6.8 归档收敛返回。
    3. `epoch` 变化 → 清 `history`/`bound.turn`、标 `dirty = true` 重读。
    4. **待处理权限过滤与对账**：过滤掉 `decidedPermissions` 与已终结 `requests`，更新 `bound.snapshotPendingIds`；遍历调用 `ensureRequestCard`；仅对 `rec.lifecycle === "open" && rec.createdSeq <= label.startedSeq && !bound.snapshotPendingIds.has(rec.requestId)` 按 `resolved_elsewhere` 收敛。
    5. **回合状态对齐**：定义 `agentIsRunning = page.agent?.status === "running" || page.agent?.status === "initializing" || page.agent?.activeTurn != null`。
       - 若 `!agentIsRunning && bound.turn && !bound.turn.sealed && bound.turn.startedSeq <= label.startedSeq`：立刻封口 `bound.turn.sealed = true`、`lastTurnSealedSeq = state.eventSeq`，按投影正文交 `cardWriter` 写 `finalize` 终帧（`incomplete: true`）并去重提醒（支持无 `turnId` 匿名键），更新 `lastEndedTurnId`。
       - 若 `agentIsRunning`：取 `activeId = page.agent?.activeTurn?.turnId ?? null`。若 `activeId !== null && (activeId === bound.lastEndedTurnId || persisted.notified 含 ${agentId}:${activeId})` 或 `(bound.turn?.sealed && label.startedSeq <= bound.lastTurnSealedSeq)`，视为**已结旧回合迟到快照，直接跳过**，绝不新建 `TurnCard`、绝不清 `bound.sent` 与 `ops.followUpWait`！否则：若已有未封口 `bound.turn` 且 `id === null && activeId !== null` 就地回填 `id = activeId`（不发双卡）；若 `!bound.turn || bound.turn.sealed || (activeId !== null && bound.turn.id !== activeId)` 建新 `TurnCard(activeId, startedSeq = state.eventSeq)`、清 `bound.sent = null`，且仅当 `ops.followUpWait && label.startedSeq > ops.followUpWait.armedAtSeq` 时清 `ops.followUpWait = null`。若存在未封口 `bound.turn` 则更新正文交 `cardWriter` 节流刷新。
    6. **无回合 `bound.sent` 清除（覆盖 `out_of_band` 与断线重连后对账）**：若 `bound.sent !== null && bound.sent.sendSettledSeq !== null && label.startedSeq >= bound.sent.sendSettledSeq && !agentIsRunning && !hasBlockingRequest(state, agentId) && bound.snapshotPendingIds.size === 0`，清 `bound.sent = null`。
    7. 置 `bound.view = "ready"`，按需挂 `readDue`，调 `stepTail(ctx)`。

### 6.3 队列两步推进：`precheckSend` -> `save(inFlight)` -> `dispatchSend`
1. **统一退避函数 `scheduleAdvanceBackoff(ctx, ops, delayMs)`**：同时设置 `ops.advanceAfter = now() + delayMs` 并安排 `advanceRetryDue(ops.agentId)`。
2. **步骤 1（`tryAdvance`）**：满足 `startupDone && connected && !switching && bound?.view === "ready" && !ops.archived && !ops.writeSlot && !persisted.inFlight[agentId] && !isBusy && queue.length > 0 && now() >= ops.advanceAfter` 时，占 `ops.writeSlot = opId1`，**消息暂留 `queue[0]`、不写 `inFlight`、不设 `bound.sent`**，派发只读预检效果 `precheckSend(agentId)`（执行 `handle.refresh()` 确认未归档、无待处理权限、空闲）。
3. **步骤 2（`donePrecheckSend(opId1)`）**：
   - 若失败（`precheck_failed` / `busy` / `pending_permission` / `not_connected` / `archived` / `not_found`）：释放 `writeSlot`；`queue[0]` 从未进 `inFlight`（彻底消除确定未发出却在写盘失败重启后被丢弃的问题！）；`busy`/`pending_permission` 设退避 500ms、`precheck_failed` 设退避 1500ms 并触发快照；`archived`/`not_found` 按对应规则清理。
   - 若通过：在排除自身 `writeSlot(opId1)` 的前提下复核（`isBusy(state, bound, { ignoreWriteOpId: opId1 })`）期间未归档且仍在同视图空闲且 `queue[0]` 仍在（若期间来了新回合或新审批则释槽跳过等待下次唤醒），取出 `queue[0]` 单步写入带稳定 `clientMessageId` 的 `persisted.inFlight[agentId]` 并 `await ctx.save()`：
     - 若 `save` 返回 `false`：放回 `queue[0]`、删 `inFlight`、释槽、调 `scheduleAdvanceBackoff(ctx, ops, 2000)` 并报错，不派发；
     - 若写盘期间已断线/关闭/归档：`ctx.isClosed()` 时释槽并保留刚落盘的 `clientMessageId` 记录由重启幂等恢复；否则退回 `queue[0]`（归档时不退回）并 `await ctx.save()`，即使该回滚写盘也失败，磁盘上保留的 `clientMessageId` 仍保证重启安全恢复；
     - 检查通过：转移 `ops.writeSlot = sendOpId`、设 `bound.sent`、派发 `dispatchSend(agentId, text, behavior, item.id)` 透传稳定 `messageId` 给 Paseo `MessageReceipts`。

### 6.4 发送结果结清（`doneSend`）
- **第一段（无条件，含 `ops.archived === true`）**：按 `opId` 释 `writeSlot`、清 `ops.inFlightSend`：
  - **队列发送 (`dispatchSend`)**：取 `item = persisted.inFlight[agentId]`：
    - `ok`：删 `inFlight` 并 `await ctx.save()`（失败置 `saveRetryPending = true` 并额外发一次“状态写盘失败，请检查磁盘”提醒）；若 `ops.archived` 报“归档前已在途的排队消息「…」已被 Paseo 受理（该会话可能已自动取消归档），请到 Paseo 核对”。
    - `not_connected` / `rejected` / `archived` / `not_found`：**确定未发出**，无论是否 `ops.archived` 均须立刻结清 `inFlight`——`not_connected` 删 `inFlight` 并将 `item`（去 `unsent`）放回 `queue[0]` + `await ctx.save()`（失败置 `saveRetryPending = true`），若 `ops.archived` 额外告知确定未发出且已退回队列；`rejected`/`archived`/`not_found` 删 `inFlight` 并如实报告未发出。
    - `unknown`（`handle.send()` 超时/异常）：**可能已发出**，删 `inFlight`、`await ctx.save()`，**绝不重发**，提示“结果不确定，未自动重发”。
  - **直发 (`directSend`)**：
    - `fromQueueModeDirect && (reason === "busy" || reason === "pending_permission")` 且 `!ops.archived`：先写入内存 `queue[agentId].unshift(item)` 与 `deliveries[msgId] = { state: "accepted", at: now() }`，**再调 `const ok = await ctx.save()`**——若 `ok` 则调用 **`scheduleAdvanceBackoff(ctx, ops, 500)`**、触发快照并提示已排入队首（第 1 条）；若 `!ok` 则回滚 `queue.shift()` 与 `deliveries = "rejected"` 并报错“状态写盘失败，消息未入队，请稍后重试”。
    - `queue` 直发与 `steer`/`interrupt` 的其余全部结果：`unknown` 置 `deliveries = "unknown"` + 提示不确定（不重发）；`not_connected` / `pending_permission` / `precheck_failed` / `busy` / `rejected` / `not_found` / `archived` 均置 `deliveries = "rejected"` + `await ctx.save()` 并如实反馈；`ok` 置 `"accepted"`（若未设 `bound.sent` 即已并入活跃回合，否则记受理）。
- **第二段（同 `agentId` 未归档）**：
  - 若已切到同 `agentId` 的新代次（`bound.generation !== label.generation`，例如 `A->B->A` 期间 `/goal pause` 在途）：释槽后调 `wakeBoundOnStaleSlotRelease` 唤醒当前绑定的 `stepTail`/观测（`A2`）。
  - 同代次：`result.ok === true` 且 `bound.sent?.opId === opId` 记 `sendSettledSeq = state.eventSeq`、`dirty = true` 并调 `scheduleRead(ctx, bound)`；`unknown` 清 `bound.sent` 并置 `view = "unknown"` 触发快照；其余失败清 `bound.sent`、按需触发快照并调 `stepTail(ctx)`。

### 6.5 请求生命周期（按 `requestId` 唯一一条记录 + 定向回执）
1. **发卡/补发 `ensureRequestCard`**：过滤已决与已归档；`in_flight` 绝不覆盖；同代次 `open` 且 `card.status ∈ {"sending", "active", "rotating", "fallback_text"}` 跳过（避免兜底文本刷屏）；`expired`/`none`/跨代次（`A->B->A`）则复用同记录重置 `rec.card` 并发新卡，且若旧卡仍有在途 `sendOpId`/`rotateOpId` 移入 `rec.retiredCards` 保留其 `messageId` 与 `finalCard`，待旧 send/PATCH 返回后补写过期终态（`A3`）。`doneRequestCardSend` 失败置 `"fallback_text"` 发文本提醒；成功时优先处理 `pendingFinalCard` 与 `pendingRotate`。
2. **点击/校验/串行 `rotateRequestCard`**：被点 token `t_clicked` 首先从 `activeTokens` 移入 `retiredTokens`（SDK 12h 去重）。若需换卡而正值 `sending`/`rotating`，挂进 `card.pendingRotate` 串行执行。`doneRequestCardRotate` 分 4 类：
   - ① 成功且仍同代次 `open`：退休 `unclickedOldTokens`，消费 `pendingRotate` 或置 `"active"`；
   - ② 明确 HTTP 拒收：收回 `newTokens`，保留 `unclickedOldTokens`，提示当前按钮已不可复用可点其余按钮或回 Paseo；
   - ③ PATCH 超时：同时保留 `unclickedOldTokens` 与 `newTokens`；
   - ④ **卡片已过期或请求已终结（修 R1 额外 #3）**：收回 `newTokens`，且只要 **`card.finalCard !== null && card.messageId !== null` 一律再次派发 `updateCard(card.messageId, card.finalCard)` 覆盖刚被迟到 PATCH 改写的卡面**，彻底避免手机端停在可点按钮！
3. **`respondToPermissionAndWait` 与 `settleRequest`**：
   - `paseo.respondPermission` 先 `refresh()`（不在返 `not_pending`）；支持 `ownedSubscriptions` 时调 `daemonClient.respondToPermissionAndWait(..., 5000)`：收到定向回执返 `{ ok: true }`；超时二次 `refresh()` 见仍 pending 返 `"failed"`、已消失返 `"unconfirmed"`、断线错返 `"unknown"`（旧 daemon 仅做 `respond + refresh` 判 `"unconfirmed"`/`"failed"`）。
   - 统一 `settleRequest(ctx, rec, outcome, detail, cardOutcome)`：**先取出 `const pendingOpId = rec.activeOpId` 再置 `rec.activeOpId = null`**；置 `"settled"`、吊销 token、写 `decidedPermissions` + `await ctx.save()`、清 `snapshotPendingIds`、消费 `pendingOpId` 的 `respond` toast；构造 `finalCard = cards.permissionResolved({ agentTitle, outcome: cardOutcome, detail })`，写入 `rec.card.finalCard`，仅当 `card.status !== "expired" && card.status !== "finalized"` 时更新卡面；仅当 `card.sendOpId === null && card.rotateOpId === null` 时从 `state.requests` 移除（否则待其返回覆盖终态后再移）。
   - 路径 A（`hookPermissionResolved` / `timelineEvent(permission_resolved)`）：先检查 `isTrackedAgent(state, agentId)`；**无 `rec` 且属已追踪 agent（如切走后外部解决未发卡请求，B3）→ 记入 `decidedPermissions` 并按 §6.5.4 评估 `followUpWait`**；`open` → `resolved_elsewhere`；`in_flight` → `classifyPermissionResolution` 若为 `mismatch` 立即 `resolved_elsewhere`，若为 `match`/`ambiguous`（含 OpenCode 仅发 `{ behavior }`）记入 `observedResolution` 继续等待定向回执。
   - 路径 B（`doneRespondPermission(opId)`）：严验 `rec?.lifecycle === "in_flight" && rec.activeOpId === opId`；`ok` → 获定向回执写本地答案；`not_pending` → `resolved_elsewhere`；`unconfirmed` 或 `failed` 且 `rec.observedResolution !== null`（含 OpenCode ambiguous 无定向回执，A4）→ `settleRequest(..., "unconfirmed", "请求已处理，结果待核对", "unconfirmed")`；其余失败 → 按已归档/切走(`expired` 不调 rotate)/同代次活跃卡(`rotateRequestCard`)/同会话无活卡(`ensureRequestCard` 重发) 4 分流恢复。
4. **`TargetOps.followUpWait`**：仅在 `!ops.archived && 决议非 "deny" && (plan || question) && 无已知活跃回合` 时武装并挂 `followUpWaitDue(agentId, opId)`；仅由**确认开启的新回合**、`hookArchived` 或到期清除（无关/旧回合不触发清理）。

### 6.6 回合开始、回复卡节流与回合结束
- **`cardWriter`**：1000ms 节流、15s 超时、`finalize` 终帧优先不被普通帧覆盖、`creationFailed` 直接退回带正文的文本提醒。
- **`hookTurnStarted(agentId, title, turnId)`**：校验 `isTrackedAgent` 与 `!ops.archived`；**先拦截已结回合（`notified` 含 `${agentId}:${turnId}` / `turnId === bound.lastEndedTurnId` / 同 id 已封口 `bound.turn` / 封口后 `turnId === null`）与当前同 id 重复事件——仅当确认开启真新回合时才清 `ops.followUpWait = null`** 并为当前绑定建新 `TurnCard`（清 `bound.sent`）。
- **`hookTurnEnded(agentId, title, turnId: string | null, outcome)`**：仅当前绑定且非归档时处理：
  - 去重记入 `persisted.notified`（`turnId !== null` 用 `${agentId}:${turnId}`；`turnId === null` 且有未封口 `bound.turn` 用 `${agentId}:anon:${bound.turn.startedSeq}`）并 `await ctx.save()`；
  - **有 `turnId` 与无 `turnId` 一致，只要匹配未封口 `bound.turn`（`bound.turn.id === turnId || bound.turn.id === null`）均当步立即封口**：置 `bound.turn.sealed = true` 与 `bound.lastTurnSealedSeq = state.eventSeq`；
  - **仅当 `bound.sent` 所对应的回合确实由本次结束后（`bound.turn && bound.turn.startedSeq >= bound.sent.armedAtSeq`，或空闲直发极速回合 `(!bound.turn || bound.turn.sealed) && turnId !== null && turnId !== bound.lastEndedTurnId && outcome.kind !== "canceled"`，B2）** 才清 `bound.sent = null`；
  - 若 `turnId !== null` 记 `lastEndedTurnId = turnId` 并派发 `readFinalText`；最后立即调 `stepTail(ctx)` 推进队列下一条。

### 6.7 会话切换、归档、`/shell`、卡片鉴权与 `close()`
- **切换 `select_agent`**：仅当 `!ops.archived && bound.view !== "archived"` 时重选同一会话才提示“已是当前会话”；保持原 `BoundView` 与 `generation` 不中断、`switching` 下照常处理原请求解决事件。`verifySwitch` 携带 `startedSeq = state.eventSeq`；`doneVerifySwitch` 校验 **`ops.archived && ops.archivedAtSeq > label.startedSeq`**（归档后重选 `startedSeq > archivedAtSeq` 正常核实；核对途中刚归档则严格拦截）。先 `await ctx.save()` 成功才落新绑定（失败回滚保留原绑定）；成功时同步将旧 agent 的请求卡置 `"expired"` 并填入 `finalCard`（若 `rotateOpId !== null` 暂保记录待覆盖）。
- **归档 `hookArchived`**：校验 `isTrackedAgent`；置 `ops.archived = true`、`ops.archivedAtSeq = state.eventSeq`（本步严格单增）、清 `followUpWait`；`open` 请求置 `"archived"`，`"in_flight"` 请求置卡 `"expired"`+填 `finalCard`；同步退订绑定并清 `turn`/`sent`/`snapshotPendingIds` 置 `view = "archived"`（不解绑）；**只清 `queue[agentId]` 绝不动 `inFlight[agentId]`**；按规则 2 给出在途提醒、清空列表及取消归档重选指引。
- **`/shell`、命令、卡片与 `close()`**：`/shell <危险>` 创建时锁定 `pending.cwd`，确认执行严格用 `pending.cwd`；`/behavior`/`/queue clear` 写盘失败回滚不谎报。卡片按来源分层鉴权（`navigationCards`、`shellPending`、`history`、选择/请求卡校验 `binding.chatId`，均不建立/修改 `binding.chatId`）。`close()` 清全部定时器、消费全部未调 `respond`（`"服务已关闭"`）、`await executor.close()` 后按 `api.dispose()` -> `daemonClient.close()` 顺序关闭。

---

## 7. 二审 8 项遗留问题消除映射

| # | 二审问题与旧位置 | 第三版结构消除机制 |
| --- | --- | --- |
| 1 | 出队重查：误发 `unknown`；吞 `turn_ended` 致第 2 条滞留（`session.ts:688,713,735`） | `precheckSend` 失败不进 `inFlight`；`unknown` 删 `inFlight` 绝不重发并快照核对；有/无 `turnId` `hookTurnEnded` 均当步封口使 `stepTail` 立刻发第 2 条；释 `readSlot` 唤醒新观测（§6.2–§6.6）。 |
| 2 | 归档竞态：在途被误报“未发出”（`paseo.ts:392`, `session.ts:1563`） | `hookArchived` 只清 `queue` 不动 `inFlight`（`precheckSend` 阶段尚未出队更减少窗口）；`doneSend` 按实际回执汇报，上游无 `unarchive: false` 列入 §9.2。 |
| 3 | 应答终态：消失错猜允许；第 1 次 `finally` 抹第 2 次标记（`session.ts:1538..1835`） | `respondToPermissionAndWait` 定向回执 + 中性 `unconfirmed`；`opId === rec.activeOpId` 严格隔离；OpenCode 无答案比对能力列入 §9.2（§6.5.3, §9.2）。 |
| 4 | 1500ms 等待：旧 `turn_ended` 绕过/断线丢失/新文越队/切换丢失（`session.ts:933..1870`） | 收窄至 `TargetOps.followUpWait` 并纳入 `isBusy`；迟到旧 `turn_started`/`turn_ended` 不误清；断线重连后快照驱动 `stepTail`；无 1500ms 上限保证列入 §9.2（§5.1, §6.5.4, §9.2）。 |
| 5 | 在途时补发覆盖卡锁死（`session.ts:1150..1729`） | 全局唯一 `RequestRecord`，`in_flight` 绝不覆盖，失败 4 分流恢复，过期卡用 `finalCard` 防迟到 PATCH 还原（§4.2, §6.5）。 |
| 6 | 归档后迟到 `turn_started` 重新判忙（`live-replies.ts:281,417`） | `ops.archived = true` + 同步退订 + 递增 `observationId`，全入口优先拦截归档（§6.6, §6.8）。 |
| 7 | 切换失败期间原请求解决丢失（`notifications.ts:147-154`, `session.ts:130..1157`） | `notifications.ts` 全量投递、切换不拆旧 `BoundView`、`isTrackedAgent` 仅接纳相关 agent、`archivedAtSeq < startedSeq` 支持归档取消重选（§5.1, §6.7）。 |
| 8 | 重查丢失 `requireIdle` 抢跑 `followUpPrompt`（`session.ts:688-749`） | 删除重查旁路，唯一 `precheckSend` 入口恒定检查待审批与空闲，且 `queue` 直发同带保护（§5.2, §6.3）。 |

---

## 8. 模块划分与机制取舍

### 8.1 文件变更清单
- `server/executor.ts`（**新**）：单线程 FIFO 循环、`state.eventSeq += 1`、异常隔离、`ctx.save()`（返 `boolean`）、效果派发必回投 `effectDone`、`idle`/`close`。
- `server/state.ts`（**新**）：`TargetOps`/`RequestRecord`/`BoundView`/`SessionState` 定义、槽位、忙闲、路由、预检/结清、请求状态机、开关/切换/归档纯转移。
- `server/session.ts`（**改**）：步骤派发、`effectDone` 两段结清、回复卡 `cardWriter`、`scheduleAdvanceBackoff`、`opRecords` 与 `/shell`/选择卡编排。
- `server/paseo.ts`（**改**）：持有 `DaemonClient` + `createPaseoApi`，暴露 `onConnectionState`、`precheckAgent`、`dispatchSend`、`send`（直发）、`respondToPermission`（`respondToPermissionAndWait` + `ownedSubscriptions` 检查，禁止权限事件广播订阅）、`close()` 先 `api.dispose()` 后 `daemonClient.close()`。
- `server/notifications.ts`（**改**）：无状态全量转发 5 类 hook（含 `turnId: null`）；抽离 `readFinalText` 纯函数。
- `server/contracts.ts` / `server/store.ts` / `server/cards.ts`（**改**）：`PersistedState` 增可选 `inFlight`，`decidedPermissions` 与 `cards.permissionResolved` 增 `"unconfirmed"`；新增 `PrecheckResult` 与更新 `PaseoPort` / `SessionController`。
- `server/live-replies.ts`（**删/收编**）与 `index.server.ts`（**调装配顺序**）。

### 8.2 删减的旧机制与第三版精简清单
- **彻底删除旧并发机制**：`saveChain`、`flushingAgents`、`flushPendingRecheck`、`inFlightPermissions`、`observedResolutions`、`idleFlushTimers`、`rotateChain`、`historyChain`、`cardWrite`、按代次 `openRequests`、`live-replies.ts` 有状态观察器、`notifications.ts` `currentScope()` 过滤与 `await` 后 `isCurrentScope` 复查。
- **第三版收缩删除的新增机制**：
  1. 删 `saveRetryDue` 定时器与 `saveRetryAttempt` 指数退避（全量覆盖写下次自然带齐，极少数 `doneSend(ok)` 删 `inFlight` 失败改提示检查磁盘）；
  2. 删 `sendAckDue` 定时器与 `SentTracker` 膨胀字段（`hadActiveTurnAtSend`、`lastEndedTurnIdAtSend`、`ackDueFired`），改用 3 字段 `{ opId, armedAtSeq, sendSettledSeq }` + 现有 `scheduleRead` 与确定信号清除；
  3. 延续第二版删减：`confirming`、`permissionConfirmDue`、`authoritative`、`pendingFollowUp`。
- **明确保留的 6 项轻量机制（均有唯一可达失败场景）**：`advanceRetryDue`（快照先于退避到期）、`precheckSend` 拆分（防未发消息写进 `inFlight` 后写盘失败重启误丢）、`pendingRotate`（PATCH 在途二次点击 12h 锁死）、`fallback_text`（防降级文本每 1 秒刷屏）、`archivedAtSeq`（防切换验证与归档竞态覆盖）、`TargetOps.followUpWait`（防桌面批准后 `A->B->A` 抢跑）。

---

## 9. 行为变化、已知上游限制与用户提示文案

### 9.1 行为变化（对照第一期）
1. 权限有定向回执才写“已允许/已回答”；无回执而请求消失时写中性“请求已处理，结果待核对”，不猜允许/拒绝；
2. 入队（含忙退回）、`/queue clear`、`/behavior`、切换、`/shell` 确认写盘失败立即回滚并明说未生效；
3. 出队先 `precheckSend` 再移入 `inFlight` 写盘发送；`steer` 注入活跃回合不再置额外发送标记；
4. 观测未就绪（`unknown`）下 `queue` 先入队待就绪再发，`steer`/`interrupt` 立即拒发并恢复观测；
5. 归档后可在选择卡重选当前会话核对恢复；`tool`/`mode` 审批与 `deny` 不再无谓等 1500ms。

### 9.2 无法从插件消除的上游限制与用户可见提示

| 上游限制与源码依据 | 不可消除窗口与表现 | 用户文档与运行时可见提示文案 |
| --- | --- | --- |
| **1. 空闲核对到发送抵达之间桌面端新开回合或新审批**（`session.ts:9202-9214`） | Paseo 外部发送接口无服务端原子 `idleOnly` / `abortIfPendingPermissions`；本地 `refresh()` 看到空闲后在执行器等待、写盘与网络投递之间若桌面端恰好新开回合或弹出权限，发送抵达后 daemon 会按 `interrupt` 打断并执行 `clearPendingPermissions`。仅当预检时就已检测到忙/待审批才会退回队首。 | 用户文档与 `/behavior` 说明明确标注：“注意：桌面端同时操作同一会话存在并发窗口，刚到达的请求或新回合可能被当次发送覆盖。” |
| **2. Paseo 发送无 `unarchive: false`**（`agent-prompt.ts:413`） | 写入 `inFlight` 后到 `handle.send()` 抵达之间若发生归档，daemon 会自动取消归档并执行。 | 归档时有在途消息提示：“注：有 1 条消息在归档前已开始发送，结果将在返回后告知（若已被 Paseo 受理，该会话可能已自动取消归档）。”`doneSend(ok)` 后告知：“归档前已在途的消息已被 Paseo 受理（该会话可能已自动取消归档），请到 Paseo 核对。” |
| **3. 桌面端批准与 `followUpPrompt` 启动之间**（`agent-manager.ts:4058`、`permission-response.ts:36`） | 桌面端批准 `plan`/`question` 无发往插件的定向回执，且 `startAgentRun` 无 1500ms 启动完成上限保证；超过 1500ms 窗口的极慢冷启动仅能依赖下次 `precheck` 时服务端已登记运行。 | 用户文档注明：“桌面端刚批准计划后若后续 `followUpPrompt` 极慢冷启动超过等待窗口，无论是否切换会话，排队续发都可能与后续回合交错。” |
| **4. OpenCode 事件仅带 `behavior` 无答案摘要**（`opencode/v2/permissions.ts:22-30`） | 飞书提交 OpenCode 表单答案 A 与桌面端并发提交不同答案 B 且领域事件（仅含 `behavior: "allow"`）早于定向回执到达时，无定向回执无法区分答案内容，飞书统一写入中性 `unconfirmed`（不猜写具体答案）。 | 文档与交互提示标注：“若同时在飞书与 Paseo 桌面端应答同一提问且未获定向确认回执，飞书卡片仅显示“请求已处理，结果待核对”，最终提交内容以 Paseo 界面记录为准。” |
| **5. Paseo `MessageReceipts` 版本前置依赖**（`paseo-plugin.json`、`packages/server/src/server/message-receipts/index.ts`） | `ServerInfo.features` 无单独去重能力位，`paseo-plugin.json` 已要求 `paseo >= 0.8.0`（v0.8.0 起具备磁盘回执）；插件不做运行时探测，若 `PASEO_URL` 连向低于 `0.8.0` 的旧 daemon，断线重启重放仍可能重复执行。 | 文档（中/英 `reference.md`）明确要求目标 daemon `>= 0.8.0` 并写明不做额外探测。 |
| **6. `/shell` OS `exec` 至首行 `.pid` 落盘的极短窗口**（`server/shell.ts`、`server/session.ts`） | `starting` 与 `logPath` 已在 `spawn` 前落盘，但从 OS `exec` 到子 shell 首行原子写入 `${id}.pid` 存在微秒级窗口；若此时恰遇关停或写盘失败，重启暂只能凭 `.log` 找回，直到轮询拿到 `.pid` 或 `.exit`。 | 文档写明窗口；未拿到 `pid` 时 `/shell kill` 明确提示“尚未记录到 PID，请到宿主机核对”，不谎报已终止。 |

---

## 10. 验收用例（按事件到达顺序）

| 编号 | 目标 | 事件到达顺序与预期 |
| --- | --- | --- |
| T01–T02 | 二审 #1 | **T01**: `[m1, m2]`，`precheck(ok)` 后 `dispatchSend(m1)` 返 `unknown` → 删 `inFlight` 落盘，**绝不重发 `m1`**，`view` 置 `"unknown"` 待快照；**T02**: `m1` `dispatchSend` 在途期间 `hookTurnStarted(t1)` → `hookTurnEnded(t1)` 当步封口 `bound.turn` → `doneSend(m1, ok)` 当步立即推 `m2`。 |
| T03–T04 | 二审 #2 | `[m1, m2]`，`m1` 进 `inFlight` 在途 → `hookArchived(A)` 只清 `[m2]` 并提示有在途消息；随后 **T03**: `doneSend(ok)` 报受理并提示可能已取消归档；**T04**: `doneSend(rejected/not_connected)` 诚实报告未发出。 |
| T05–T07 | 二审 #3 | **T05**: `respondToPermissionAndWait` 超时（桌面拒绝不回定向回执）→ `hookPermissionResolved(deny)` 写 `resolved_elsewhere`；**T06**: 超时后二次 `refresh` 消失且无 hook → 写 `unconfirmed` 与中性卡面“请求已处理，结果待核对”；**T07**: `in_flight` 单操作互斥拦截并发动作，`op1` 失败退回重试 `op2`（`activeOpId === op2`）期间，重复/反向点击、未确定语义的 `hookPermissionResolved` 以及 `op1` 已结清后的残余回调均不覆盖 `activeOpId === op2`。 |
| T08–T10 | 二审 #4 | `plan` 批准武装 `ops.followUpWait(armedAtSeq=20)` → **T08**: 迟到旧 `hookTurnEnded` / 旧 `hookTurnStarted` 不清等待；**T09**: 到期时断线只清等待标，重连首次快照 `ready` 自动出队；**T10**: 窗口内新发 `queue` 文字排到队尾 `[m1, m2]`。 |
| T11–T12 | 二审 #5 | **T11**: `r1(in_flight)` 时快照 `[r1]` 不覆写；**T12**: `r1(open)` 切 `B` 再回 `A` 复用同 `RequestRecord` 发新卡与新 token；切走后若 `r1` 先前在 `rotating`，迟到 `doneRequestCardRotate` 覆写 `finalCard` 过期卡面（防交互卡复活）。 |
| T13 | 二审 #6 | 活回合中 `hookArchived(A)` → 迟到 `timelineEvent(turn_started)` / `hookTurnStarted` 均拦截丢弃，`isBusy` 无活回合。 |
| T14–T15 | 二审 #7 | **T14**: `switching` 期间原请求收 `hookPermissionResolved` 立即 `settled`，切换失败后 `A` 无损继续；**T15**: `doneVerifySwitch` 遇 `ctx.save()` 返 `false` 回滚 `binding` 保留 `A`。 |
| T16 | 二审 #8 & 收窄 | `tool` 审批解决无 1500ms 等待直接推进；`plan` 退回后再次预检仍检查 `requireIdle` + `abortIfPendingPermissions`。 |
| T17–T18 | 启动闸门与写盘 | **T17**: 磁盘含 `binding=A, queue=[m1], inFlight[A]=m0` -> `startup` 前 `text("hi")` 入 `[m1, "hi"]`，`startup` 清 `m0` 报可能已发、仅首次快照后发 `m1`；**T18**: `donePrecheck(ok)` 后写 `inFlight` 返 `false` → `m1` 回 `queue[0]`、不调 `dispatchSend`、`advanceRetryDue` 唤醒。 |
| T19–T22 | SDK/写卡/shell/close | **T19**: 换卡 PATCH 拒收保未点按钮提示当前按钮失效、超时保新旧未点按钮、`pendingRotate` 串行换卡；**T20**: 慢写卡在途时 `finalize` 终帧不被覆盖并仅发 1 次提醒；**T21**: `/shell` 并发去重与 `notified` 重启幂等；**T22**: `close()` 清未决 `respond`、先 `api.dispose()` 后 `daemonClient.close()`。 |
| T23–T26 | 复审专测 1 | **T23**: `/shell` 在 `A` 发确认卡 → 切 `B` → 确认仍用 `A` 的 `pending.cwd`；**T24**: `queue` 入队与 `/queue clear` 写盘 `false` 回滚不谎报，且 `doneSend(ok)` 删 `inFlight` 写盘 `false` 后在 `step` 通知检查磁盘并在后续写盘补齐；**T25**: `precheckSend` 失败不写 `inFlight`（即使写盘也故障重启仍保在 `queue`），`busy` 500ms 退避即使 20ms 返回空闲仍由 `advanceRetryDue` 唤醒；**T26**: `queue` 空闲直发遇预检 `busy`/`pending_permission` 先改 `queue.unshift` + `deliveries="accepted"` 再落盘、`scheduleAdvanceBackoff` 避紧循环（跨进程窗口列 §9.2）。 |
| T27–T30 | 复审专测 2 | **T27**: 桌面批准 `plan` 后 `A->B->A` 由 `TargetOps.followUpWait` 防抢跑；**T28**: 断线结束、`hookTurnEnded(null)`、`turn.id` 就地回填不发双卡、`doneReadTimeline` 忽略 `notified`/`lastEndedTurnId` 已结回合；**T29**: 空闲发 `/goal pause` 后 `doneSend(ok)` 触发 `scheduleRead` 清 3 字段 `SentTracker`（即使中途断线，重连快照照常清 `bound.sent`），`steer` 注入活跃 `t1` 不设 `bound.sent` 超过 3 秒不死锁；**T30**: 无关 agent hook 被 `isTrackedAgent` 过滤不冲掉 `decidedPermissions`；迟到快照过滤已决请求；`A->B->A` 旧读释槽唤醒；`in_flight` 切走再回后失败重发新卡；归档后桌面恢复，重选当前会话 `startedSeq > archivedAtSeq` 正常放行，校验途中新建归档 `archivedAtSeq > startedSeq` 拦阻；无 `binding` 时 `/help` 与 `/shell` 确认卡可点。 |

---

## 11. 分阶段实施计划
1. **R1**：新建 `server/executor.ts` 与 `server/state.ts` + 纯单元测试（不改动现有入口）。
2. **R2**：一次性切入 `contracts.ts`/`store.ts`/`cards.ts`/`paseo.ts`/`notifications.ts`/`session.ts`/`index.server.ts`，移除 `live-replies.ts` 与 §8.2 旧并发机制。
3. **R3**：补全 T01–T30 事件顺序测试与迁移现有测试，`npm run typecheck` + `npm test` 通过，并在 Paseo 实机/集成环境冒烟后更新用户文档已知限制。

---

## 12. 审阅处理

### 第一轮审阅摘要（已并入第二版）
- 采纳 `bd9d7a9b`（#1–#9）与 `5790b29c`（#1–#10）全部意见：`/shell` 锁定 `pending.cwd`；关键写盘失败回滚不谎报；删 `confirming`、`permissionConfirmDue`、`authoritative`、`pendingFollowUp`，改用 `DaemonClient.respondToPermissionAndWait` + 中性 `unconfirmed`；`followUpWait` 收窄并迁至 `TargetOps`；补 `requestId` 失败 4 分流、`pendingRotate`、`fallback_text`、`archivedAtSeq`、分层卡片鉴权、`turn.id` 回填与已决快照过滤。

### 第三轮（第二版复审）处理表

| 来源与问题 | 结论 | 第三版处理方式 / 删除内容 / 已知限制说明 |
| --- | --- | --- |
| `bd9d7a9b` #3：`precheck_failed` 回队首写盘失败时重启仍丢消息 | **处理** | 出队拆分为 `precheckSend` → `save(inFlight)` → `dispatchSend`：预检失败时消息未离开 `queue[0]`，消除重启误清风险（§6.3, T25）。 |
| `bd9d7a9b` #4 / `5790b29c` #9：`refresh()` 空闲后桌面开新回合的跨进程窗口；`fromQueueModeDirect` 漏 `scheduleAdvanceBackoff` 与 `deliveries` 写盘序 | **处理+已知限制** | `doneSend` 改“先改内存 `unshift`+`accepted` 再写盘，失败回滚；成功必调 `scheduleAdvanceBackoff`”；声明 `deliveries="claimed"` 写盘失败继续发送规则；`refresh()` 后到 daemon 抵达间的跨进程打断/清审批窗口写进 §9.2 与用户提示文案（§5.2, §6.4, §9.2, T26）。 |
| `bd9d7a9b` #5：OpenCode 事件仅带 `behavior` 无法区分并发答案 | **列为已知限制** | 不追复杂机制，将 OpenCode 并发提交不同答案且领域事件先到场景写进 §2 与 §9.2（卡片/文档提示以 Paseo 界面为准）。 |
| `bd9d7a9b` #6 / `5790b29c` 补充：迟到旧 `turn_started` 清 `followUpWait` | **处理** | `hookTurnStarted` 与 `timelineEvent(turn_started)` 必须先拦截归档、已结 `turnId`、封口后无 id 与同 id 重复事件，仅开启真新回合时才清 `ops.followUpWait`（§6.6, T08）。 |
| `bd9d7a9b` #8：`eventSeq` 仅归档递增导致取消归档重选 `startedSeq === archivedAtSeq` 被拒 | **处理** | §3 规定每步固定 `state.eventSeq += 1`；`doneVerifySwitch` 改严格校验 `ops.archivedAtSeq > label.startedSeq`（§3, §6.7, T30）。 |
| `bd9d7a9b` 额外：断线丢 `ackDueFired` 导致 `out_of_band` 永久判忙 | **删除并重设** | 删除 `sendAckDue` 与 `ackDueFired`，`doneSend(ok)` 写入 `sendSettledSeq` 并触发 `scheduleRead`（断线交重连首次快照），彻底消灭定时器断线卡死（§6.2, §6.4, T29）。 |
| `bd9d7a9b` 额外：有 `turnId` 的 `hookTurnEnded` 未当步封口使 T02 不成立 | **处理** | 有无 `turnId` 只要匹配未封口 `bound.turn` 均在 `hookTurnEnded` 当步立即置 `sealed = true` 与 `lastTurnSealedSeq` 后再调 `stepTail`（§6.6, T02）。 |
| `bd9d7a9b` 额外：迟到换 token PATCH 把过期卡改回交互卡 | **处理** | 过期/终态均写入 `card.finalCard`；`doneRequestCardRotate` 见 `expired` 或终态后一律再用 `card.finalCard` 派发 `updateCard` 覆盖（§4.2, §6.5.2, T12）。 |
| `5790b29c` #1：`steer` 注入活跃回合 3 秒后 `bound.sent` 永久死锁 | **处理+瘦身** | 注入未封口 `bound.turn` 的 `steer` **不再设 `bound.sent`**；同步删掉 `hadActiveTurnAtSend`、`lastEndedTurnIdAtSend`、`ackDueFired` 与 `sendAckDue`，只留 3 字段与 4 个确定清除信号（§4.3, §5.2, §6.2, §6.6, T29）。 |
| `5790b29c` #2：`doneReadTimeline` 丢已结回合过滤且漏检 `bound.turn.sealed` | **处理** | 恢复 `lastEndedTurnId` / `notified` 已结回合过滤并校验 `lastTurnSealedSeq`；对封口后运行中的无 `turnId` 新回合允许建 `TurnCard`（§4.3, §6.2, T28）。 |
| `5790b29c` #3：无关 agent hook 写满 `decidedPermissions` 并泄漏 `TargetOps` | **处理** | 新增 `isTrackedAgent` 守卫：无关 agent hook 一律丢弃不落盘不分配 `TargetOps`（§5.1, §6.5, §6.6, §6.8, T30）。 |
| `5790b29c` #4（小疏漏）：`settleRequest` 先清 `activeOpId` 后消费 `opRecords` | **处理** | 调整顺序先保存 `pendingOpId` 再清空 `rec.activeOpId`（§6.5.3）。 |
| 用户 & 双审 `§三`：`saveRetryDue` 指数退避过度设计 | **删除** | 删除 `saveRetryDue` 与 `saveRetryAttempt` 指数退避，保留 `saveRetryPending` 在后续常规写盘/重连顺带覆盖（`doneSend(ok)` 删 `inFlight` 失败加发提示）（§3, §8.2, T24）。 |

### 第四轮（第三版复审）处理表

| 编号与来源 | 问题 | 第四版修正与对应实现/验收 |
| --- | --- | --- |
| A1（GPT） | `inFlight` 第 1 阶段写盘后派发前断线，若退回写盘失败并先重启，确定未发出的消息会被启动清理丢掉 | 新增 `PersistedInFlight.unsent?: true` 与两阶段 `ctx.save()`（§4.1, §6.1, §6.3, `V4-A1`）。 |
| A2（GPT） | `/goal pause` 等无回合命令在途期间 `A->B->A`，旧代次 `doneSend` 释槽未唤醒当前绑定 `stepTail`/观测 | `doneSend` 第二段遇同 `agentId` 旧代次调用 `wakeBoundOnStaleSlotRelease`（§6.4, `V4-A2`）。 |
| A3（GPT） | 换 token PATCH 在途时 `A->B->A` 补发新卡覆盖 `rec.card`，旧卡 `messageId` 与过期终态丢失 | 新增 `RequestRecord.retiredCards` 保存旧卡 `messageId`/`sendOpId`/`rotateOpId`/`finalCard`（§4.2, §6.5.1, `V4-A3`）。 |
| A4（GPT） | OpenCode 领域事件仅带 `{ behavior }` 无答案时，缺定向回执仍写飞书答案与 §9.1 冲突 | `classifyPermissionResolution` 判 `"ambiguous"`；无定向回执时统一写中性 `unconfirmed`（§2, §6.5.3, §9.2, `V4-A4`）。 |
| A5（GPT） | `ops.archived` 分支未结清 `rejected`/`not_connected` 的在途 `dispatchSend`，恢复后 `inFlight` 卡住 | `dispatchSend` 确定未发出分支脱离 `!ops.archived` 限制，无条件清理 `inFlight`（§6.4, `V4-A5`）。 |
| A6（GPT） | 空闲 `queue` 直发遇 `unknown`/`not_connected` 缺终态记账与用户提示 | 补齐 `queue` 模式 `directSend` 的 `unknown`/`not_connected` 终态写入与提示（§6.4, `V4-A6`）。 |
| A7（GPT） | §8.2 `advanceRetryDue` 括号理由写反 | 改为“（快照先于退避到期）”（§8.2）。 |
| A8（GPT） | §9.2 删“数毫秒”，审批慢启动文案去掉“跨会话切换”前提 | 已移除“数毫秒”及“跨会话切换”前提，并在 `/behavior` 同步展示并发窗口提示（§9.2, §12）。 |
| B1（Gemini） | `donePrecheckSend` 复核 `isBusy` 时未排除自身 `writeSlot(opId)` 会恒忙 | `isBusy` 增加 `{ ignoreWriteOpId }` 参数并在 `donePrecheckSend` 传入 `opId`（§6.3, `V4-B1`）。 |
| B2（Gemini） | `hookTurnEnded` 极速空闲回合在已封口 `TurnCard` 留存时仍判 `bound.turn === null` | 放宽为 `(!bound.turn || bound.turn.sealed)`（§6.6, `V4-B2`）。 |
| B3（Gemini） | 非当前绑定且尚未发卡的已追踪 agent 收 `hookPermissionResolved` 需照常记账与评估等待 | 无 `rec` 时写入 `decidedPermissions` 并调用 `shouldArmFollowUpWait`（§6.5.3, `V4-B3`）。 |

### 第五–六轮（交付前后复审）处理摘要
- **稳定 `messageId` 去重与直发统一入 `inFlight`**（`47d9e52`、`6b8a12d`）：利用 Paseo v0.8.0+ 磁盘持久化 `MessageReceipts`（无 TTL、校验 `activeTurnBehavior` 指纹），移除异步 `unsent`/`sendDispatched`，并将队列出队、空闲 `queue` 直发与 `steer`/`interrupt` 直发统一在发送前写入带稳定 `clientMessageId` 的 `inFlight`；无单独协议探测并在文档写明 `paseo >= 0.8.0` 依赖（`R5-1`, `R6-2`）。
- **无卡回合与匿名回合收敛**（`6534bb8`、`26248e5`）：`seal_on_idle` 在无卡回合也补发中性终卡并支持建卡失败文本兜底；匿名回合经快照中性封口后不再误匹配后续 `t2` 或新发送后的迟到 `hookTurnEnded(null)`（`R5-3`, `R5-4`）。
- **`/shell` 预落盘 `starting`、非阻塞关闭与宿主等待清理 Promise**（`16bb49e`、`index.server.ts`）：spawn 前落盘 `starting`（`logPath`）、子 shell 首行写 `.pid`、重启按 `.exit`/`.pid`/`.log` 找回、无 PID 时 `/shell kill` 诚实拒杀、`case "close"` 绝不等待 `shell.start`；`index.server.ts` 返回 `() => Promise<void>` 清理函数供 Paseo 宿主等待停机顺序完成（`R6-1`, `R4-1a`, `startup.test.ts`）。

### 第七轮（发布前局部加固）处理摘要
- **`/shell kill` PID 复用防误杀**（`2af660c`）：启动命令注入 `PASEO_FEISHU_JOB=<id>`；本进程直启且未退出子进程由 `liveChildren` 跟踪以保持全平台可靠终止；重启恢复任务仅在 Linux 读取 `/proc/<pid>/environ` 精确比对 `PASEO_FEISHU_JOB=<id>` 项，遇到不匹配、`/proc` 不可读或非 Linux 平台一律拒绝 `/shell kill` 并提示到宿主机核对（`test/shell.test.ts`, `R7-1`）。
- **`steer`/`interrupt` 在途直发重启丢弃**（`58d04b8`）：`PersistedInFlight` 区分 `origin: "queue" | "direct_immediate"`；`queue` 出队与空闲 `queue` 直发保持重启放回 `queue[0]` 并依赖 `MessageReceipts` 幂等重放，而 `steer`/`interrupt` 直发在 `startup` 直接丢弃、标 `deliveries="rejected"` 并提示用户重发，不再延后变成普通排队消息（`R7-2`）。
- **重启恢复已结束 `/shell` 任务先发结果后记 `notified`**（`R7-3`）：`shellRecoverStarting` 不再在发卡前预先持久化 `notified: true`，改为由 `sendShellResultEffect` 确认结果卡（或失败文本兜底）送达后在 `shellTail` 落盘 `notified: true`；`startup` 同步补发磁盘上 `endedAt !== null && !notified` 的未完成通知项，并以 `notifyingShellJobs` 防止同轮运行期并发重复派发。

### 收尾轮局部修订
- **`server/shell.ts` `exit`/`close` 同步监听与存活态检查**（`add6fae`）：在 `spawn` 后立即同步、先于任何 `await`（包括 `spawn`/`error` 等待与 `handle.close()`）挂载 `exit`/`close` 监听，并在入表和 `verifyJobPid` 双侧核验 `!exited && exitCode === null && signalCode === null`，杜绝子进程在 `await` 窗口提前退出被误信并引发 PID 复用误杀（`test/shell.test.ts`）。
- **`steer`/`interrupt` 重启中性核对与提示后清理**（`c714d55`、`2465406`、`4633c56`、`c1db1af`）：不再断言“未发出”，改为先派发 `startupDirectNotice`（“可能已发出，也可能没有，请先在 Paseo 核对再决定是否重发”），待送达或发送失败（失败时 `session.ts` 全量发送分支及 `channel.ts` 的 `sendText`/`sendCard`/`updateCard` 均经 `logErrorMeta` 仅输出错误类型、HTTP 状态、飞书 `apiCode`、`requestId` 及 `messageId`/`agentId`/`textLength`，省略 `errorMessage`/`causeMessage`/`apiMessage` 防回显转义/折叠文本或卡片凭据，并同步传入 `noticeText`/`text` 脱敏）后删除 `inFlight`、将 `deliveries` 标为 `"unknown"` 并唤醒 `stepTail`（仅提示结束前服务关闭才留在磁盘以便下次启动重提示）；因 `d8055b7` 从未发布且无真实部署状态，无 `origin` 的旧记录不做兼容、继续按 `queue` 处理（`R7-2`, `test/channel.test.ts`）。
- **`/shell` 结果卡与 `/shell kill` 已知限制**：极少情况下结果卡可能漏发或重复（可用 `/shell log` 查看），且重启后恢复任务在读取 `/proc/<pid>/environ` 核验与调用 `kill(-pid)` 之间存在极窄 PID 复用 TOCTOU 窗口（Node.js 无 `pidfd`），两项均写入中英文参考文档已知限制而不继续扩展机制。
