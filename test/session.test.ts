import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AgentPermissionResponse } from "@getpaseo/protocol/agent-types";
import type {
  AgentSummary,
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
  ready = true;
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
      paseoConnected: this.ready,
      pluginRssBytes: 1024,
    };
  }
  observationRead = false;
  subscriptions = 0;
  releases = 0;
  subscribeTimeline(): ReturnType<PaseoPort["subscribeTimeline"]> {
    this.observationRead = true;
    this.subscriptions++;
    return Object.assign(() => { this.releases++; }, { ready: Promise.resolve(), subscriptionId: null, release: async () => {} });
  }
  timelineCalls: TimelineReadOptions[] = [];
  timelineBehavior: (options: TimelineReadOptions) => Promise<TimelinePage> = async () => timelinePage([]);
  /** 订阅建立后的第一次读取返回什么。用它把观测带进「正在跑」的状态。 */
  initialPage: TimelinePage | null = null;
  async readTimeline(_agentId: string, options: TimelineReadOptions): Promise<TimelinePage> {
    if (this.observationRead) { this.observationRead = false; return this.initialPage ?? timelinePage([]); }
    this.timelineCalls.push(options);
    return this.timelineBehavior(options);
  }
  agents = new Map<string, AgentSummary>();
  sends: Array<{ agentId: string; text: string; behavior?: string }> = [];
  sendQueue: SendResult[] = [];
  sendBehavior: ((agentId: string, text: string) => Promise<SendResult>) | null = null;
  refreshCalls: string[] = [];
  refreshBehavior: ((id: string) => Promise<AgentSummary | null>) | null = null;
  listCalls = 0;
  /** 设置后 respondToPermission 会挂起到它 resolve，用来制造「在途」窗口。 */
  respondGate: Promise<void> | null = null;
  pendings = new Map<string, PendingPermission[]>();
  responds: Array<{ agentId: string; requestId: string; decision: PermissionDecision }> = [];
  respondResult: { ok: true } | { ok: false; reason: "not_pending" | "not_connected" | "failed" } = {
    ok: true,
  };

  isReady(): boolean {
    return this.ready;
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
  async send(agentId: string, text: string, behavior?: string): Promise<SendResult> {
    this.sends.push({ agentId, text, behavior });
    if (this.sendBehavior) return this.sendBehavior(agentId, text);
    return this.sendQueue.shift() ?? { ok: true };
  }
  async respondToPermission(
    agentId: string,
    requestId: string,
    response: AgentPermissionResponse,
  ): Promise<{ ok: true } | { ok: false; reason: "not_pending" | "not_connected" | "failed" }> {
    const pending = this.pendings.get(agentId)?.find(p => p.requestId === requestId);
    if (!pending) return { ok: false, reason: "not_pending" };
    if (!pending.mappable) return { ok: false, reason: "failed" };
    this.responds.push({ agentId, requestId, decision: response.behavior });
    if (this.respondGate) await this.respondGate;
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
    // fake 里没有 create 方法：绑定前后 agent 数量不变是结构保证，这里断言无 send 外调用。
    expect(fx.paseo.agents.size).toBe(2);

    await fx.session.handleText(text({ messageId: "m2", text: "继续检查 KCP 背压处理" }));
    expect(fx.paseo.sends).toEqual([{ agentId: "a1", text: "继续检查 KCP 背压处理" }]);
    expect(fx.feishu.texts.at(-1)?.text).toContain("Paseo 已受理（非任务完成）");
  });

  it("sends to the snapshot agent even if binding changes mid-send", async () => {
    const fx = await setup([agent({ id: "a1" }), agent({ id: "a2" })]);
    const picker = await currentPicker(fx);
    await fx.session.handleCardAction(await selectAction(fx, picker, "a1"));
    await vi.waitFor(() => expect((fx.session.currentScope()?.agentId ?? null)).toBe("a1"));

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
    expect(fx.paseo.sends[0]).toEqual({ agentId: "a1", text: "snapshot me" });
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
    fx.paseo.ready = false;
    await fx.session.handleText(text({ messageId: "m-off", text: "queued?" }));
    expect(fx.paseo.sends).toHaveLength(0);
    expect(fx.feishu.texts.at(-1)?.text).toContain("Paseo 未连接，消息未发送");
    const st = await createFileStore(fx.storePath).load();
    expect(st.deliveries["m-off"]?.state).toBe("rejected");
    // 恢复后新消息可发，旧消息不补发。
    fx.paseo.ready = true;
    await fx.session.handleText(text({ messageId: "m-on", text: "fresh" }));
    expect(fx.paseo.sends.map((s) => s.text)).toEqual(["fresh"]);
  });
});

describe("session: permissions (A07)", () => {
  const perm: PendingPermission = {
    requestId: "req-1",
    agentId: "a1",
    kind: "tool",
    title: "run tests",
    summary: "npm test",
    mappable: true,
  };

  async function boundWithPending(): Promise<Fixture> {
    const fx = await setup([agent({ id: "a1" })]);
    const picker = await currentPicker(fx);
    await fx.session.handleCardAction(await selectAction(fx, picker, "a1"));
    await vi.waitFor(() => expect((fx.session.currentScope()?.agentId ?? null)).toBe("a1"));
    fx.paseo.pendings.set("a1", [perm]);
    return fx;
  }

  function approveEvt(fx: Fixture, requestId = "req-1"): IncomingCardAction {
    return {
      messageId: "perm-card-1",
      chatId: CHAT,
      action: { action: "approve_permission", agentId: "a1", requestId },
    };
  }

  it("happy path: approve responds once, marks card resolved, second click is a no-op", async () => {
    const fx = await boundWithPending();
    const res = await fx.session.handleCardAction(approveEvt(fx));
    expect(res.toast.type).toBe("loading");
    await vi.waitFor(() => expect(fx.paseo.responds).toHaveLength(1));
    expect(fx.paseo.responds[0]).toEqual({ agentId: "a1", requestId: "req-1", decision: "allow" });
    await vi.waitFor(() => expect(fx.feishu.updates.length).toBeGreaterThan(0));

    const again = await fx.session.handleCardAction(approveEvt(fx));
    expect(again.toast.content).toContain("该请求已处理");
    expect(fx.paseo.responds).toHaveLength(1);
    const st = await createFileStore(fx.storePath).load();
    expect(st.decidedPermissions["req-1"]?.decision).toBe("allow");
  });

  it("in-flight approve blocks an opposite deny click: daemon sees exactly one decision", async () => {
    const fx = await boundWithPending();
    let open!: () => void;
    fx.paseo.respondGate = new Promise<void>((r) => void (open = r));
    const first = await fx.session.handleCardAction(approveEvt(fx));
    expect(first.toast.type).toBe("loading");
    await vi.waitFor(() => expect(fx.paseo.responds).toHaveLength(1));

    const deny: IncomingCardAction = {
      ...approveEvt(fx),
      action: { action: "deny_permission", agentId: "a1", requestId: "req-1" },
    };
    const second = await fx.session.handleCardAction(deny);
    expect(second.toast.content).toContain("处理");
    expect(fx.paseo.responds).toHaveLength(1);

    open();
    await vi.waitFor(() => expect(fx.feishu.updates.length).toBeGreaterThan(0));
    expect(fx.paseo.responds).toEqual([{ agentId: "a1", requestId: "req-1", decision: "allow" }]);
  });

  it("a resolved hook arriving during a local submission does not relabel it as handled elsewhere", async () => {
    const fx = await boundWithPending();
    let open!: () => void;
    fx.paseo.respondGate = new Promise<void>((r) => void (open = r));
    await fx.session.handleCardAction(approveEvt(fx));
    await vi.waitFor(() => expect(fx.paseo.responds).toHaveLength(1));

    // 用户刚点「允许」，daemon 的 permission_resolved 先到：这次就是本地下发的，
    // 不能写成 resolved_elsewhere，否则卡片会被改成“已在 Paseo 处理”。
    expect(await fx.session.markPermissionDecided("req-1", "resolved_elsewhere")).toBe(false);

    open();
    await vi.waitFor(() => expect(fx.feishu.updates.length).toBeGreaterThan(0));
    const st = await createFileStore(fx.storePath).load();
    expect(st.decidedPermissions["req-1"]?.decision).toBe("allow");
  });

  it("a failed respond releases the slot so the user can retry", async () => {
    const fx = await boundWithPending();
    fx.paseo.respondResult = { ok: false, reason: "failed" };
    await fx.session.handleCardAction(approveEvt(fx));
    await vi.waitFor(() => expect(fx.paseo.responds).toHaveLength(1));
    await vi.waitFor(() => expect(fx.feishu.texts.at(-1)?.text).toContain("审批未成功"));

    fx.paseo.respondResult = { ok: true };
    const retry = await fx.session.handleCardAction(approveEvt(fx));
    expect(retry.toast.type).toBe("loading");
    await vi.waitFor(() => expect(fx.paseo.responds).toHaveLength(2));
  });

  it("A07: desktop pre-resolved request cannot be re-approved", async () => {
    const fx = await boundWithPending();
    fx.paseo.pendings.set("a1", []); // 桌面端已处理，pending 里没有了
    const res = await fx.session.handleCardAction(approveEvt(fx));
    expect(res.toast.type).toBe("loading");
    await vi.waitFor(() => expect(fx.feishu.texts.at(-1)?.text).toContain("该请求已处理"));
    expect(fx.paseo.responds).toHaveLength(0);
    const st = await createFileStore(fx.storePath).load();
    expect(st.decidedPermissions["req-1"]?.decision).toBe("resolved_elsewhere");
  });

  it("unmappable pending request is not approved", async () => {
    const fx = await boundWithPending();
    fx.paseo.pendings.set("a1", [{ ...perm, mappable: false }]);
    const res = await fx.session.handleCardAction(approveEvt(fx));
    expect(res.toast.type).toBe("loading");
    await vi.waitFor(() => expect(fx.feishu.texts.at(-1)?.text).toContain("审批未成功"));
    expect(fx.paseo.responds).toHaveLength(0);
  });

  it("stale agent in the button value is rejected without side effects", async () => {
    const fx = await boundWithPending();
    const res = await fx.session.handleCardAction({
      messageId: "perm-card-1",
      chatId: CHAT,
      action: { action: "deny_permission", agentId: "other-agent", requestId: "req-1" },
    });
    expect(res.toast.content).toContain("该请求已处理");
    expect(fx.paseo.responds).toHaveLength(0);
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
    await s2.handleText(text({ messageId: "m-after", text: "after restart" }));
    expect(fx.paseo.sends).toEqual([{ agentId: "a1", text: "after restart" }]);
    await s2.close();
  });

  it("markNotified / markPermissionDecided are idempotent", async () => {
    const fx = await setup();
    expect(await fx.session.markNotified("a1:t1")).toBe(true);
    expect(await fx.session.markNotified("a1:t1")).toBe(false);
    expect(await fx.session.markPermissionDecided("req-9", "deny")).toBe(true);
    expect(await fx.session.markPermissionDecided("req-9", "deny")).toBe(false);
    const st = await createFileStore(fx.storePath).load();
    expect(st.notified.map((n) => n.key)).toContain("a1:t1");
    expect(st.decidedPermissions["req-9"]?.decision).toBe("deny");
  });

  it("close stops new work and resolves within budget", async () => {
    const fx = await setup([agent({ id: "a1" })]);
    const picker = await currentPicker(fx);
    await fx.session.handleCardAction(await selectAction(fx, picker, "a1"));
    await vi.waitFor(() => expect((fx.session.currentScope()?.agentId ?? null)).toBe("a1"));
    await fx.session.close();
    await fx.session.handleText(text({ messageId: "m-late", text: "late" }));
    expect(fx.paseo.sends).toHaveLength(0);
    expect(await fx.session.markNotified("x")).toBe(false);
  });
});

function timelineEntry(seq: number, type: "user_message" | "assistant_message" | "reasoning" = "assistant_message"): TimelinePage["entries"][number] {
  return { provider: "codex", item: { type, text: `message-${seq}` }, timestamp: "2026-10-19T10:00:00Z", seqStart: seq, seqEnd: seq, sourceSeqRanges: [{ startSeq: seq, endSeq: seq }], collapsed: [] };
}

/** 一页「正在跑」的时间线：观测据此建立未结束的轮次。 */
function activeTurnPage(): TimelinePage {
  return timelinePage(
    [{ provider: "codex", turnId: "t1", timestamp: "now", seqStart: 1, seqEnd: 1, sourceSeqRanges: [], collapsed: [], item: { type: "assistant_message", text: "进展" } } as TimelinePage["entries"][number]],
    { agent: { title: "会话", status: "running", activeTurn: { turnId: "t1" } } as TimelinePage["agent"] },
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
    expect(fx.paseo.sends.map((s) => s.text)).toEqual(["/helpful", "/historymore", "/compact", "帮助"]);
    for (const command of ["/help bad", "/history bad", "/help", "/history"]) await fx.session.handleText(text({ text: command }));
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
    expect(fx.session.isCurrentScope(scope)).toBe(false);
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
    expect(restored.isCurrentScope(old)).toBe(false);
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


it("failed switch releases old observation and registers the restored binding with a new scope", async () => {
  const fx = await boundFixture();
  const oldScope = fx.session.currentScope()!;
  const binding = (await createFileStore(fx.storePath).load()).binding!;
  await fx.session.handleCardAction({
    messageId: binding.pickerMessageId!,
    chatId: CHAT,
    action: { action: "select_agent", agentId: "missing", pickerRevision: binding.pickerRevision },
  });
  await vi.waitFor(() => expect(fx.feishu.texts.at(-1)?.text).toContain("未切换"));
  expect((fx.session.currentScope()?.agentId ?? null)).toBe("a1");
  expect(fx.session.isCurrentScope(oldScope)).toBe(false);
  expect(fx.paseo.subscriptions).toBe(2);
  expect(fx.paseo.releases).toBe(1);
  await fx.session.close();
  expect(fx.paseo.releases).toBe(2);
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
    await vi.waitFor(() => expect(fx.session.liveReplies.isTurnActive(fx.session.currentScope())).toBe(true));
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

    // 本轮结束 → 只推第一条；剩下的留在队首等下一次。
    const agentId = fx.session.currentScope()!.agentId;
    fx.session.flushQueue(agentId);
    // 出队是「发送成功之后」才落盘的，等到队列本身变了才算这次推送结束。
    await vi.waitFor(async () => {
      const after = await createFileStore(fx.storePath).load();
      expect(after.queue[agentId]?.map((q) => q.text)).toEqual(["第二件"]);
    });
    expect(fx.paseo.sends[0]).toMatchObject({ text: "第一件" });
  });

  it("keeps the message at the head when the send fails", async () => {
    const fx = await busyFixture();
    await fx.session.handleText(text({ messageId: "q1", text: "别丢" }));
    fx.paseo.sendQueue.push({ ok: false, reason: "unknown" });
    fx.session.flushQueue(fx.session.currentScope()!.agentId);
    await vi.waitFor(() => expect(fx.feishu.texts.at(-1)?.text).toContain("仍保留在队列中"));
    const st = await createFileStore(fx.storePath).load();
    expect(st.queue[fx.session.currentScope()!.agentId]?.map((q) => q.text)).toEqual(["别丢"]);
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
