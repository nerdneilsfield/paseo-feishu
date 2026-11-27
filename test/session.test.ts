import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AgentPermissionResponse } from "@getpaseo/protocol/agent-types";
import type {
  ActiveTurnBehavior,
  AgentSummary,
  TimelineEvent,
  TimelinePage,
  TimelineReadOptions,
  CardBuilders,
  FeishuCard,
  FeishuPort,
  IncomingCardAction,
  IncomingText,
  PaseoPort,
  PendingPermission,
  PermissionDecision,
  PrecheckResult,
  RespondPermissionResult,
  SendOptions,
  SendResult,
  StatusSnapshot,
  WorkspaceSummary,
} from "../server/contracts.js";
import { createFileStore } from "../server/store.js";
import { createSession } from "../server/session.js";
import { fakeShell, type FakeShell } from "./fake-shell.js";
import type { SessionController } from "../server/contracts.js";

const OWNER = "ou_owner";
const CHAT = "chat_p2p";

function agent(over: Partial<AgentSummary> & { id: string }): AgentSummary {
  return {
    title: `title-${over.id}`,
    provider: "codex",
    cwdLabel: "proj",
    status: "idle",
    archived: false,
    lastActivityAt: 100,
    pendingCount: 0,
    workspaceId: null,
    ...over,
  };
}

class FakePaseo implements PaseoPort {
  private _ready = true;
  private connListeners = new Set<(connected: boolean) => void>();
  get ready(): boolean {
    return this._ready;
  }
  set ready(next: boolean) {
    if (this._ready === next) return;
    this._ready = next;
    for (const cb of [...this.connListeners]) cb(next);
  }
  onConnectionState(listener: (connected: boolean) => void): () => void {
    this.connListeners.add(listener);
    listener(this._ready);
    return () => {
      this.connListeners.delete(listener);
    };
  }
  statusBehavior: (() => Promise<StatusSnapshot>) | null = null;
  workspacesBehavior: (() => Promise<WorkspaceSummary[]>) | null = null;
  async listWorkspaces(): Promise<WorkspaceSummary[]> {
    this.listCalls++;
    if (this.workspacesBehavior) return this.workspacesBehavior();
    const byWs = new Map<string, AgentSummary[]>();
    for (const a of this.agents.values()) {
      const key = a.workspaceId ?? "__orphan__";
      byWs.set(key, [...(byWs.get(key) ?? []), a]);
    }
    return [...byWs.entries()].map(([id, agents]) => ({ id, name: id, projectName: "", agents, directory: `/tmp/${agents[0]?.id ?? id}` }));
  }
  async readStatus(): Promise<StatusSnapshot> {
    if (this.statusBehavior) return this.statusBehavior();
    return {
      daemon: { version: "0.13.0", serverId: "srv_test", pid: 42, startedAt: null, listen: "127.0.0.1:6767", relay: null, providers: [] },
      daemonError: null,
      host: { hostname: "test-host", platform: "linux", cpuCount: 4, loadAvg: [0, 0, 0], totalMemBytes: 1_000_000, freeMemBytes: 500_000, uptimeSec: 100 },
      paseoConnected: this._ready,
      pluginRssBytes: 1024,
    };
  }
  observationRead = false;
  subscriptions = 0;
  releases = 0;
  timelineListeners = new Map<string, (e: TimelineEvent) => void>();
  subscribeTimeline(agentId: string, cb: (e: TimelineEvent) => void): ReturnType<PaseoPort["subscribeTimeline"]> {
    this.observationRead = true;
    this.subscriptions++;
    this.timelineListeners.set(agentId, cb);
    return Object.assign(() => {
      this.releases++;
      if (this.timelineListeners.get(agentId) === cb) this.timelineListeners.delete(agentId);
    }, { ready: Promise.resolve(), subscriptionId: null, release: async () => {} });
  }
  emitTimeline(agentId: string, event: TimelineEvent["event"]): void {
    this.timelineListeners.get(agentId)?.({ agentId, event } as TimelineEvent);
  }
  timelineCalls: TimelineReadOptions[] = [];
  timelineBehavior: (options: TimelineReadOptions) => Promise<TimelinePage> = async () => timelinePage([]);
  /** 订阅建立后的第一次读取返回什么。用它把观测带进「正在跑」或带 pending 的状态。 */
  initialPage: TimelinePage | null = null;
  initialPages = new Map<string, TimelinePage>();
  async readTimeline(agentId: string, options: TimelineReadOptions): Promise<TimelinePage> {
    if (this.observationRead) {
      this.observationRead = false;
      return this.initialPages.get(agentId) ?? this.initialPage ?? timelinePage([]);
    }
    this.timelineCalls.push(options);
    return this.timelineBehavior(options);
  }
  agents = new Map<string, AgentSummary>();
  precheckCalls: Array<{ agentId: string; options?: SendOptions }> = [];
  precheckBehavior: ((agentId: string, options?: SendOptions) => Promise<PrecheckResult>) | null = null;
  sends: Array<{ agentId: string; text: string; behavior?: ActiveTurnBehavior; options?: SendOptions }> = [];
  sendQueue: SendResult[] = [];
  sendBehavior: ((agentId: string, text: string, behavior?: ActiveTurnBehavior, options?: SendOptions) => Promise<SendResult>) | null = null;
  refreshCalls: string[] = [];
  refreshBehavior: ((id: string) => Promise<AgentSummary | null>) | null = null;
  listCalls = 0;
  /** 设置后 respondToPermission 会挂起到它 resolve，用来制造「在途」窗口。 */
  respondGate: Promise<void> | null = null;
  pendings = new Map<string, PendingPermission[]>();
  responds: Array<{ agentId: string; requestId: string; decision: PermissionDecision; response: AgentPermissionResponse }> = [];
  respondResult: RespondPermissionResult = { ok: true };

  isReady(): boolean {
    return this._ready;
  }
  async listAgents(): Promise<AgentSummary[]> {
    this.listCalls++;
    return [...this.agents.values()];
  }
  async refreshAgent(id: string): Promise<AgentSummary | null> {
    this.refreshCalls.push(id);
    if (this.refreshBehavior) return this.refreshBehavior(id);
    return this.agents.get(id) ?? null;
  }
  async precheckAgent(agentId: string, options?: SendOptions): Promise<PrecheckResult> {
    this.precheckCalls.push({ agentId, ...(options ? { options } : {}) });
    if (!this._ready) return { ok: false, reason: "not_connected" };
    if (this.precheckBehavior) return this.precheckBehavior(agentId, options);
    const a = this.agents.get(agentId);
    if (!a) return { ok: false, reason: "not_found" };
    if (a.archived) return { ok: false, reason: "archived" };
    if (options?.abortIfPendingPermissions && (this.pendings.get(agentId)?.length ?? 0) > 0) {
      return { ok: false, reason: "pending_permission" };
    }
    if (options?.requireIdle && (a.status === "running" || a.status === "initializing")) {
      return { ok: false, reason: "busy" };
    }
    return { ok: true };
  }
  async dispatchSend(
    agentId: string,
    text: string,
    behavior?: ActiveTurnBehavior,
  ): Promise<SendResult> {
    this.sends.push({ agentId, text, behavior });
    if (!this._ready) return { ok: false, reason: "not_connected" };
    if (this.sendBehavior) return this.sendBehavior(agentId, text, behavior);
    return this.sendQueue.shift() ?? { ok: true };
  }
  async send(
    agentId: string,
    text: string,
    behavior?: ActiveTurnBehavior,
    options?: SendOptions,
  ): Promise<SendResult> {
    this.sends.push({ agentId, text, behavior, ...(options ? { options } : {}) });
    if (!this._ready) return { ok: false, reason: "not_connected" };
    if (this.sendBehavior) return this.sendBehavior(agentId, text, behavior, options);
    return this.sendQueue.shift() ?? { ok: true };
  }
  async respondToPermission(
    agentId: string,
    requestId: string,
    response: AgentPermissionResponse,
  ): Promise<RespondPermissionResult> {
    const list = this.pendings.get(agentId) ?? [];
    const pending = list.find(p => p.requestId === requestId);
    if (!pending) return { ok: false, reason: "not_pending" };
    if (!pending.mappable) return { ok: false, reason: "failed" };
    this.responds.push({ agentId, requestId, decision: response.behavior, response });
    if (this.respondGate) await this.respondGate;
    if (this.respondResult.ok) {
      this.pendings.set(agentId, list.filter((p) => p.requestId !== requestId));
    }
    return this.respondResult;
  }
  async close(): Promise<void> {}
}

class FakeFeishu implements FeishuPort {
  texts: Array<{ chatId: string; text: string }> = [];
  cards: Array<{ chatId: string; card: FeishuCard }> = [];
  updates: Array<{ messageId: string; card: FeishuCard }> = [];
  failUpdate = false;
  seq = 0;

  async sendText(chatId: string, text: string): Promise<void> {
    this.texts.push({ chatId, text });
  }
  async sendCard(chatId: string, card: FeishuCard): Promise<string> {
    const id = `picker-${++this.seq}`;
    this.cards.push({ chatId, card });
    return id;
  }
  async updateCard(messageId: string, card: FeishuCard): Promise<void> {
    if (this.failUpdate) throw new Error("update failed");
    this.updates.push({ messageId, card });
  }
}

const fakeCards: CardBuilders = {
  overview: (input) => ({ kind: "overview", ...input }),
  reply: (input) => ({ kind: "reply", ...input }),
  help: (input) => ({ kind: "help", ...input }),
  history: (input) => ({ kind: "history", ...input }),
  workspacePicker: (input) => ({ kind: "workspacePicker", ...input }) as FeishuCard,
  sessionPicker: (input) => ({ kind: "sessionPicker", ...input }) as FeishuCard,
  shellResult: (input) => ({ kind: "shellResult", ...input }) as FeishuCard,
  shellConfirm: (input) => ({ kind: "shellConfirm", ...input }) as FeishuCard,
  current: (input) => ({ kind: "current", agentId: input.agent.id, ...input }) as FeishuCard,
  permission: (input) => ({ kind: "permission", ...input }) as FeishuCard,
  question: (input) => ({ kind: "question", ...input }) as FeishuCard,
  permissionResolved: (input) => ({ kind: "resolved", ...input }) as FeishuCard,
  notice: (input) => ({ kind: "notice", ...input }) as FeishuCard,
};

function text(over: Partial<IncomingText> = {}): IncomingText {
  return {
    messageId: `msg-${Math.random().toString(36).slice(2)}`,
    chatId: CHAT,
    text: "hello",
    ...over,
  };
}

interface Fixture {
  session: SessionController;
  paseo: FakePaseo;
  feishu: FakeFeishu;
  storePath: string;
  shell: FakeShell;
}

async function setup(agents: AgentSummary[] = []): Promise<Fixture> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-session-"));
  const storePath = path.join(dir, "state.json");
  const fxShell = fakeShell();
  const paseo = new FakePaseo();
  for (const a of agents) paseo.agents.set(a.id, a);
  const feishu = new FakeFeishu();
  const session = await createSession({
    ownerOpenId: OWNER,
    store: createFileStore(storePath),
    paseo,
    feishu,
    cards: fakeCards,
    shell: fxShell,
    defaultCwd: "/tmp",
    shellPollMs: 5,
    idleFlushDelayMs: 60,
    timelineReadIntervalMs: 10,
  });
  return { session, paseo, feishu, storePath, shell: fxShell };
}

async function reopen(fx: Fixture): Promise<SessionController> {
  const paseo = fx.paseo;
  const feishu = fx.feishu;
  return createSession({
    ownerOpenId: OWNER,
    store: createFileStore(fx.storePath),
    paseo,
    feishu,
    cards: fakeCards,
    shell: fx.shell,
    defaultCwd: "/tmp",
    shellPollMs: 5,
    idleFlushDelayMs: 60,
    timelineReadIntervalMs: 10,
  });
}

// 先经过一次未绑定文本，拿到当前有效 picker 卡信息。
async function currentPicker(fx: Fixture): Promise<{ messageId: string; revision: number }> {
  await fx.session.handleText(text({ messageId: "m-picker", text: "hi" }));
  const st = await createFileStore(fx.storePath).load();
  const b = st.binding;
  if (!b?.pickerMessageId) throw new Error("no picker sent");
  return { messageId: b.pickerMessageId, revision: b.pickerRevision };
}

/** 第二层卡片的 id 与 revision 和第一层相同：卡片是就地更新的。 */
type Picker = { messageId: string; revision: number };

/**
 * 选择会话要走两层：先展开目标所在的 workspace，再点那条会话。
 * 这个 helper 把两步合起来，让各用例只关心「选了谁」。
 */
async function selectAction(
  fx: Fixture,
  picker: Picker,
  agentId: string,
): Promise<IncomingCardAction> {
  const workspaces = await fx.paseo.listWorkspaces();
  const holder = workspaces.find((w) => w.agents.some((a) => a.id === agentId));
  if (!holder) throw new Error(`no workspace holds ${agentId}`);
  // 展开前后各记一次写入数：展开自己会画一次卡，而用例关心的是「选会话」那一次。
  const before = fx.feishu.updates.length;
  const expanded = await fx.session.handleCardAction({
    messageId: picker.messageId,
    chatId: CHAT,
    action: { action: "select_workspace", workspaceId: holder.id, pickerRevision: picker.revision },
  });
  if (expanded.toast.type !== "loading") throw new Error(`expand failed: ${expanded.toast.content}`);
  // 层级落盘发生在画卡之后：等它，就等于等这次展开的卡片写入结束。
  await vi.waitFor(async () => {
    const level = (await createFileStore(fx.storePath).load()).binding?.pickerWorkspaceId ?? null;
    expect(level).toBe(holder.id);
  });
  // 展开是这次点击的第一步，不是用例关心的那一次更新：把它移出记录，
  // 后面的断言仍然可以按「选一次会话 = 一次卡片更新」来读。
  if (fx.feishu.updates.length > before) fx.feishu.updates.pop();
  return {
    messageId: picker.messageId,
    chatId: CHAT,
    action: { action: "select_agent", agentId, pickerRevision: picker.revision },
  };
}

describe("session: text routing (A01/A03/A10/A13)", () => {
  it("A01: unbound first text shows picker and is not forwarded", async () => {
    const fx = await setup([agent({ id: "a1" })]);
    await fx.session.handleText(text({ messageId: "m1", text: "继续检查背压" }));
    expect(fx.feishu.cards).toHaveLength(1);
    expect(fx.paseo.sends).toHaveLength(0);
    expect((fx.session.currentScope()?.agentId ?? null)).toBeNull();
    const st = await createFileStore(fx.storePath).load();
    expect(st.binding?.pickerRevision).toBe(1);
    expect(st.binding?.pickerMessageId).toBe("picker-1");
    expect(st.binding?.agentId).toBeNull();
  });

  it("A03: bound text forwards original text to the bound agent id", async () => {
    const fx = await setup([agent({ id: "a1" }), agent({ id: "a2" })]);
    const picker = await currentPicker(fx);
    const res = await fx.session.handleCardAction(await selectAction(fx, picker, "a1"));
    expect(res.toast.type).toBe("loading");
    await vi.waitFor(() => expect((fx.session.currentScope()?.agentId ?? null)).toBe("a1"));
    await fx.session.idle();
    // fake 里没有 create 方法：绑定前后 agent 数量不变是结构保证，这里断言无 send 外调用。
    expect(fx.paseo.agents.size).toBe(2);

    await fx.session.handleText(text({ messageId: "m2", text: "继续检查 KCP 背压处理" }));
    expect(fx.paseo.sends).toHaveLength(1);
    expect(fx.paseo.sends[0]).toMatchObject({ agentId: "a1", text: "继续检查 KCP 背压处理" });
    expect(fx.feishu.texts.at(-1)?.text).toContain("Paseo 已受理（非任务完成）");
  });

  it("sends to the snapshot agent even if binding changes mid-send", async () => {
    const fx = await setup([agent({ id: "a1" }), agent({ id: "a2" })]);
    const picker = await currentPicker(fx);
    await fx.session.handleCardAction(await selectAction(fx, picker, "a1"));
    await vi.waitFor(() => expect((fx.session.currentScope()?.agentId ?? null)).toBe("a1"));
    await fx.session.idle();

    let release!: (v: SendResult) => void;
    fx.paseo.sendBehavior = () => new Promise<SendResult>((res) => void (release = res));
    const inFlight = fx.session.handleText(text({ messageId: "m3", text: "snapshot me" }));
    await vi.waitFor(() => expect(fx.paseo.sends).toHaveLength(1));
    // 发送在途时切换绑定：用 /sessions 拿新卡（命令路径，不产生新的 send）。
    await fx.session.handleText(text({ messageId: "m-picker2", text: "/sessions" }));
    const st = await createFileStore(fx.storePath).load();
    const cur = { messageId: st.binding?.pickerMessageId ?? "", revision: st.binding?.pickerRevision ?? 0 };
    await fx.session.handleCardAction(await selectAction(fx, cur, "a2"));
    await vi.waitFor(() => expect((fx.session.currentScope()?.agentId ?? null)).toBe("a2"));
    release({ ok: true });
    await inFlight;
    expect(fx.paseo.sends[0]).toMatchObject({ agentId: "a1", text: "snapshot me" });
  });

  it("A10: text during SWITCHING is rejected and never sent", async () => {
    const fx = await setup([agent({ id: "a1" }), agent({ id: "a2" })]);
    const picker = await currentPicker(fx);
    let release!: (v: AgentSummary | null) => void;
    fx.paseo.refreshBehavior = () => new Promise<AgentSummary | null>((res) => void (release = res));
    const res = await fx.session.handleCardAction(await selectAction(fx, picker, "a2"));
    expect(res.toast.type).toBe("loading");
    await vi.waitFor(() => expect(fx.paseo.refreshCalls).toHaveLength(1));

    await fx.session.handleText(text({ messageId: "m-sw", text: "别发出去" }));
    expect(fx.paseo.sends).toHaveLength(0);
    expect(fx.feishu.texts.at(-1)?.text).toContain("请切换后重发");

    release(agent({ id: "a2" }));
    await vi.waitFor(() => expect((fx.session.currentScope()?.agentId ?? null)).toBe("a2"));
  });

  it("redelivered messages that were consumed while unbound/switching/command never reach the agent after binding", async () => {
    const fx = await setup([agent({ id: "a1" })]);
    // 未绑定时的首条消息、命令，都不转发。
    await fx.session.handleText(text({ messageId: "m-first", text: "不该发出去" }));
    await fx.session.handleText(text({ messageId: "m-cmd", text: "/status" }));
    const picker = await currentPicker(fx);
    await fx.session.handleCardAction(await selectAction(fx, picker, "a1"));
    await vi.waitFor(() => expect((fx.session.currentScope()?.agentId ?? null)).toBe("a1"));

    // 飞书重投同一批 messageId。
    await fx.session.handleText(text({ messageId: "m-first", text: "不该发出去" }));
    await fx.session.handleText(text({ messageId: "m-cmd", text: "/status" }));
    expect(fx.paseo.sends).toHaveLength(0);

    // 重启后同样不穿透。
    const again = await reopen(fx);
    await again.handleText(text({ messageId: "m-first", text: "不该发出去" }));
    expect(fx.paseo.sends).toHaveLength(0);
  });

  it("A13: duplicate messageId never re-sends", async () => {
    const fx = await setup([agent({ id: "a1" })]);
    const picker = await currentPicker(fx);
    await fx.session.handleCardAction(await selectAction(fx, picker, "a1"));
    await vi.waitFor(() => expect((fx.session.currentScope()?.agentId ?? null)).toBe("a1"));
    const m = text({ messageId: "m-dup", text: "once" });
    await fx.session.handleText(m);
    await fx.session.handleText(m);
    await fx.session.handleText(m);
    expect(fx.paseo.sends).toHaveLength(1);
  });

  it("/sessions sends a fresh picker; /status reports binding without full ids", async () => {
    const fx = await setup([agent({ id: "a1" })]);
    await fx.session.handleText(text({ messageId: "c1", text: " /sessions " }));
    expect(fx.feishu.cards).toHaveLength(1);
    await fx.session.handleText(text({ messageId: "c2", text: "/status" }));
    expect(fx.feishu.texts.at(-1)?.text).toContain("未绑定");
    const picker = await currentPicker(fx);
    await fx.session.handleCardAction(await selectAction(fx, picker, "a1"));
    await vi.waitFor(() => expect((fx.session.currentScope()?.agentId ?? null)).toBe("a1"));
    await fx.session.handleText(text({ messageId: "c3", text: "/status" }));
    const statusCard = fx.feishu.cards.at(-1)!.card;
    expect(statusCard.kind).toBe("current");
    expect(statusCard.agent).toMatchObject({ title: "title-a1", cwdLabel: "proj", status: "idle" });
    expect(statusCard).not.toHaveProperty("bindingRevision");
  });


});

describe("session: switching (A02/A04/A08/A09/A15)", () => {
  it("A02/A04: running agent binds in place, card updated, no prompt sent", async () => {
    const fx = await setup([agent({ id: "relay", status: "running", title: "KVMux · Relay 审阅" })]);
    const picker = await currentPicker(fx);
    const revBefore = (await createFileStore(fx.storePath).load()).binding?.bindingRevision ?? 0;
    await fx.session.handleCardAction(await selectAction(fx, picker, "relay"));
    // updateCard 发生在落盘之后，等它即等切换完全持久化。
    await vi.waitFor(() => expect(fx.feishu.updates).toHaveLength(1));
    expect((fx.session.currentScope()?.agentId ?? null)).toBe("relay");
    const st = await createFileStore(fx.storePath).load();
    expect((st.binding?.bindingRevision ?? 0)).toBe(revBefore + 1);
    expect(fx.feishu.updates).toHaveLength(1);
    expect(fx.feishu.updates[0]?.messageId).toBe(picker.messageId);
    expect(fx.paseo.sends).toHaveLength(0);
    expect((fx.session.currentScope()?.chatId ?? null)).toBe(CHAT);
  });

  it("A08: repeat click on the bound agent is idempotent with zero side effects", async () => {
    const fx = await setup([agent({ id: "a1" })]);
    const picker = await currentPicker(fx);
    await fx.session.handleCardAction(await selectAction(fx, picker, "a1"));
    await vi.waitFor(() => expect(fx.feishu.updates).toHaveLength(1));
    const rev = (await createFileStore(fx.storePath).load()).binding?.bindingRevision;
    const updatesBefore = fx.feishu.updates.length;
    const refreshBefore = fx.paseo.refreshCalls.length;

    // 注意：成功后 revision 已 +1，卡片值里还是旧 revision；用“当前有效”值重放等价点击。
    const st = await createFileStore(fx.storePath).load();
    const res = await fx.session.handleCardAction({
      messageId: st.binding?.pickerMessageId ?? "",
      chatId: CHAT,
      action: { action: "select_agent", agentId: "a1", pickerRevision: st.binding?.pickerRevision ?? 0 },
    });
    expect(res.toast.type).toBe("info");
    expect(fx.paseo.refreshCalls).toHaveLength(refreshBefore);
    expect(fx.feishu.updates).toHaveLength(updatesBefore);
    expect(fx.paseo.sends).toHaveLength(0);
    expect((await createFileStore(fx.storePath).load()).binding?.bindingRevision).toBe(rev);
  });

  it("A09: stale pickerRevision is rejected without changing binding", async () => {
    const fx = await setup([agent({ id: "a1" }), agent({ id: "a2" })]);
    const picker = await currentPicker(fx);
    await fx.session.handleCardAction(await selectAction(fx, picker, "a1"));
    await vi.waitFor(() => expect((fx.session.currentScope()?.agentId ?? null)).toBe("a1"));
    // 旧卡片（旧 revision + 旧 messageId）再次点击：第一层展开就该被拒。
    const res = await fx.session.handleCardAction({
      messageId: picker.messageId,
      chatId: CHAT,
      action: { action: "select_workspace", workspaceId: "w", pickerRevision: picker.revision },
    });
    expect(res.toast.content).toContain("卡片已过期");
    expect((fx.session.currentScope()?.agentId ?? null)).toBe("a1");
    expect(fx.paseo.refreshCalls).toHaveLength(1);
  });

  it("rapid double clicks only trigger one verification", async () => {
    const fx = await setup([agent({ id: "a1" }), agent({ id: "a2" })]);
    const picker = await currentPicker(fx);
    let release!: (v: AgentSummary | null) => void;
    fx.paseo.refreshBehavior = () => new Promise<AgentSummary | null>((res) => void (release = res));
    const r1 = await fx.session.handleCardAction(await selectAction(fx, picker, "a2"));
    const r2 = await fx.session.handleCardAction(await selectAction(fx, picker, "a2"));
    expect(r1.toast.type).toBe("loading");
    expect(r2.toast.type).toBe("loading");
    await vi.waitFor(() => expect(fx.paseo.refreshCalls).toHaveLength(1));
    expect(fx.paseo.refreshCalls).toHaveLength(1);
    release(agent({ id: "a2" }));
    await vi.waitFor(() => expect((fx.session.currentScope()?.agentId ?? null)).toBe("a2"));
  });

  it("A15: empty list shows offline-capable picker; archived cannot bind; closed can", async () => {
    const fx = await setup([]);
    await fx.session.handleText(text({ messageId: "m-empty", text: "hi" }));
    const pickerCard = fx.feishu.cards[0]?.card as unknown as {
      workspaces: WorkspaceSummary[];
      connected: boolean;
    };
    expect(pickerCard.workspaces).toHaveLength(0);
    expect(pickerCard.connected).toBe(true);

    const fx2 = await setup([
      agent({ id: "gone", archived: true }),
      agent({ id: "resumable", status: "closed" }),
    ]);
    const picker2 = await currentPicker(fx2);
    const bad = await fx2.session.handleCardAction(await selectAction(fx2, picker2, "gone"));
    expect(bad.toast.type).toBe("loading");
    await vi.waitFor(() => expect(fx2.feishu.texts.length).toBeGreaterThan(0));
    expect(fx2.feishu.texts.at(-1)?.text).toContain("未切换");
    expect((fx2.session.currentScope()?.agentId ?? null)).toBeNull();

    const ok = await fx2.session.handleCardAction(await selectAction(fx2, picker2, "resumable"));
    expect(ok.toast.type).toBe("loading");
    await vi.waitFor(() => expect((fx2.session.currentScope()?.agentId ?? null)).toBe("resumable"));
  });

  it("missing agent cannot bind and keeps prior binding", async () => {
    const fx = await setup([agent({ id: "a1" })]);
    const picker = await currentPicker(fx);
    await fx.session.handleCardAction(await selectAction(fx, picker, "a1"));
    await vi.waitFor(() => expect(fx.feishu.updates).toHaveLength(1));
    const st = await createFileStore(fx.storePath).load();
    const cur = {
      messageId: st.binding?.pickerMessageId ?? "",
      revision: st.binding?.pickerRevision ?? 0,
    };
    const res = await fx.session.handleCardAction({
      messageId: cur.messageId,
      chatId: CHAT,
      action: { action: "select_agent", agentId: "nope", pickerRevision: cur.revision },
    });
    expect(res.toast.type).toBe("loading");
    await vi.waitFor(() => expect(fx.feishu.texts.length).toBeGreaterThan(0));
    expect(fx.feishu.texts.at(-1)?.text).toContain("未切换");
    expect((fx.session.currentScope()?.agentId ?? null)).toBe("a1");
  });

  it("updateCard failure does not roll back a saved binding", async () => {
    const fx = await setup([agent({ id: "a1" })]);
    const picker = await currentPicker(fx);
    const action = await selectAction(fx, picker, "a1");
    fx.feishu.failUpdate = true;
    await fx.session.handleCardAction(action);
    await vi.waitFor(() => expect((fx.session.currentScope()?.agentId ?? null)).toBe("a1"));
    // updateCard 失败后的文字确认发生在落盘之后，等它即等绑定已持久化。
    await vi.waitFor(() => expect(fx.feishu.texts.length).toBeGreaterThan(0));
    const st = await createFileStore(fx.storePath).load();
    expect(st.binding?.agentId).toBe("a1");
    // 只发文字确认，不回滚。
    expect(fx.feishu.texts.at(-1)?.text).toContain("卡片更新失败");
  });

  it("refresh returns before listWorkspaces settles so the card callback is not held", async () => {
    const fx = await setup([agent({ id: "a1" })]);
    const picker = await currentPicker(fx);
    const real = fx.paseo.listWorkspaces.bind(fx.paseo);
    let release!: (workspaces: WorkspaceSummary[]) => void;
    fx.paseo.listWorkspaces = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    const pending = fx.session.handleCardAction({
      messageId: picker.messageId,
      chatId: CHAT,
      action: { action: "refresh_agents", pickerRevision: picker.revision },
    });
    const raced = await Promise.race([
      pending.then((res) => res.toast.type),
      new Promise((resolve) => setTimeout(() => resolve("held"), 200)),
    ]);
    expect(raced).toBe("loading");
    fx.paseo.listWorkspaces = real;
    release(await real());
    await pending;
  });

  it("a slow refresh cannot paint the picker over a selection that already landed", async () => {
    const fx = await setup([agent({ id: "a1", title: "Relay" })]);
    const picker = await currentPicker(fx);
    const real = fx.paseo.listWorkspaces.bind(fx.paseo);
    let release!: (workspaces: WorkspaceSummary[]) => void;
    fx.paseo.listWorkspaces = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    const pending = fx.session.handleCardAction({
      messageId: picker.messageId,
      chatId: CHAT,
      action: { action: "refresh_agents", pickerRevision: picker.revision },
    });
    expect((await pending).toast.type).toBe("loading");
    await vi.waitFor(() => expect(typeof release).toBe("function"));
    fx.paseo.listWorkspaces = real;
    await fx.session.handleCardAction(await selectAction(fx, picker, "a1"));
    await vi.waitFor(() => expect((fx.session.currentScope()?.agentId ?? null)).toBe("a1"));
    await vi.waitFor(() =>
      expect((fx.feishu.updates.at(-1)?.card as { kind: string }).kind).toBe("current"),
    );
    release(await real());
    await new Promise((r) => setTimeout(r, 30));
    expect((fx.feishu.updates.at(-1)?.card as { kind: string }).kind).toBe("current");
  });

  it("refresh re-lists fresh and updates the card; offline card when disconnected", async () => {
    const fx = await setup([agent({ id: "a1" })]);
    const picker = await currentPicker(fx);
    fx.paseo.agents.set("a2", agent({ id: "a2" }));
    const res = await fx.session.handleCardAction({
      messageId: picker.messageId,
      chatId: CHAT,
      action: { action: "refresh_agents", pickerRevision: picker.revision },
    });
    expect(res.toast.type).toBe("loading");
    await vi.waitFor(() => expect(fx.feishu.updates.length).toBeGreaterThan(0));
    expect(fx.paseo.listCalls).toBeGreaterThan(0);
    const card = fx.feishu.updates.at(-1)?.card as unknown as { workspaces: WorkspaceSummary[] };
    const ids = card.workspaces.flatMap((w) => w.agents.map((a) => a.id));
    expect(ids).toContain("a2");

    fx.paseo.ready = false;
    const off = await fx.session.handleCardAction({
      messageId: picker.messageId,
      chatId: CHAT,
      action: { action: "refresh_agents", pickerRevision: picker.revision },
    });
    expect(off.toast.type).toBe("loading");
    await vi.waitFor(() =>
      expect(
        (fx.feishu.updates.at(-1)?.card as unknown as { connected: boolean }).connected,
      ).toBe(false),
    );
    const offCard = fx.feishu.updates.at(-1)?.card as unknown as { connected: boolean };
    expect(offCard.connected).toBe(false);
  });
});

describe("session: send outcomes + readiness", () => {
  it("unknown send result is recorded once, never retried", async () => {
    const fx = await setup([agent({ id: "a1" })]);
    const picker = await currentPicker(fx);
    await fx.session.handleCardAction(await selectAction(fx, picker, "a1"));
    await vi.waitFor(() => expect((fx.session.currentScope()?.agentId ?? null)).toBe("a1"));
    await fx.session.idle();
    fx.paseo.sendQueue.push({ ok: false, reason: "unknown" });
    await fx.session.handleText(text({ messageId: "m-u", text: "risky" }));
    expect(fx.paseo.sends).toHaveLength(1);
    expect(fx.feishu.texts.at(-1)?.text).toContain("发送结果不确定");
    const st = await createFileStore(fx.storePath).load();
    expect(st.deliveries["m-u"]?.state).toBe("unknown");
    // 同一 messageId 重放也不重发。
    await fx.session.handleText(text({ messageId: "m-u", text: "risky" }));
    expect(fx.paseo.sends).toHaveLength(1);
  });

  it("not_found / archived / rejected map to rejected with reselect guidance", async () => {
    const fx = await setup([agent({ id: "a1" })]);
    const picker = await currentPicker(fx);
    await fx.session.handleCardAction(await selectAction(fx, picker, "a1"));
    await vi.waitFor(() => expect((fx.session.currentScope()?.agentId ?? null)).toBe("a1"));
    await fx.session.idle();
    fx.paseo.sendQueue.push({ ok: false, reason: "archived" });
    await fx.session.handleText(text({ messageId: "m-a", text: "x" }));
    expect(fx.feishu.texts.at(-1)?.text).toContain("重新选择");
    fx.paseo.sendQueue.push({ ok: false, reason: "rejected" });
    await fx.session.handleText(text({ messageId: "m-r", text: "y" }));
    expect(fx.feishu.texts.at(-1)?.text).toContain("拒绝");
    const st = await createFileStore(fx.storePath).load();
    expect(st.deliveries["m-a"]?.state).toBe("rejected");
  });

  it("not-ready paseo rejects text without queueing", async () => {
    const fx = await setup([agent({ id: "a1" })]);
    const picker = await currentPicker(fx);
    await fx.session.handleCardAction(await selectAction(fx, picker, "a1"));
    await vi.waitFor(() => expect((fx.session.currentScope()?.agentId ?? null)).toBe("a1"));
    await fx.session.idle();
    fx.paseo.ready = false;
    await fx.session.handleText(text({ messageId: "m-off", text: "queued?" }));
    expect(fx.paseo.sends).toHaveLength(0);
    expect(fx.feishu.texts.at(-1)?.text).toContain("Paseo 未连接，消息未发送");
    const st = await createFileStore(fx.storePath).load();
    expect(st.deliveries["m-off"]?.state).toBe("rejected");
    // 恢复后新消息可发，旧消息不补发。
    fx.paseo.ready = true;
    await fx.session.idle();
    await fx.session.handleText(text({ messageId: "m-on", text: "fresh" }));
    expect(fx.paseo.sends.map((s) => s.text)).toEqual(["fresh"]);
  });
});

describe("session: permissions, questions, busy gating & archive (A07)", () => {
  const perm: PendingPermission = {
    requestId: "req-1",
    agentId: "a1",
    kind: "tool",
    title: "run tests",
    summary: "npm test",
    actions: [
      { id: "allow", label: "允许本次", behavior: "allow", variant: "primary", synthetic: true },
      { id: "deny", label: "拒绝", behavior: "deny", variant: "secondary", intent: "dismiss", synthetic: true },
    ],
    mappable: true,
  };

  async function boundAgent(id = "a1", extras: AgentSummary[] = []): Promise<Fixture> {
    const fx = await setup([agent({ id }), ...extras]);
    const picker = await currentPicker(fx);
    const updatesBefore = fx.feishu.updates.length;
    await fx.session.handleCardAction(await selectAction(fx, picker, id));
    await vi.waitFor(() => expect(fx.feishu.updates.length).toBeGreaterThan(updatesBefore));
    await vi.waitFor(() => expect((fx.session.currentScope()?.agentId ?? null)).toBe(id));
    await fx.session.idle();
    return fx;
  }

  async function emitRequest(
    fx: Fixture,
    request: PendingPermission = perm,
    agentTitle = "会话A",
  ): Promise<{ card: Record<string, unknown>; messageId: string }> {
    const list = fx.paseo.pendings.get(request.agentId) ?? [];
    if (request.mappable && !list.some((p) => p.requestId === request.requestId)) {
      fx.paseo.pendings.set(request.agentId, [...list, request]);
    }
    const before = fx.feishu.cards.length;
    fx.session.onPermissionRequested(request.agentId, agentTitle, request);
    await vi.waitFor(() => expect(fx.feishu.cards.length).toBe(before + 1));
    await fx.session.idle();
    return {
      card: fx.feishu.cards.at(-1)!.card as Record<string, unknown>,
      messageId: `picker-${fx.feishu.seq}`,
    };
  }

  function permActionToken(card: Record<string, unknown>, actionId: string): string {
    const actions = card["actions"] as Array<{ action: { id: string }; token: string }>;
    const found = actions.find((a) => a.action.id === actionId);
    if (!found) throw new Error(`missing action token for ${actionId}`);
    return found.token;
  }

  it("happy path: tool approve responds with synthetic allow, marks card resolved, second click is a no-op", async () => {
    const fx = await boundAgent();
    const { card, messageId } = await emitRequest(fx, perm, "Codex");
    const allowToken = permActionToken(card, "allow");
    const updatesBefore = fx.feishu.updates.length;

    const res = await fx.session.handleCardAction({
      messageId,
      chatId: CHAT,
      action: { action: "permission_action", t: allowToken },
    });
    expect(res.toast.type).toBe("loading");
    await vi.waitFor(() => expect(fx.paseo.responds).toHaveLength(1));
    expect(fx.paseo.responds[0]?.response).toEqual({ behavior: "allow" });
    await vi.waitFor(() => expect(fx.feishu.updates.length).toBeGreaterThan(updatesBefore));
    expect(fx.feishu.updates.at(-1)?.card).toMatchObject({
      kind: "resolved",
      agentTitle: "Codex",
      outcome: "allow",
    });

    const again = await fx.session.handleCardAction({
      messageId,
      chatId: CHAT,
      action: { action: "permission_action", t: allowToken },
    });
    expect(again.toast.content).toContain("该请求已处理");
    expect(fx.paseo.responds).toHaveLength(1);
    const st = await createFileStore(fx.storePath).load();
    expect(st.decidedPermissions["req-1"]?.decision).toBe("allow");
  });

  it("in-flight approve blocks an opposite deny click: daemon sees exactly one decision", async () => {
    const fx = await boundAgent();
    const { card, messageId } = await emitRequest(fx);
    const allowToken = permActionToken(card, "allow");
    const denyToken = permActionToken(card, "deny");

    let open!: () => void;
    fx.paseo.respondGate = new Promise<void>((r) => void (open = r));
    const first = await fx.session.handleCardAction({
      messageId,
      chatId: CHAT,
      action: { action: "permission_action", t: allowToken },
    });
    expect(first.toast.type).toBe("loading");
    await vi.waitFor(() => expect(fx.paseo.responds).toHaveLength(1));

    const second = await fx.session.handleCardAction({
      messageId,
      chatId: CHAT,
      action: { action: "permission_action", t: denyToken },
    });
    expect(second.toast.content).toContain("处理");
    expect(fx.paseo.responds).toHaveLength(1);

    open();
    await vi.waitFor(() => expect(fx.feishu.updates.length).toBeGreaterThan(0));
    expect(fx.paseo.responds).toHaveLength(1);
    expect(fx.paseo.responds[0]?.decision).toBe("allow");
  });

  it("a resolved hook arriving during a local submission does not relabel it as handled elsewhere", async () => {
    const fx = await boundAgent();
    const { card, messageId } = await emitRequest(fx);
    const allowToken = permActionToken(card, "allow");
    const updatesBefore = fx.feishu.updates.length;

    let open!: () => void;
    fx.paseo.respondGate = new Promise<void>((r) => void (open = r));
    await fx.session.handleCardAction({
      messageId,
      chatId: CHAT,
      action: { action: "permission_action", t: allowToken },
    });
    await vi.waitFor(() => expect(fx.paseo.responds).toHaveLength(1));

    fx.session.onPermissionResolved("a1", "会话A", "req-1");
    await new Promise((r) => setTimeout(r, 15));
    const stMid = await createFileStore(fx.storePath).load();
    expect(stMid.decidedPermissions["req-1"]).toBeUndefined();

    open();
    await vi.waitFor(() => expect(fx.feishu.updates.length).toBeGreaterThan(updatesBefore));
    await vi.waitFor(async () => {
      const st = await createFileStore(fx.storePath).load();
      expect(st.decidedPermissions["req-1"]?.decision).toBe("allow");
    });
  });

  it("in-flight local allow does not mislabel card as allowed when desktop deny resolution arrives", async () => {
    const fx = await boundAgent();
    const { card, messageId } = await emitRequest(fx);
    const allowToken = permActionToken(card, "allow");
    const updatesBefore = fx.feishu.updates.length;

    let open!: () => void;
    fx.paseo.respondGate = new Promise<void>((r) => void (open = r));
    await fx.session.handleCardAction({
      messageId,
      chatId: CHAT,
      action: { action: "permission_action", t: allowToken },
    });
    await vi.waitFor(() => expect(fx.paseo.responds).toHaveLength(1));

    // 在途期间桌面端抢先拒绝：event.resolution 明确为 deny
    fx.session.onPermissionResolved("a1", "会话A", "req-1", {
      behavior: "deny",
      message: "Denied on desktop",
    });

    open();
    await vi.waitFor(() => expect(fx.feishu.updates.length).toBeGreaterThan(updatesBefore));
    const finalCard = fx.feishu.updates.at(-1)?.card as { outcome?: string };
    expect(finalCard.outcome).toBe("resolved_elsewhere");
    const st = await createFileStore(fx.storePath).load();
    expect(st.decidedPermissions["req-1"]?.decision).toBe("resolved_elsewhere");
  });

  it.each(["failed_return", "throw"] as const)(
    "in-flight respondToPermission %s settles request as unconfirmed instead of guessing when permission_resolved arrived during flight",
    async (mode) => {
      const fx = await boundAgent();
      const { card, messageId } = await emitRequest(fx);
      const allowToken = permActionToken(card, "allow");
      await fx.session.handleText(text({ messageId: "q-inflight-4b", text: "请求完成后继续" }));
      expect(fx.paseo.sends).toHaveLength(0);

      let open!: () => void;
      fx.paseo.respondGate = new Promise<void>((r) => void (open = r));
      if (mode === "throw") {
        const origRespond = fx.paseo.respondToPermission.bind(fx.paseo);
        fx.paseo.respondToPermission = async (aid, rid, resp) => {
          await origRespond(aid, rid, resp);
          throw new Error("refresh timeout after daemon already resolved");
        };
      } else {
        fx.paseo.respondResult = { ok: false, reason: "failed" };
      }

      await fx.session.handleCardAction({
        messageId,
        chatId: CHAT,
        action: { action: "permission_action", t: allowToken },
      });
      await vi.waitFor(() => expect(fx.paseo.responds).toHaveLength(1));

      fx.paseo.pendings.set("a1", []);
      fx.session.onPermissionResolved("a1", "会话A", "req-1", {
        behavior: "allow",
      });
      open();

      await vi.waitFor(async () => {
        const st = await createFileStore(fx.storePath).load();
        expect(st.decidedPermissions["req-1"]?.decision).toBe("unconfirmed");
      });
      // 不能卡在 open 永久判忙；延迟窗口确认空闲后应能出队
      await vi.waitFor(() => expect(fx.paseo.sends).toHaveLength(1));
      expect(fx.paseo.sends[0]?.text).toBe("请求完成后继续");
      // 卡片应落中性终态 unconfirmed 而非错猜允许/拒绝
      const lastCard = fx.feishu.updates.at(-1)?.card as { kind?: string; outcome?: string; detail?: string };
      expect(lastCard.kind).toBe("resolved");
      expect(lastCard.outcome).toBe("unconfirmed");
      expect(lastCard.detail).toContain("结果待核对");
    },
  );

  it("a failed respond releases the slot, rotates tokens, and allows retry with the new token", async () => {
    const fx = await boundAgent();
    const { card, messageId } = await emitRequest(fx);
    const allowToken = permActionToken(card, "allow");
    const updatesBefore = fx.feishu.updates.length;

    fx.paseo.respondResult = { ok: false, reason: "failed" };
    await fx.session.handleCardAction({
      messageId,
      chatId: CHAT,
      action: { action: "permission_action", t: allowToken },
    });
    await vi.waitFor(() => expect(fx.paseo.responds).toHaveLength(1));
    await vi.waitFor(() => expect(fx.feishu.updates.length).toBe(updatesBefore + 1));
    await vi.waitFor(() => expect(fx.feishu.texts.at(-1)?.text).toContain("审批未成功"));

    const rotatedAllowToken = permActionToken(fx.feishu.updates.at(-1)!.card as Record<string, unknown>, "allow");
    expect(rotatedAllowToken).not.toBe(allowToken);

    const stale = await fx.session.handleCardAction({
      messageId,
      chatId: CHAT,
      action: { action: "permission_action", t: allowToken },
    });
    expect(stale.toast.content).toContain("请求已更新");

    fx.paseo.respondResult = { ok: true };
    const retry = await fx.session.handleCardAction({
      messageId,
      chatId: CHAT,
      action: { action: "permission_action", t: rotatedAllowToken },
    });
    expect(retry.toast.type).toBe("loading");
    await vi.waitFor(() => expect(fx.paseo.responds).toHaveLength(2));
  });

  it("A07: desktop pre-resolved request cannot be re-approved", async () => {
    const fx = await boundAgent();
    const { card, messageId } = await emitRequest(fx);
    const allowToken = permActionToken(card, "allow");

    fx.paseo.pendings.set("a1", []);
    const res = await fx.session.handleCardAction({
      messageId,
      chatId: CHAT,
      action: { action: "permission_action", t: allowToken },
    });
    expect(res.toast.type).toBe("loading");
    await vi.waitFor(() => expect(fx.feishu.texts.at(-1)?.text).toContain("该请求已处理"));
    expect(fx.paseo.responds).toHaveLength(0);
    const st = await createFileStore(fx.storePath).load();
    expect(st.decidedPermissions["req-1"]?.decision).toBe("resolved_elsewhere");
  });

  it("supports 3+ action tool/plan/mode requests passing selectedActionId", async () => {
    const fx = await boundAgent();
    const planReq: PendingPermission = {
      requestId: "req-plan",
      agentId: "a1",
      kind: "plan",
      title: "ExitPlanMode",
      summary: "Plan ready",
      planText: "Step 1",
      actions: [
        { id: "implement", label: "Implement", behavior: "allow", variant: "primary" },
        { id: "implement_resume", label: "Implement & resume", behavior: "allow" },
        { id: "reject", label: "Reject", behavior: "deny" },
      ],
      mappable: true,
    };
    const { card, messageId } = await emitRequest(fx, planReq, "Planner");
    const resumeToken = permActionToken(card, "implement_resume");
    await fx.session.handleCardAction({
      messageId,
      chatId: CHAT,
      action: { action: "permission_action", t: resumeToken },
    });
    await vi.waitFor(() => expect(fx.paseo.responds).toHaveLength(1));
    expect(fx.paseo.responds[0]?.response).toEqual({
      behavior: "allow",
      selectedActionId: "implement_resume",
    });

    const modeReq: PendingPermission = {
      requestId: "req-mode",
      agentId: "a1",
      kind: "mode",
      title: "Switch mode",
      summary: "Switch to code",
      actions: [
        { id: "code", label: "Code", behavior: "allow" },
        { id: "stay", label: "Stay", behavior: "deny" },
      ],
      mappable: true,
    };
    const modeRes = await emitRequest(fx, modeReq, "ACP");
    const stayToken = permActionToken(modeRes.card, "stay");
    await fx.session.handleCardAction({
      messageId: modeRes.messageId,
      chatId: CHAT,
      action: { action: "permission_action", t: stayToken },
    });
    await vi.waitFor(() => expect(fx.paseo.responds).toHaveLength(2));
    expect(fx.paseo.responds[1]?.response).toEqual({
      behavior: "deny",
      selectedActionId: "stay",
      message: "Denied by user",
    });
  });

  it("handles single-select question button, allowOther custom form + validation retry token rotation, multi-select, free-text & dismiss", async () => {
    const fx = await boundAgent();

    // 1. 单题单选 + allowOther：校验失败必须换发新 token 并 updateCard，旧 token 被拒
    const qOtherReq: PendingPermission = {
      requestId: "req-q-other",
      agentId: "a1",
      kind: "question",
      title: "Pick framework",
      summary: "Choose framework",
      rawInput: {
        questions: [{ question: "Framework?", header: "Framework", options: [{ label: "Vitest" }], allowOther: true }],
        trace: "orig",
      },
      questions: [
        {
          question: "Framework?",
          header: "Framework",
          options: [{ label: "Vitest" }],
          multiSelect: false,
          allowOther: true,
          allowEmpty: false,
        },
      ],
      mappable: true,
    };
    const q1 = await emitRequest(fx, qOtherReq, "QA");
    const oldSubmitToken = q1.card["submitToken"] as string;
    expect(oldSubmitToken).toMatch(/^[0-9a-f]{16}$/);

    // 空输入提交表单 -> 校验失败，换新 token 并刷新卡片
    const updatesBefore = fx.feishu.updates.length;
    const invalidRes = await fx.session.handleCardAction({
      messageId: q1.messageId,
      chatId: CHAT,
      action: { action: "question_submit", t: oldSubmitToken },
      formValue: { q0_txt: "   " },
    });
    expect(invalidRes.toast.type).toBe("warning");
    await vi.waitFor(() => expect(fx.feishu.updates).toHaveLength(updatesBefore + 1));
    const refreshed = fx.feishu.updates.at(-1)!.card as Record<string, unknown>;
    const newSubmitToken = refreshed["submitToken"] as string;
    expect(newSubmitToken).not.toBe(oldSubmitToken);
    expect(refreshed["validationError"]).toBeTruthy();

    // 点击旧 token 被拒绝
    const staleClick = await fx.session.handleCardAction({
      messageId: q1.messageId,
      chatId: CHAT,
      action: { action: "question_submit", t: oldSubmitToken },
      formValue: { q0_txt: "Mocha" },
    });
    expect(staleClick.toast.content).toContain("请求已更新");

    // 用新 token 提交自定义回答成功
    const okCustom = await fx.session.handleCardAction({
      messageId: q1.messageId,
      chatId: CHAT,
      action: { action: "question_submit", t: newSubmitToken },
      formValue: { q0_txt: "Mocha" },
    });
    expect(okCustom.toast.type).toBe("loading");
    await vi.waitFor(() => expect(fx.paseo.responds).toHaveLength(1));
    expect(fx.paseo.responds[0]?.response).toEqual({
      behavior: "allow",
      updatedInput: {
        questions: qOtherReq.rawInput!["questions"],
        trace: "orig",
        answers: { Framework: "Mocha" },
      },
    });
    await vi.waitFor(async () => {
      const st1 = await createFileStore(fx.storePath).load();
      expect(st1.decidedPermissions["req-q-other"]?.decision).toBe("answered");
    });

    // 2. 多题表单提交（多选 + 自由文本）
    const qFormReq: PendingPermission = {
      requestId: "req-q-multi",
      agentId: "a1",
      kind: "question",
      title: "Config",
      summary: "Config form",
      rawInput: { trace: 2 },
      questions: [
        {
          question: "Modules?",
          header: "Modules",
          options: [{ label: "Auth" }, { label: "Billing" }, { label: "Logs" }],
          multiSelect: true,
          allowOther: true,
          allowEmpty: false,
        },
        {
          question: "Notes?",
          header: "Notes",
          options: [],
          multiSelect: false,
          allowOther: false,
          allowEmpty: false,
        },
      ],
      mappable: true,
    };
    const q2 = await emitRequest(fx, qFormReq, "QA");
    await fx.session.handleCardAction({
      messageId: q2.messageId,
      chatId: CHAT,
      action: { action: "question_submit", t: q2.card["submitToken"] as string },
      formValue: { q0_sel: ["0", "2"], q0_txt: "Metrics", q1_txt: "Ship fast" },
    });
    await vi.waitFor(() => expect(fx.paseo.responds).toHaveLength(2));
    expect(fx.paseo.responds[1]?.response).toEqual({
      behavior: "allow",
      updatedInput: {
        trace: 2,
        answers: { Modules: "Auth, Logs, Metrics", Notes: "Ship fast" },
      },
    });

    // 3. 单选一键按钮
    const qBtnReq: PendingPermission = {
      requestId: "req-q-btn",
      agentId: "a1",
      kind: "question",
      title: "Pick",
      summary: "Pick one",
      questions: [
        {
          question: "DB?",
          header: "Database",
          options: [{ label: "Postgres" }, { label: "SQLite" }],
          multiSelect: false,
          allowOther: false,
          allowEmpty: false,
        },
      ],
      mappable: true,
    };
    const q3 = await emitRequest(fx, qBtnReq, "QA");
    const optTokens = q3.card["optionTokens"] as string[];
    await fx.session.handleCardAction({
      messageId: q3.messageId,
      chatId: CHAT,
      action: { action: "question_option", t: optTokens[1]! },
    });
    await vi.waitFor(() => expect(fx.paseo.responds).toHaveLength(3));
    expect(fx.paseo.responds[2]?.response).toEqual({
      behavior: "allow",
      updatedInput: { answers: { Database: "SQLite" } },
    });

    // 4. allowEmpty 全为空选项时点跳过发送空答案 allow；否则发 deny
    const qEmptyReq: PendingPermission = {
      requestId: "req-q-empty",
      agentId: "a1",
      kind: "question",
      title: "Optional",
      summary: "Optional notes",
      questions: [
        {
          question: "Extra?",
          header: "Extra",
          options: [],
          multiSelect: false,
          allowOther: false,
          allowEmpty: true,
        },
      ],
      mappable: true,
    };
    const q4 = await emitRequest(fx, qEmptyReq, "QA");
    await fx.session.handleCardAction({
      messageId: q4.messageId,
      chatId: CHAT,
      action: { action: "question_dismiss", t: q4.card["dismissToken"] as string },
    });
    await vi.waitFor(() => expect(fx.paseo.responds).toHaveLength(4));
    expect(fx.paseo.responds[3]?.response).toEqual({
      behavior: "allow",
      updatedInput: { answers: { Extra: "" } },
    });
  });

  it("rejects group-forwarded card actions with chatId !== binding.chatId and expires open request cards on session switch", async () => {
    const fx = await boundAgent("a1", [agent({ id: "a2" })]);
    const { card, messageId } = await emitRequest(fx, perm, "会话A");
    const allowToken = permActionToken(card, "allow");

    // 群聊转发点击（chatId 不一致）被拒绝且无副作用
    const groupReq = await fx.session.handleCardAction({
      messageId,
      chatId: "oc_group_forwarded",
      action: { action: "permission_action", t: allowToken },
    });
    expect(groupReq.toast.type).toBe("error");
    expect(groupReq.toast.content).toContain("无操作权限");
    expect(fx.paseo.responds).toHaveLength(0);

    // 选择卡上的群聊点击也被拒绝
    await fx.session.handleText(text({ messageId: "m-pick-grp", text: "/sessions" }));
    const st = await createFileStore(fx.storePath).load();
    const grpPicker = await fx.session.handleCardAction({
      messageId: st.binding!.pickerMessageId!,
      chatId: "oc_group_forwarded",
      action: { action: "refresh_agents", pickerRevision: st.binding!.pickerRevision },
    });
    expect(grpPicker.toast.type).toBe("error");

    // 切换到 a2：a1 的未处理请求卡置过期，旧 token 点不动
    await fx.session.handleCardAction(
      await selectAction(
        fx,
        { messageId: st.binding!.pickerMessageId!, revision: st.binding!.pickerRevision },
        "a2",
      ),
    );
    await vi.waitFor(() => expect(fx.session.currentScope()?.agentId).toBe("a2"));
    await vi.waitFor(() =>
      expect(
        fx.feishu.updates.some(
          (u) =>
            u.messageId === messageId &&
            (u.card as { outcome?: string }).outcome === "expired",
        ),
      ).toBe(true),
    );

    const afterSwitch = await fx.session.handleCardAction({
      messageId,
      chatId: CHAT,
      action: { action: "permission_action", t: allowToken },
    });
    expect(afterSwitch.toast.content).toContain("过期");
  });

  it("treats open pending requests as busy: queues text, holds queue flush until resolved, and keeps native interrupt", async () => {
    const fx = await boundAgent("a1");
    // 轮次本身空闲，但有一个待处理审批（如 Codex plan approval / async question）
    const { card, messageId } = await emitRequest(fx, perm, "Codex");

    // queue 模式下应当排队，而不是直接发送导致 daemon clearPendingPermissions
    await fx.session.handleText(text({ messageId: "m-q-perm", text: "审批后执行这一句" }));
    expect(fx.paseo.sends).toHaveLength(0);
    expect(fx.feishu.texts.at(-1)?.text).toContain("已排队");

    // 回合结束通知在仍有未处理请求时也不得出队
    fx.session.onTurnEnded("a1", "Codex", "t-idle", { kind: "completed" });
    await fx.session.idle();
    expect(fx.paseo.sends).toHaveLength(0);

    // interrupt 模式下仍用 Paseo 原生 activeTurnBehavior: "interrupt"
    await fx.session.handleText(text({ messageId: "m-beh-int", text: "/behavior interrupt" }));
    await fx.session.handleText(text({ messageId: "m-int-now", text: "立即打断" }));
    expect(fx.paseo.sends[0]).toMatchObject({ agentId: "a1", text: "立即打断", behavior: "interrupt" });

    // 处理完最后一个待处理请求（tool 无 followUpWait），空闲确认后推进排队消息
    fx.paseo.sends.length = 0;
    await fx.session.handleCardAction({
      messageId,
      chatId: CHAT,
      action: { action: "permission_action", t: permActionToken(card, "allow") },
    });
    await vi.waitFor(() => expect(fx.paseo.sends).toHaveLength(1));
    expect(fx.paseo.sends[0]).toMatchObject({ agentId: "a1", text: "审批后执行这一句" });
  });

  it("queue advance keeps message at head without sending when Paseo precheck sees a newly arrived pending permission", async () => {
    const fx = await setup([agent({ id: "a1" })]);
    fx.paseo.initialPage = activeTurnPage();
    const picker = await currentPicker(fx);
    await fx.session.handleCardAction(await selectAction(fx, picker, "a1"));
    await vi.waitFor(() => expect(fx.feishu.cards.some((c) => c.card.kind === "reply")).toBe(true));
    await fx.session.idle();

    await fx.session.handleText(text({ messageId: "q-guard-1", text: "别替我拒审批" }));
    expect(fx.paseo.sends).toHaveLength(0);

    // 模拟 Paseo 侧在本地事件尚未到达时已刷新出新的 pendingPermissions（precheckAgent 拦截，绝不调用 dispatchSend）
    const textsBefore = fx.feishu.texts.length;
    fx.paseo.precheckBehavior = async (_id, options) => {
      if (options?.abortIfPendingPermissions) {
        return { ok: false, reason: "pending_permission" };
      }
      return { ok: true };
    };
    fx.session.onTurnEnded("a1", "会话", "t1", { kind: "completed" });
    await vi.waitFor(() => expect(fx.paseo.precheckCalls.length).toBeGreaterThanOrEqual(1));
    expect(fx.paseo.precheckCalls[0]?.options).toMatchObject({ abortIfPendingPermissions: true, requireIdle: true });
    expect(fx.paseo.sends).toHaveLength(0);

    const st = await createFileStore(fx.storePath).load();
    expect(st.queue["a1"]?.map((q) => q.text)).toEqual(["别替我拒审批"]);
    expect(fx.feishu.texts.slice(textsBefore).map((t) => t.text).join("\n")).not.toContain("排队消息发送失败");
  });

  it("concurrent flush triggers for the same agent send the head message only once", async () => {
    const fx = await setup([agent({ id: "a1" })]);
    fx.paseo.initialPage = activeTurnPage();
    const picker = await currentPicker(fx);
    await fx.session.handleCardAction(await selectAction(fx, picker, "a1"));
    await vi.waitFor(() => expect(fx.feishu.cards.some((c) => c.card.kind === "reply")).toBe(true));
    await fx.session.idle();

    await fx.session.handleText(text({ messageId: "q-mutex-1", text: "第一条" }));
    await fx.session.handleText(text({ messageId: "q-mutex-2", text: "第二条" }));

    let releaseFirst!: (r: SendResult) => void;
    let firstInFlight = true;
    fx.paseo.sendBehavior = async () => {
      if (firstInFlight) {
        firstInFlight = false;
        return new Promise<SendResult>((r) => void (releaseFirst = r));
      }
      return { ok: true };
    };

    fx.session.onTurnEnded("a1", "会话", "t1", { kind: "completed" });
    await vi.waitFor(() => expect(fx.paseo.sends).toHaveLength(1));
    // 第一条仍在途时再次投递完成/事件触发，writeSlot 互斥不得重发
    fx.session.onTurnEnded("a1", "会话", "t-dup", { kind: "completed" });
    await new Promise((r) => setTimeout(r, 20));
    expect(fx.paseo.sends).toHaveLength(1);

    // 模拟 Paseo 为第一条开启新回合 t2，确保第二条在其结束前不出队
    fx.paseo.timelineBehavior = async () => activeTurnPage("t2");
    fx.session.onTurnStarted("a1", "会话", "t2");
    releaseFirst({ ok: true });
    await vi.waitFor(async () => {
      const st = await createFileStore(fx.storePath).load();
      expect(st.queue["a1"]?.map((q) => q.text)).toEqual(["第二条"]);
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(fx.paseo.sends.map((s) => s.text)).toEqual(["第一条"]);

    // 若 precheck 因 pending_permission 阻塞后恢复，应在下一轮通知时正常推完第二条
    fx.paseo.timelineBehavior = async () => timelinePage([]);
    fx.paseo.sends.length = 0;
    let phase: "blocked" | "clear" = "blocked";
    fx.paseo.precheckBehavior = async () => {
      if (phase === "blocked") {
        phase = "clear";
        return { ok: false, reason: "pending_permission" };
      }
      return { ok: true };
    };
    fx.session.onTurnEnded("a1", "会话", "t2", { kind: "completed" });
    await vi.waitFor(() => expect(fx.paseo.sends).toHaveLength(1));
    await vi.waitFor(async () => {
      const st = await createFileStore(fx.storePath).load();
      expect(st.queue["a1"]).toBeUndefined();
    });
  });

  it("permission/question resolution does not immediately flush queued messages ahead of followUpPrompt", async () => {
    const fx = await boundAgent("a1");
    const planReq: PendingPermission = {
      requestId: "req-plan-follow",
      agentId: "a1",
      kind: "plan",
      title: "ExitPlanMode",
      summary: "Plan ready",
      planText: "Step 1",
      actions: [
        { id: "implement", label: "Implement", behavior: "allow", variant: "primary" },
        { id: "reject", label: "Reject", behavior: "deny" },
      ],
      mappable: true,
    };
    const { card, messageId } = await emitRequest(fx, planReq, "Planner");
    await fx.session.handleText(text({ messageId: "q-follow-1", text: "计划做完后再做这个" }));
    expect(fx.paseo.sends).toHaveLength(0);

    await fx.session.handleCardAction({
      messageId,
      chatId: CHAT,
      action: { action: "permission_action", t: permActionToken(card, "implement") },
    });
    await vi.waitFor(() => expect(fx.paseo.responds).toHaveLength(1));
    // 刚处理完时 followUpPrompt 还没来得及 turn_started：绝对不能立即出队抢跑
    await vi.waitFor(() => expect(fx.feishu.updates.length).toBeGreaterThan(1));
    expect(fx.paseo.sends).toHaveLength(0);

    // followUpPrompt 开启了后续执行轮次：期间不应出队
    fx.paseo.timelineBehavior = async () => activeTurnPage("turn-follow");
    fx.paseo.emitTimeline("a1", { type: "turn_started", provider: "codex", turnId: "turn-follow" });
    await new Promise((r) => setTimeout(r, 120));
    expect(fx.paseo.sends).toHaveLength(0);

    // 等 followUpPrompt 轮次结束才发出排队消息
    fx.paseo.timelineBehavior = async () => timelinePage([]);
    fx.session.onTurnEnded("a1", "Planner", "turn-follow", { kind: "completed" });
    await vi.waitFor(() => expect(fx.paseo.sends).toHaveLength(1));
    expect(fx.paseo.sends[0]).toMatchObject({ agentId: "a1", text: "计划做完后再做这个" });

    // 让第一条确认已结束再测拒绝分支
    fx.session.onTurnEnded("a1", "Planner", "turn-after-follow", { kind: "completed" });
    await fx.session.idle();

    // 拒绝计划且空闲（无 followUpPrompt）：不应武装 followUpWait，应当立即推进队列
    const planRejectReq: PendingPermission = { ...planReq, requestId: "req-plan-deny" };
    const r2 = await emitRequest(fx, planRejectReq, "Planner");
    await fx.session.handleText(text({ messageId: "q-follow-2", text: "拒绝后推进我" }));
    fx.paseo.sends.length = 0;
    await fx.session.handleCardAction({
      messageId: r2.messageId,
      chatId: CHAT,
      action: { action: "permission_action", t: permActionToken(r2.card, "reject") },
    });
    await vi.waitFor(() => expect(fx.paseo.responds).toHaveLength(2));
    await vi.waitFor(() => expect(fx.paseo.sends).toHaveLength(1));
    expect(fx.paseo.sends[0]).toMatchObject({ agentId: "a1", text: "拒绝后推进我" });
  });

  it("agent.archived expires open request cards, clears & reports all queued messages, and preserves binding", async () => {
    const fx = await boundAgent("a1");
    const { messageId } = await emitRequest(fx, perm, "ArchivedAgent");

    await fx.session.handleText(text({ messageId: "qa1", text: "排队第一条" }));
    await fx.session.handleText(text({ messageId: "qa2", text: "排队第二条" }));
    expect(fx.paseo.sends).toHaveLength(0);

    fx.session.onAgentArchived("a1", "ArchivedAgent");
    await vi.waitFor(() =>
      expect(
        fx.feishu.updates.some(
          (u) => u.messageId === messageId && (u.card as { outcome?: string }).outcome === "expired",
        ),
      ).toBe(true),
    );
    await vi.waitFor(() => expect(fx.feishu.texts.map((t) => t.text).join("\n")).toContain("排队第二条"));

    const allTexts = fx.feishu.texts.map((t) => t.text).join("\n");
    expect(allTexts).toContain("已归档");
    expect(allTexts).toContain("排队第一条");
    expect(allTexts).toContain("排队第二条");

    // 队列已清空并落盘，但不自动解绑
    const st = await createFileStore(fx.storePath).load();
    expect(st.queue["a1"]).toBeUndefined();
    expect(st.binding?.agentId).toBe("a1");
  });

  it("agent.archived clears active turn and pending state so subsequent messages hit archived guard without queueing", async () => {
    const fx = await setup([agent({ id: "a1" })]);
    fx.paseo.initialPage = timelinePage(
      [{ provider: "codex", turnId: "t-arch", timestamp: "now", seqStart: 1, seqEnd: 1, sourceSeqRanges: [], collapsed: [], item: { type: "assistant_message", text: "跑着" } } as TimelinePage["entries"][number]],
      {
        agent: {
          title: "ArchAgent",
          status: "running",
          activeTurn: { turnId: "t-arch" },
          pendingPermissions: [{ id: "req-arch", kind: "tool", provider: "codex", name: "exec" }],
        } as unknown as TimelinePage["agent"],
      },
    );
    const picker = await currentPicker(fx);
    await fx.session.handleCardAction(await selectAction(fx, picker, "a1"));
    await vi.waitFor(() => expect(fx.feishu.cards.some((c) => c.card.kind === "notice" || c.card.kind === "permission")).toBe(true));
    await fx.session.idle();

    fx.session.onAgentArchived("a1", "ArchAgent");
    await fx.session.idle();

    // 归档后用户继续在 queue 模式下发消息：不能再排队，必须命中本地已归档拦截（不重发、不入队）
    await fx.session.handleText(text({ messageId: "m-after-arch", text: "还发得出去吗" }));
    expect(fx.paseo.sends).toHaveLength(0);
    expect(fx.feishu.texts.at(-1)?.text).toContain("已归档");
    const st = await createFileStore(fx.storePath).load();
    expect(st.queue["a1"]).toBeUndefined();
    expect(st.deliveries["m-after-arch"]?.state).toBe("rejected");
  });

  it("backfills interactive card on bind and switch-back without interrupting active view on failed switch (#8)", async () => {
    const rawTool = {
      id: "req-snap-1",
      provider: "codex",
      kind: "tool",
      name: "exec",
      title: "Run tests",
      description: "npm test",
      actions: [
        { id: "allow", label: "允许本次", behavior: "allow" },
        { id: "deny", label: "拒绝", behavior: "deny" },
      ],
    };
    const snapWithPending = timelinePage([], {
      agent: { title: "CodexA", status: "idle", pendingPermissions: [rawTool] } as unknown as TimelinePage["agent"],
    });

    // 8a: 初次绑定到已带 pendingPermissions 的会话时，立即从快照补发可点卡片并可批准
    const fx = await setup([agent({ id: "a1", title: "CodexA" }), agent({ id: "a2", title: "CodexB" })]);
    fx.paseo.pendings.set("a1", [
      { ...perm, requestId: "req-snap-1" },
    ]);
    fx.paseo.initialPages.set("a1", snapWithPending);
    const picker = await currentPicker(fx);
    await fx.session.handleCardAction(await selectAction(fx, picker, "a1"));
    await vi.waitFor(() =>
      expect(fx.feishu.cards.some((c) => (c.card as { kind?: string }).kind === "permission")).toBe(true),
    );
    await fx.session.idle();
    const cardIdx = fx.feishu.cards.findIndex((c) => (c.card as { kind?: string }).kind === "permission");
    const cardMsgId1 = `picker-${cardIdx + 1}`;
    const card1 = fx.feishu.cards[cardIdx]!.card as Record<string, unknown>;
    const scopeBeforeFail = fx.session.currentScope();

    // 8c: 切去 missing 会话失败 -> 按 v4 §6.7 保持原 BoundView 与原请求卡（不破坏旧代次也不重复补发）
    const cardsBeforeFail = fx.feishu.cards.length;
    await fx.session.handleText(text({ messageId: "m-sess-fail", text: "/sessions" }));
    const stBeforeFail = await createFileStore(fx.storePath).load();
    await fx.session.handleCardAction({
      messageId: stBeforeFail.binding!.pickerMessageId!,
      chatId: CHAT,
      action: { action: "select_agent", agentId: "missing", pickerRevision: stBeforeFail.binding!.pickerRevision },
    });
    await vi.waitFor(() => expect(fx.feishu.texts.at(-1)?.text).toContain("未切换"));
    expect(fx.session.currentScope()).toEqual(scopeBeforeFail);
    expect(fx.feishu.cards.slice(cardsBeforeFail).some((c) => (c.card as { kind?: string }).kind === "permission")).toBe(false);
    expect(fx.feishu.updates.some((u) => u.messageId === cardMsgId1 && (u.card as { outcome?: string }).outcome === "expired")).toBe(false);

    // 同一 generation 内再收到快照/timeline 刷新不得重复补发第二张卡（请求仍在 Paseo pending）
    fx.paseo.timelineBehavior = async () => snapWithPending;
    const permCardCountAfterFail = fx.feishu.cards.filter((c) => (c.card as { kind?: string }).kind === "permission").length;
    fx.paseo.emitTimeline("a1", { type: "timeline", provider: "codex", item: { type: "assistant_message", text: "ping" } });
    await new Promise((r) => setTimeout(r, 40));
    expect(fx.feishu.cards.filter((c) => (c.card as { kind?: string }).kind === "permission").length).toBe(
      permCardCountAfterFail,
    );

    // 8b: 切到 a2（旧卡过期）再切回 a1（notified 里已有 perm:req-snap-1），必须补发新可点卡片且能批准
    await fx.session.handleText(text({ messageId: "m-sess-a2", text: "/sessions" }));
    const stA2 = await createFileStore(fx.storePath).load();
    await fx.session.handleCardAction(
      await selectAction(fx, { messageId: stA2.binding!.pickerMessageId!, revision: stA2.binding!.pickerRevision }, "a2"),
    );
    await vi.waitFor(() => expect(fx.session.currentScope()?.agentId).toBe("a2"));
    await vi.waitFor(() =>
      expect(fx.feishu.updates.some((u) => u.messageId === cardMsgId1 && (u.card as { outcome?: string }).outcome === "expired")).toBe(true),
    );
    const staleOld = await fx.session.handleCardAction({
      messageId: cardMsgId1,
      chatId: CHAT,
      action: { action: "permission_action", t: permActionToken(card1, "allow") },
    });
    expect(staleOld.toast.content).toContain("过期");

    const cardsBeforeBack = fx.feishu.cards.length;
    await fx.session.handleText(text({ messageId: "m-sess-back", text: "/sessions" }));
    const stBack = await createFileStore(fx.storePath).load();
    await fx.session.handleCardAction(
      await selectAction(fx, { messageId: stBack.binding!.pickerMessageId!, revision: stBack.binding!.pickerRevision }, "a1"),
    );
    await vi.waitFor(() => expect(fx.session.currentScope()?.agentId).toBe("a1"));
    await vi.waitFor(() =>
      expect(
        fx.feishu.cards.slice(cardsBeforeBack).some((c) => (c.card as { kind?: string }).kind === "permission"),
      ).toBe(true),
    );
    const backIdx = fx.feishu.cards.length - 1;
    const backMsgId = `picker-${backIdx + 1}`;
    const backCard = fx.feishu.cards[backIdx]!.card as Record<string, unknown>;
    const backClick = await fx.session.handleCardAction({
      messageId: backMsgId,
      chatId: CHAT,
      action: { action: "permission_action", t: permActionToken(backCard, "allow") },
    });
    expect(backClick.toast.type).toBe("loading");
    await vi.waitFor(() => expect(fx.paseo.responds).toHaveLength(1));
  });

  it("sends fallback notice card or text alert when tool/plan/mode permission card send fails (#12)", async () => {
    const fx = await boundAgent("a1");
    const sendCardSpy = vi.spyOn(fx.feishu, "sendCard");

    // 1. tool 卡发送失败一次 -> 退回发送 notice 卡并保持阻塞，待 Paseo 侧解决后放行
    sendCardSpy.mockRejectedValueOnce(new Error("tool card send failed"));
    const cardsBefore = fx.feishu.cards.length;
    fx.session.onPermissionRequested("a1", "Codex", perm);
    await vi.waitFor(() => expect(fx.feishu.cards.length).toBe(cardsBefore + 1));
    await fx.session.idle();
    expect((fx.feishu.cards.at(-1)?.card as { kind?: string }).kind).toBe("notice");

    fx.session.onPermissionResolved("a1", "Codex", perm.requestId, { behavior: "allow" });
    await vi.waitFor(async () => {
      const st = await createFileStore(fx.storePath).load();
      expect(st.decidedPermissions[perm.requestId]?.decision).toBe("resolved_elsewhere");
    });

    // 2. plan 卡与降级 notice 卡都发送失败 -> 退回纯文本兜底通知，绝不能悄无声息
    const planPerm: PendingPermission = {
      requestId: "req-plan-send-fail",
      agentId: "a1",
      kind: "plan",
      title: "ExitPlanMode",
      summary: "Review plan steps",
      actions: [{ id: "allow", label: "Implement", behavior: "allow" }],
      mappable: true,
    };
    sendCardSpy.mockRejectedValueOnce(new Error("plan card down")).mockRejectedValueOnce(new Error("notice card down"));
    const textsBefore = fx.feishu.texts.length;
    fx.session.onPermissionRequested("a1", "Planner", planPerm);
    await vi.waitFor(() => expect(fx.feishu.texts.length).toBe(textsBefore + 1));
    expect(fx.feishu.texts.at(-1)?.text).toContain("Planner");
    expect(fx.feishu.texts.at(-1)?.text).toContain("Paseo");
  });
});

describe("session: persistence + lifecycle (A12)", () => {
  it("A12: restart restores binding and keeps forwarding", async () => {
    const fx = await setup([agent({ id: "a1" })]);
    const picker = await currentPicker(fx);
    await fx.session.handleCardAction(await selectAction(fx, picker, "a1"));
    await vi.waitFor(() => expect((fx.session.currentScope()?.agentId ?? null)).toBe("a1"));
    await fx.session.close();

    const s2 = await reopen(fx);
    expect((s2.currentScope()?.agentId ?? null)).toBe("a1");
    expect((s2.currentScope()?.chatId ?? null)).toBe(CHAT);
    await s2.idle();
    await s2.handleText(text({ messageId: "m-after", text: "after restart" }));
    expect(fx.paseo.sends).toHaveLength(1);
    expect(fx.paseo.sends[0]).toMatchObject({ agentId: "a1", text: "after restart" });
    await s2.close();
  });

  it("duplicate turn_ended and permission_resolved hooks are idempotent", async () => {
    const fx = await setup([agent({ id: "a1" })]);
    const picker = await currentPicker(fx);
    await fx.session.handleCardAction(await selectAction(fx, picker, "a1"));
    await vi.waitFor(() => expect((fx.session.currentScope()?.agentId ?? null)).toBe("a1"));
    await fx.session.idle();

    const textsBeforeTurn = fx.feishu.texts.length;
    fx.session.onTurnEnded("a1", "title-a1", "t1", { kind: "completed" });
    fx.session.onTurnEnded("a1", "title-a1", "t1", { kind: "completed" });
    await fx.session.idle();
    expect(fx.feishu.texts.length).toBe(textsBeforeTurn + 1);

    const req: PendingPermission = {
      requestId: "req-9",
      agentId: "a1",
      kind: "tool",
      title: "run",
      summary: "npm test",
      actions: [{ id: "allow", label: "允许", behavior: "allow", synthetic: true }],
      mappable: true,
    };
    fx.session.onPermissionRequested("a1", "title-a1", req);
    await fx.session.idle();
    const updatesBeforeResolve = fx.feishu.updates.length;
    fx.session.onPermissionResolved("a1", "title-a1", req.requestId, { behavior: "deny" });
    fx.session.onPermissionResolved("a1", "title-a1", req.requestId, { behavior: "deny" });
    await fx.session.idle();
    expect(fx.feishu.updates.length).toBe(updatesBeforeResolve + 1);

    const st = await createFileStore(fx.storePath).load();
    expect(st.notified.map((n) => n.key)).toContain("a1:t1");
    expect(st.decidedPermissions[req.requestId]?.decision).toBe("resolved_elsewhere");
  });

  it("close stops new work and resolves within budget", async () => {
    const fx = await setup([agent({ id: "a1" })]);
    const picker = await currentPicker(fx);
    await fx.session.handleCardAction(await selectAction(fx, picker, "a1"));
    await vi.waitFor(() => expect((fx.session.currentScope()?.agentId ?? null)).toBe("a1"));
    await fx.session.idle();
    await fx.session.close();
    const textsBefore = fx.feishu.texts.length;
    await fx.session.handleText(text({ messageId: "m-late", text: "late" }));
    fx.session.onTurnEnded("a1", "title-a1", "t-after-close", { kind: "completed" });
    await fx.session.idle();
    expect(fx.paseo.sends).toHaveLength(0);
    expect(fx.feishu.texts.length).toBe(textsBefore);
    const st = await createFileStore(fx.storePath).load();
    expect(st.notified.map((n) => n.key)).not.toContain("a1:t-after-close");
  });
});

function timelineEntry(seq: number, type: "user_message" | "assistant_message" | "reasoning" = "assistant_message"): TimelinePage["entries"][number] {
  return { provider: "codex", item: { type, text: `message-${seq}` }, timestamp: "2026-10-19T10:00:00Z", seqStart: seq, seqEnd: seq, sourceSeqRanges: [{ startSeq: seq, endSeq: seq }], collapsed: [] };
}

/** 一页「正在跑」的时间线：观测据此建立未结束的轮次。 */
function activeTurnPage(turnId = "t1"): TimelinePage {
  return timelinePage(
    [{ provider: "codex", turnId, timestamp: "now", seqStart: 1, seqEnd: 1, sourceSeqRanges: [], collapsed: [], item: { type: "assistant_message", text: "进展" } } as TimelinePage["entries"][number]],
    { agent: { title: "会话", status: "running", activeTurn: { turnId } } as TimelinePage["agent"] },
  );
}

function timelinePage(entries: TimelinePage["entries"], over: Partial<TimelinePage> = {}): TimelinePage {
  const seqs = entries.map((e) => e.seqStart);
  return { requestId: "read", agentId: "a1", agent: null, direction: "tail", projection: "projected", epoch: "e1", reset: false, staleCursor: false, gap: false, window: { minSeq: 1, maxSeq: 500, nextSeq: 501 }, startCursor: seqs.length ? { epoch: "e1", seq: Math.min(...seqs) } : null, endCursor: seqs.length ? { epoch: "e1", seq: Math.max(...seqs) } : null, hasOlder: false, hasNewer: false, entries, error: null, ...over };
}

async function boundFixture(): Promise<Fixture> {
  const fx = await setup([agent({ id: "a1" }), agent({ id: "a2" })]);
  const picker = await currentPicker(fx);
  await fx.session.handleCardAction(await selectAction(fx, picker, "a1"));
  await vi.waitFor(() => expect(fx.feishu.updates).toHaveLength(1));
  await fx.session.idle();
  return fx;
}

function historyMessages(fx: Fixture): Array<{ text: string; seqStart: number }> {
  const messages = fx.feishu.cards.at(-1)!.card.messages as Array<{ text: string }>;
  return messages.map(message => ({ ...message, seqStart: Number(message.text.replace("message-", "")) }));
}

function historyAction(fx: Fixture, latest = false): IncomingCardAction {
  return { messageId: `picker-${fx.feishu.seq}`, chatId: CHAT, action: { action: "history_page", latest } };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("local navigation and history", () => {
  it("help is offline/unbound, deduplicated and invalid arguments stay local", async () => {
    const fx = await setup();
    fx.paseo.ready = false;
    const help = text({ messageId: "help", text: " /help " });
    await fx.session.handleText(help);
    await fx.session.handleText(help);
    expect(fx.feishu.cards).toHaveLength(1);
    expect(fx.feishu.cards[0]!.card.kind).toBe("help");
    for (const command of ["/help extra", "/history extra", "/history more extra", "/history", "/history more"]) await fx.session.handleText(text({ text: command }));
    expect(fx.paseo.sends).toHaveLength(0);
    expect(fx.paseo.timelineCalls).toHaveLength(0);
    expect(fx.feishu.texts.map((t) => t.text).join("\n")).toContain("用法");
    expect(fx.feishu.cards).toHaveLength(1);
  });

  it("matches exact first words and preserves provider commands and ordinary text", async () => {
    const fx = await boundFixture();
    for (const command of ["/helpful", "/historymore", "/compact", "帮助"]) await fx.session.handleText(text({ text: command }));
    await vi.waitFor(() => expect(fx.paseo.sends).toHaveLength(4));
    expect(fx.paseo.sends.map((s) => s.text)).toEqual(["/helpful", "/historymore", "/compact", "帮助"]);
    for (const command of ["/help bad", "/history bad", "/help", "/history"]) await fx.session.handleText(text({ text: command }));
    await fx.session.idle();
    expect(fx.paseo.sends).toHaveLength(4);
  });

  it("help buttons share navigation without manufacturing deliveries", async () => {
    const fx = await setup();
    await fx.session.handleText(text({ messageId: "help", text: "/help" }));
    await fx.session.handleCardAction({ messageId: "picker-1", chatId: CHAT, action: { action: "navigate", destination: "commands" } });
    await vi.waitFor(() => expect(fx.feishu.cards).toHaveLength(2));
    expect(fx.feishu.cards[1]!.card).toMatchObject({ kind: "help", commands: true });
    expect(Object.keys((await createFileStore(fx.storePath).load()).deliveries)).toEqual(["help"]);
    expect(fx.paseo.sends).toHaveLength(0);
    const invalid = await fx.session.handleCardAction({ messageId: "unknown", chatId: CHAT, action: { action: "navigate", destination: "sessions" } });
    expect(invalid.toast.type).toBe("warning");
  });

  it("keeps buffered records, sorts by seq and deduplicates inclusive page boundaries", async () => {
    const fx = await boundFixture();
    fx.paseo.timelineBehavior = async (options) => options.direction === "tail"
      ? timelinePage(Array.from({ length: 50 }, (_, i) => timelineEntry(i + 51)), { hasOlder: true })
      : timelinePage(Array.from({ length: 50 }, (_, i) => timelineEntry(i + 2)));
    const seen: number[] = [];
    for (let i = 0; i < 10; i++) {
      await fx.session.handleText(text({ text: i === 0 ? "/history" : "/history more" }));
      const seqs = historyMessages(fx).map((m) => m.seqStart);
      expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
      seen.push(...seqs);
    }
    expect(new Set(seen).size).toBe(99);
    expect([...seen].sort((a, b) => a - b)).toEqual(Array.from({ length: 99 }, (_, i) => i + 2));
    expect(fx.paseo.timelineCalls).toHaveLength(2);
    expect(fx.paseo.timelineCalls[1]).toEqual({ direction: "before", cursor: { epoch: "e1", seq: 51 }, projection: "projected", limit: 50 });
    expect(fx.paseo.sends).toHaveLength(0);
  });

  it("caps tool-dense scanning at five pages and can continue beyond that range", async () => {
    const fx = await boundFixture();
    let index = 0;
    fx.paseo.timelineBehavior = async () => {
      const seq = 1000 - ++index * 50;
      return timelinePage(Array.from({ length: 50 }, (_, i) => timelineEntry(seq + i, index <= 5 ? "reasoning" : "user_message")), { hasOlder: true });
    };
    await fx.session.handleText(text({ text: "/history" }));
    expect(fx.paseo.timelineCalls).toHaveLength(5);
    expect(historyMessages(fx)).toEqual([]);
    await fx.session.handleText(text({ text: "/history more" }));
    expect(fx.paseo.timelineCalls).toHaveLength(6);
    expect(historyMessages(fx)).toHaveLength(10);
    expect(historyMessages(fx).map((m) => m.text)).not.toContain("reasoning");
  });

  it("failed sends leave the previous buffer and card position intact", async () => {
    const fx = await boundFixture();
    fx.paseo.timelineBehavior = async () => timelinePage(Array.from({ length: 25 }, (_, i) => timelineEntry(i + 1)));
    await fx.session.handleText(text({ text: "/history" }));
    const action = historyAction(fx);
    const send = vi.spyOn(fx.feishu, "sendCard").mockRejectedValueOnce(new Error("failed"));
    await fx.session.handleText(text({ text: "/history more" }));
    expect(fx.feishu.texts.at(-1)!.text).toContain("位置未推进");
    expect((await fx.session.handleCardAction(action)).toast.type).toBe("loading");
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(historyMessages(fx).map((m) => m.seqStart)).toEqual([6, 7, 8, 9, 10, 11, 12, 13, 14, 15]));
    expect(fx.paseo.timelineCalls).toHaveLength(1);
    await fx.session.handleCardAction(action);
    await vi.waitFor(() => expect(fx.feishu.texts.at(-1)?.text).toContain("过期"));
  });

  it("serializes overlapping history commands, and latest resets to the tail", async () => {
    const fx = await boundFixture();
    const gate = deferred<TimelinePage>();
    fx.paseo.timelineBehavior = () => gate.promise;
    const first = fx.session.handleText(text({ text: "/history" }));
    await vi.waitFor(() => expect(fx.paseo.timelineCalls).toHaveLength(1));
    const second = fx.session.handleText(text({ text: "/history more" }));
    gate.resolve(timelinePage(Array.from({ length: 25 }, (_, i) => timelineEntry(i + 1))));
    await Promise.all([first, second]);
    expect(historyMessages(fx).map((m) => m.seqStart)).toEqual([6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
    await fx.session.handleCardAction(historyAction(fx, true));
    await vi.waitFor(() => expect(fx.paseo.timelineCalls).toHaveLength(2));
    await vi.waitFor(() => expect(historyMessages(fx)[0]!.seqStart).toBe(16));
    expect(fx.paseo.timelineCalls[1]!.direction).toBe("tail");
  });

  it.each(["error", "staleCursor", "gap", "reset"] as const)("reports SDK %s separately from empty history", async (field) => {
    const fx = await boundFixture();
    fx.paseo.timelineBehavior = async () => timelinePage([], { [field]: field === "error" ? "remote error" : true });
    const count = fx.feishu.cards.length;
    await fx.session.handleText(text({ text: "/history" }));
    expect(fx.feishu.cards).toHaveLength(count);
    expect(fx.feishu.texts.at(-1)!.text).toMatch(/失败|过期|缺口/);
    expect(fx.feishu.texts.at(-1)!.text).not.toContain("没有用户");
  });

  it("more without position, offline and archived sessions have explicit local responses", async () => {
    const fx = await boundFixture();
    await fx.session.handleText(text({ text: "/history more" }));
    expect(fx.feishu.texts.at(-1)!.text).toContain("先发送 /history");
    fx.paseo.ready = false;
    await fx.session.handleText(text({ text: "/history" }));
    expect(fx.feishu.texts.at(-1)!.text).toContain("未连接");
    fx.paseo.ready = true;
    fx.paseo.agents.set("a1", agent({ id: "a1", archived: true }));
    await fx.session.handleText(text({ text: "/history" }));
    expect(fx.feishu.texts.at(-1)!.text).toContain("已归档");
    fx.paseo.agents.delete("a1");
    await fx.session.handleText(text({ text: "/history" }));
    expect(fx.feishu.texts.at(-1)!.text).toContain("不存在");
    expect(fx.paseo.timelineCalls).toHaveLength(0);
    expect(fx.paseo.sends).toHaveLength(0);
  });

  it.each(["switch", "close"])("discards an in-flight history read on %s", async (operation) => {
    const fx = await boundFixture();
    const scope = fx.session.currentScope()!;
    const gate = deferred<TimelinePage>();
    fx.paseo.timelineBehavior = () => gate.promise;
    const read = fx.session.handleText(text({ text: "/history" }));
    await vi.waitFor(() => expect(fx.paseo.timelineCalls).toHaveLength(1));
    const count = fx.feishu.cards.length;
    if (operation === "switch") {
      await fx.session.handleText(text({ text: "/sessions" }));
      const card = fx.feishu.cards.at(-1)!.card;
      await fx.session.handleCardAction(await selectAction(fx, { messageId: `picker-${fx.feishu.seq}`, revision: card.pickerRevision as number }, "a2"));
      await vi.waitFor(() => expect((fx.session.currentScope()?.agentId ?? null)).toBe("a2"));
    } else await fx.session.close();
    expect(fx.session.currentScope()?.generation).not.toBe(scope.generation);
    gate.resolve(timelinePage([timelineEntry(1)]));
    await read;
    expect(fx.feishu.cards.filter((c) => c.card.kind === "history")).toHaveLength(0);
    expect(fx.feishu.cards.length).toBe(count + (operation === "switch" ? 1 : 0));
  });

  it("rejects history callbacks from a different message or chat", async () => {
    const fx = await boundFixture();
    await fx.session.handleText(text({ text: "/history" }));
    const valid = historyAction(fx);
    for (const changes of [{ messageId: "wrong" }, { chatId: "wrong" }]) {
      await fx.session.handleCardAction({ ...valid, ...changes });
      await vi.waitFor(() => expect(fx.feishu.texts.at(-1)?.text).toContain("过期"));
    }
    expect(fx.paseo.timelineCalls).toHaveLength(1);
  });

  it("does not publish a stale status refresh or navigation picker after switching", async () => {
    const fx = await boundFixture();
    const gate = deferred<AgentSummary | null>();
    fx.paseo.refreshBehavior = (id) => id === "a1" ? gate.promise : Promise.resolve(fx.paseo.agents.get(id) ?? null);
    const status = fx.session.handleText(text({ text: "/status" }));
    await vi.waitFor(() => expect(fx.paseo.refreshCalls.filter((id) => id === "a1").length).toBeGreaterThan(1));
    const listGate = deferred<WorkspaceSummary[]>();
    const list = vi.spyOn(fx.paseo, "listWorkspaces").mockReturnValueOnce(listGate.promise);
    const picker = fx.session.handleText(text({ text: "/sessions" }));
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(1));
    const st = await createFileStore(fx.storePath).load();
    await fx.session.handleCardAction(await selectAction(fx, { messageId: st.binding!.pickerMessageId!, revision: st.binding!.pickerRevision }, "a2"));
    await vi.waitFor(() => expect((fx.session.currentScope()?.agentId ?? null)).toBe("a2"));
    const count = fx.feishu.cards.length;
    gate.resolve(agent({ id: "a1", title: "stale title" }));
    listGate.resolve([{ id: "__orphan__", name: "w", projectName: "", agents: [agent({ id: "a1" })], directory: null }]);
    await Promise.all([status, picker]);
    expect(fx.feishu.cards).toHaveLength(count);
    expect(fx.session.currentScope()!.agentId).toBe("a2");
  });
});

describe("history failure and scope invariants", () => {
  it("a failed earlier-page read preserves the SDK cursor for retry", async () => {
    const fx = await boundFixture();
    let reads = 0;
    fx.paseo.timelineBehavior = async () => {
      reads++;
      if (reads === 2) throw new Error("private transcript must not reach the response");
      return reads === 1
        ? timelinePage(Array.from({ length: 10 }, (_, i) => timelineEntry(i + 11)), { hasOlder: true })
        : timelinePage(Array.from({ length: 11 }, (_, i) => timelineEntry(i + 1)));
    };
    await fx.session.handleText(text({ text: "/history" }));
    await fx.session.handleText(text({ text: "/history more" }));
    expect(fx.feishu.texts.at(-1)!.text).toContain("位置未推进");
    expect(fx.feishu.texts.at(-1)!.text).not.toContain("private transcript");
    await fx.session.handleText(text({ text: "/history more" }));
    expect(fx.paseo.timelineCalls[1]).toEqual(fx.paseo.timelineCalls[2]);
    expect(historyMessages(fx).map((m) => m.seqStart)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it("an expired cursor resets the position and old history card becomes unusable", async () => {
    const fx = await boundFixture();
    let reads = 0;
    fx.paseo.timelineBehavior = async () => ++reads === 1
      ? timelinePage(Array.from({ length: 10 }, (_, i) => timelineEntry(i + 11)), { hasOlder: true })
      : timelinePage([], { staleCursor: true });
    await fx.session.handleText(text({ text: "/history" }));
    const old = historyAction(fx);
    await fx.session.handleText(text({ text: "/history more" }));
    expect(fx.feishu.texts.at(-1)!.text).toContain("过期");
    await fx.session.handleCardAction(old);
    await vi.waitFor(() => expect(fx.feishu.texts.at(-1)?.text).toContain("过期"));
    await fx.session.handleText(text({ text: "/history more" }));
    expect(fx.feishu.texts.at(-1)!.text).toContain("先发送 /history");
    expect(fx.paseo.timelineCalls).toHaveLength(2);
  });

  it("restored bindings have a fresh process generation", async () => {
    const fx = await boundFixture();
    const old = fx.session.currentScope()!;
    await fx.session.close();
    const restored = await reopen(fx);
    const scope = restored.currentScope()!;
    expect(scope).toMatchObject({ agentId: old.agentId, chatId: old.chatId });
    expect(scope.generation).not.toBe(old.generation);
    await restored.close();
  });

  it("stores only bounded display excerpts and filters reasoning before card rendering", async () => {
    const fx = await boundFixture();
    const long = timelineEntry(2);
    if (long.item.type === "assistant_message") long.item.text = "a".repeat(5000);
    fx.paseo.timelineBehavior = async () => timelinePage([timelineEntry(1, "user_message"), long, timelineEntry(3, "reasoning")]);
    await fx.session.handleText(text({ text: "/history" }));
    const messages = historyMessages(fx);
    expect(messages).toHaveLength(2);
    expect(messages[1]!.text.length).toBeLessThanOrEqual(1200);
    expect(messages[1]!.text).toContain("摘录已截断，请回 Paseo");
    expect(JSON.stringify(await createFileStore(fx.storePath).load())).not.toContain("摘录已截断");
    expect(JSON.stringify(await createFileStore(fx.storePath).load())).not.toContain("message-1");
  });
});


it("failed switch preserves the existing observation and scope without interrupting it", async () => {
  const fx = await boundFixture();
  const oldScope = fx.session.currentScope()!;
  const binding = (await createFileStore(fx.storePath).load()).binding!;
  await fx.session.handleCardAction({
    messageId: binding.pickerMessageId!,
    chatId: CHAT,
    action: { action: "select_agent", agentId: "missing", pickerRevision: binding.pickerRevision },
  });
  await vi.waitFor(() => expect(fx.feishu.texts.at(-1)?.text).toContain("未切换"));
  expect(fx.session.currentScope()).toEqual(oldScope);
  expect(fx.paseo.subscriptions).toBe(1);
  expect(fx.paseo.releases).toBe(0);
  await fx.session.close();
  expect(fx.paseo.releases).toBe(1);
});

describe("session: /overview", () => {
  it("shows paseo and host status without touching the binding", async () => {
    const fx = await setup([agent({ id: "a1" })]);
    const picker = await currentPicker(fx);
    await fx.session.handleCardAction(await selectAction(fx, picker, "a1"));
    // 等切换真正落盘，否则读到的是切换前的绑定
    await vi.waitFor(async () => {
      const b = (await createFileStore(fx.storePath).load()).binding;
      expect(b?.agentId).toBe("a1");
    });
    const before = (await createFileStore(fx.storePath).load()).binding;

    await fx.session.handleText(text({ messageId: "ov1", text: "/overview" }));
    await new Promise((r) => setTimeout(r, 20));

    const after = (await createFileStore(fx.storePath).load()).binding;
    expect(after).toEqual(before);
    // 状态页是本地命令，不该转发给 agent
    expect(fx.paseo.sends).toHaveLength(0);
    expect(JSON.stringify(fx.feishu.cards.at(-1))).toContain("overview");
  });

  it("still answers when the daemon status read fails", async () => {
    const fx = await setup([agent({ id: "a1" })]);
    fx.paseo.statusBehavior = async () => { throw new Error("status boom"); };
    await fx.session.handleText(text({ messageId: "ov2", chatId: CHAT, text: "/overview" }));
    await new Promise((r) => setTimeout(r, 20));
    expect(fx.feishu.texts.at(-1)?.text).toContain("状态读取失败");
  });
});

describe("queued messages", () => {
  /** 绑定前就放好「正在跑」的初始页：观测是在绑定时建立并读取的。 */
  async function busyFixture(): Promise<Fixture> {
    const fx = await setup([agent({ id: "a1" })]);
    fx.paseo.initialPage = activeTurnPage();
    const picker = await currentPicker(fx);
    await fx.session.handleCardAction(await selectAction(fx, picker, "a1"));
    await vi.waitFor(() => expect(fx.feishu.cards.some((c) => c.card.kind === "reply")).toBe(true));
    await fx.session.idle();
    return fx;
  }

  it("queues while a turn is active, sends only after the turn ends", async () => {
    const fx = await busyFixture();
    await fx.session.handleText(text({ messageId: "q1", text: "第一件" }));
    await fx.session.handleText(text({ messageId: "q2", text: "第二件" }));
    expect(fx.paseo.sends).toHaveLength(0);
    expect(fx.feishu.texts.at(-1)?.text).toContain("已排队（第 2 条）");

    const st = await createFileStore(fx.storePath).load();
    expect(st.queue[fx.session.currentScope()!.agentId]?.map((q) => q.text)).toEqual(["第一件", "第二件"]);

    // 第一件开始新回合 -> 只推第一条；第二件留在队列等下一轮结束
    const agentId = fx.session.currentScope()!.agentId;
    fx.paseo.timelineBehavior = async () => activeTurnPage("t2");
    fx.paseo.sendBehavior = async (id) => {
      fx.session.onTurnStarted(id, "会话", "t2");
      return { ok: true };
    };
    fx.session.onTurnEnded(agentId, "会话", "t1", { kind: "completed" });
    await vi.waitFor(async () => {
      const after = await createFileStore(fx.storePath).load();
      expect(after.queue[agentId]?.map((q) => q.text)).toEqual(["第二件"]);
    });
    expect(fx.paseo.sends.map((s) => s.text)).toEqual(["第一件"]);
  });

  it("keeps the message at the head on confirmed-unsent disconnect, and never retries unknown", async () => {
    const fx = await busyFixture();
    await fx.session.handleText(text({ messageId: "q1", text: "别丢" }));
    fx.paseo.sendBehavior = async () => {
      fx.paseo.ready = false;
      return { ok: false, reason: "not_connected" };
    };
    fx.session.onTurnEnded("a1", "会话", "t1", { kind: "completed" });
    await fx.session.idle();
    const st = await createFileStore(fx.storePath).load();
    expect(st.queue["a1"]?.map((q) => q.text)).toEqual(["别丢"]);
    expect(st.inFlight["a1"]).toBeUndefined();

    // 重连并遇 unknown（可能已发出）时必须删除 inFlight 且绝不自动重发
    fx.paseo.sendBehavior = null;
    fx.paseo.sendQueue.push({ ok: false, reason: "unknown" });
    fx.paseo.ready = true;
    await vi.waitFor(() => expect(fx.feishu.texts.at(-1)?.text).toContain("未自动重发"));
    const stUnknown = await createFileStore(fx.storePath).load();
    expect(stUnknown.queue["a1"]).toBeUndefined();
    expect(stUnknown.inFlight["a1"]).toBeUndefined();
  });

  it("refuses to grow past the limit and says so", async () => {
    const fx = await busyFixture();
    for (let i = 0; i < 20; i++) {
      await fx.session.handleText(text({ messageId: `q${i}`, text: `第 ${i} 条` }));
    }
    await fx.session.handleText(text({ messageId: "q-over", text: "超了" }));
    expect(fx.feishu.texts.at(-1)?.text).toContain("队列已满");
    const st = await createFileStore(fx.storePath).load();
    expect(st.queue[fx.session.currentScope()!.agentId]).toHaveLength(20);
  });

  it("/queue shows and clears; /behavior switches how a busy agent is treated", async () => {
    const fx = await busyFixture();
    await fx.session.handleText(text({ messageId: "q1", text: "排队的内容" }));
    await fx.session.handleText(text({ messageId: "c1", text: "/queue" }));
    expect(fx.feishu.texts.at(-1)?.text).toContain("排队的内容");
    await fx.session.handleText(text({ messageId: "c2", text: "/queue clear" }));
    expect(fx.feishu.texts.at(-1)?.text).toContain("已清空 1 条");

    await fx.session.handleText(text({ messageId: "c3", text: "/behavior steer" }));
    expect(fx.feishu.texts.at(-1)?.text).toContain("插入");
    // steer 下消息立刻发出，并带上插入语义。
    await fx.session.handleText(text({ messageId: "q2", text: "插进去" }));
    expect(fx.paseo.sends.at(-1)).toMatchObject({ agentId: fx.session.currentScope()!.agentId, text: "插进去", behavior: "steer" });
    const st = await createFileStore(fx.storePath).load();
    expect(st.sendBehavior).toBe("steer");
  });
});

describe("shell jobs", () => {
  it("runs a plain command in the bound workspace directory", async () => {
    const fx = await boundFixture();
    await fx.session.handleText(text({ messageId: "s1", text: "/shell ls -la" }));
    expect(fx.shell.started).toHaveLength(1);
    expect(fx.shell.started[0]).toMatchObject({ command: "ls -la", cwd: "/tmp/a1", chatId: CHAT });
    expect(fx.feishu.texts.at(-1)?.text).toContain("已启动");
  });

  it("asks before running a command that cannot be undone", async () => {
    const fx = await boundFixture();
    await fx.session.handleText(text({ messageId: "s2", text: "/shell rm -rf build" }));
    expect(fx.shell.started).toHaveLength(0);
    const confirm = fx.feishu.cards.at(-1)?.card as unknown as { kind: string; pending: { id: string } };
    expect(confirm.kind).toBe("shellConfirm");
    const st = await createFileStore(fx.storePath).load();
    expect(st.shellPending?.command).toBe("rm -rf build");
  });

  it("runs it only after the confirm button, and clears the pending command", async () => {
    const fx = await boundFixture();
    await fx.session.handleText(text({ messageId: "s3", text: "/shell rm -rf build" }));
    const st = await createFileStore(fx.storePath).load();
    const id = st.shellPending!.id;

    const stale = await fx.session.handleCardAction({
      messageId: "c", chatId: CHAT, action: { action: "shell_confirm", id: "nope" },
    });
    expect(stale.toast.type).toBe("info");
    expect(fx.shell.started).toHaveLength(0);

    const ok = await fx.session.handleCardAction({
      messageId: "c", chatId: CHAT, action: { action: "shell_confirm", id },
    });
    expect(ok.toast.type).toBe("loading");
    await vi.waitFor(() => expect(fx.shell.started).toHaveLength(1));
    expect(fx.shell.started[0]?.command).toBe("rm -rf build");
    expect((await createFileStore(fx.storePath).load()).shellPending).toBeNull();
  });

  it("cancel does not run anything", async () => {
    const fx = await boundFixture();
    await fx.session.handleText(text({ messageId: "s4", text: "/shell reboot" }));
    const st = await createFileStore(fx.storePath).load();
    const res = await fx.session.handleCardAction({
      messageId: "c", chatId: CHAT, action: { action: "shell_cancel", id: st.shellPending!.id },
    });
    expect(res.toast.type).toBe("success");
    await fx.session.idle();
    expect(fx.shell.started).toHaveLength(0);
    expect(fx.feishu.texts.at(-1)?.text).toContain("已取消");
  });

  it("reports the result as a card when the job ends", async () => {
    const fx = await boundFixture();
    fx.shell.exit = { code: 2, output: "boom" };
    await fx.session.handleText(text({ messageId: "s5", text: "/shell ls" }));
    await vi.waitFor(() => {
      const cards = fx.feishu.cards.filter((c) => (c.card as unknown as { kind: string }).kind === "shellResult");
      expect(cards).toHaveLength(1);
    });
    const card = fx.feishu.cards.at(-1)!.card as unknown as { kind: string; job: { exitCode: number }; output: string };
    expect(card.job.exitCode).toBe(2);
    expect(card.output).toBe("boom");
  });

  it("keeps a command intact past spaces, pipes and quotes", async () => {
    const fx = await boundFixture();
    await fx.session.handleText(text({ messageId: "s6", text: "/shell   git log --oneline | head -3  " }));
    expect(fx.shell.started[0]?.command).toBe("git log --oneline | head -3");
  });

  it("/shell lists recent jobs and can tail one", async () => {
    const fx = await boundFixture();
    fx.shell.exit = { code: 0, output: "some output" };
    await fx.session.handleText(text({ messageId: "s7", text: "/shell df -h" }));
    await fx.session.handleText(text({ messageId: "s8", text: "/shell" }));
    expect(fx.feishu.texts.at(-1)?.text).toContain("df -h");
    const id = fx.shell.started[0]!.id;
    await fx.session.handleText(text({ messageId: "s9", text: `/shell log ${id}` }));
    const card = fx.feishu.cards.at(-1)!.card as unknown as { kind: string; output: string };
    expect(card.kind).toBe("shellResult");
    expect(card.output).toBe("some output");
  });

  it("a finished job is not reported twice after a restart", async () => {
    const fx = await boundFixture();
    fx.shell.exit = { code: 0, output: "done" };
    await fx.session.handleText(text({ messageId: "sa", text: "/shell ls" }));
    await vi.waitFor(() => expect(fx.shell.polled.length).toBeGreaterThan(0));
    await vi.waitFor(() => expect(fx.feishu.cards.filter((c) => (c.card as unknown as { kind: string }).kind === "shellResult")).toHaveLength(1));
    // 先推结果再落盘：宁可重复也不能静默丢掉结果。所以这里要等到记录本身落盘。
    await vi.waitFor(async () => {
      const st = await createFileStore(fx.storePath).load();
      expect(st.shellJobs.at(-1)?.notified).toBe(true);
    });
    const before = fx.feishu.cards.length;
    const reopened = await reopen(fx);
    await new Promise((r) => setTimeout(r, 30));
    expect(fx.feishu.cards.length).toBe(before);
    await reopened.close();
  });
});
