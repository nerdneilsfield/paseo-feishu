import { describe, expect, it, vi } from "vitest";
import type { AgentPermissionResponse } from "@getpaseo/protocol/agent-types";
import { createCardBuilders } from "../server/cards.js";
import { emptyState } from "../server/contracts.js";
import type {
  ActiveTurnBehavior,
  AgentSummary,
  CardResponse,
  FeishuCard,
  FeishuPort,
  IncomingCardAction,
  IncomingText,
  PaseoPort,
  PendingPermission,
  PersistedState,
  PrecheckResult,
  RespondPermissionResult,
  SendOptions,
  SendResult,
  SessionController,
  SessionDeps,
  ShellJob,
  StatusSnapshot,
  Store,
  TimelineEvent,
  TimelinePage,
  WorkspaceSummary,
} from "../server/contracts.js";
import { createSession } from "../server/session.js";
import { fakeShell, type FakeShell } from "./fake-shell.js";

const OWNER = "ou_owner";
const CHAT = "chat_dm";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function agentSummary(over: Partial<AgentSummary> & { id: string }): AgentSummary {
  return {
    title: `Title ${over.id}`,
    provider: "codex",
    cwdLabel: `dir/${over.id}`,
    status: "idle",
    archived: false,
    lastActivityAt: 100,
    pendingCount: 0,
    workspaceId: "w1",
    ...over,
  };
}

function page(
  over: Partial<TimelinePage> = {},
  text = "",
  turnId: string | null = "t1",
  running = false,
): TimelinePage {
  return {
    requestId: "req-tl",
    agentId: over.agentId ?? "a1",
    agent:
      over.agent !== undefined
        ? over.agent
        : ({
            title: "Agent A",
            status: running ? "running" : "idle",
            ...(running && turnId !== null ? { activeTurn: { turnId } } : {}),
            pendingPermissions: [],
          } as unknown as TimelinePage["agent"]),
    direction: "tail",
    projection: "projected",
    epoch: over.epoch ?? "e1",
    reset: false,
    staleCursor: false,
    gap: false,
    window: { minSeq: 1, maxSeq: 10, nextSeq: 11 },
    startCursor: { epoch: over.epoch ?? "e1", seq: 1 },
    endCursor: { epoch: over.epoch ?? "e1", seq: 1 },
    hasOlder: false,
    hasNewer: false,
    error: null,
    entries: text
      ? [
          {
            provider: "codex",
            turnId: turnId ?? undefined,
            timestamp: "now",
            seqStart: 1,
            seqEnd: 1,
            sourceSeqRanges: [],
            collapsed: [],
            item: { type: "assistant_message", text },
          },
        ]
      : [],
    ...over,
  };
}

function extractBtnToken(card: Record<string, unknown>, label: string): string {
  const out: Array<{ label: string; t?: string }> = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (!node || typeof node !== "object") return;
    const obj = node as Record<string, unknown>;
    if (obj["tag"] === "button") {
      const behaviors = obj["behaviors"] as Array<{ type?: string; value?: { t?: string } }> | undefined;
      const textObj = obj["text"] as { content?: string } | undefined;
      const t = behaviors?.find((b) => b.type === "callback")?.value?.t;
      if (t) out.push({ label: textObj?.content ?? "", t });
    }
    if (obj["elements"]) walk(obj["elements"]);
    if (obj["columns"]) walk(obj["columns"]);
  };
  walk((card as { body?: { elements?: unknown } }).body?.elements);
  const found = out.find((b) => b.label === label);
  if (!found?.t) throw new Error(`missing token for ${label}`);
  return found.t;
}

class MemStore implements Store {
  state: PersistedState;
  saveCalls = 0;
  saveBehavior: ((next: PersistedState) => boolean | Promise<boolean>) | null = null;

  constructor(initial: PersistedState = emptyState()) {
    this.state = structuredClone(initial);
  }
  async load(): Promise<PersistedState> {
    return structuredClone(this.state);
  }
  async save(next: PersistedState): Promise<void> {
    this.saveCalls += 1;
    if (this.saveBehavior) {
      const ok = await this.saveBehavior(structuredClone(next));
      if (!ok) throw new Error("disk full (simulated save failure)");
    }
    this.state = structuredClone(next);
  }
}

type ReceiptEntry = { state: "pending" | "completed"; activeTurnBehavior: ActiveTurnBehavior };
class ControlledPaseo implements PaseoPort {
  private _ready = true;
  private connListeners = new Set<(connected: boolean) => void>();
  agents = new Map<string, AgentSummary>();
  workspaces: WorkspaceSummary[] = [];
  pendings = new Map<string, PendingPermission[]>();
  listeners = new Map<string, (e: TimelineEvent) => void>();
  readyBehavior: ((agentId: string) => Promise<void>) | null = null;
  readCalls: Array<{ agentId: string; opts: unknown }> = [];
  readBehavior: ((agentId: string, opts: unknown) => Promise<TimelinePage>) | null = null;
  precheckCalls: Array<{ agentId: string; options?: SendOptions }> = [];
  precheckBehavior: ((agentId: string, options?: SendOptions) => Promise<PrecheckResult>) | null = null;
  sends: Array<{
    kind: "dispatch" | "direct";
    agentId: string;
    text: string;
    behavior?: ActiveTurnBehavior;
    messageId?: string;
    options?: SendOptions;
  }> = [];
  providerExecutions: Array<{ agentId: string; text: string; messageId?: string }> = [];
  receipts: Map<string, ReceiptEntry> | null = null;
  sendBehavior:
    | ((
        kind: "dispatch" | "direct",
        agentId: string,
        text: string,
        behavior?: ActiveTurnBehavior,
        options?: SendOptions,
      ) => Promise<SendResult>)
    | null = null;
  sendQueue: SendResult[] = [];
  responds: Array<{ agentId: string; requestId: string; response: AgentPermissionResponse }> = [];
  respondBehavior:
    | ((agentId: string, requestId: string, response: AgentPermissionResponse) => Promise<RespondPermissionResult>)
    | null = null;

  constructor(initialReady = true) {
    this._ready = initialReady;
  }

  get ready(): boolean {
    return this._ready;
  }
  set ready(next: boolean) {
    if (this._ready === next) return;
    this._ready = next;
    for (const cb of [...this.connListeners]) cb(next);
  }

  isReady(): boolean {
    return this._ready;
  }
  onConnectionState(listener: (connected: boolean) => void): () => void {
    this.connListeners.add(listener);
    listener(this._ready);
    return () => this.connListeners.delete(listener);
  }
  async readStatus(): Promise<StatusSnapshot> {
    return {
      daemon: null,
      daemonError: null,
      host: {
        hostname: "h",
        platform: "linux",
        cpuCount: 2,
        loadAvg: [0, 0, 0],
        totalMemBytes: 1,
        freeMemBytes: 1,
        uptimeSec: 1,
      },
      paseoConnected: this._ready,
      pluginRssBytes: 1,
    };
  }
  async listAgents(): Promise<AgentSummary[]> {
    return [...this.agents.values()];
  }
  async listWorkspaces(): Promise<WorkspaceSummary[]> {
    if (this.workspaces.length > 0) return this.workspaces;
    return [
      {
        id: "w1",
        name: "w1",
        projectName: "",
        agents: [...this.agents.values()],
        directory: "/tmp/ws-a1",
      },
    ];
  }
  subscribeTimeline(agentId: string, handler: (event: TimelineEvent) => void) {
    this.listeners.set(agentId, handler);
    const ready = this.readyBehavior ? this.readyBehavior(agentId) : Promise.resolve();
    return Object.assign(
      () => {
        if (this.listeners.get(agentId) === handler) this.listeners.delete(agentId);
      },
      { ready, subscriptionId: `sub-${agentId}`, release: async () => {} },
    );
  }
  emitTimeline(agentId: string, event: TimelineEvent["event"]): void {
    this.listeners.get(agentId)?.({ agentId, event } as TimelineEvent);
  }
  async readTimeline(agentId: string, opts: unknown): Promise<TimelinePage> {
    this.readCalls.push({ agentId, opts });
    if (this.readBehavior) return this.readBehavior(agentId, opts);
    return page({ agentId });
  }
  async refreshAgent(agentId: string): Promise<AgentSummary | null> {
    return this.agents.get(agentId) ?? null;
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
  dropNextDispatch = false;
  async dispatchSend(
    agentId: string,
    text: string,
    behavior?: ActiveTurnBehavior,
    messageId?: string,
  ): Promise<SendResult> {
    this.sends.push({ kind: "dispatch", agentId, text, behavior, ...(messageId ? { messageId } : {}) });
    if (this.dropNextDispatch) {
      this.dropNextDispatch = false;
      this.ready = false;
      return { ok: false, reason: "not_connected" };
    }
    if (!this._ready) return { ok: false, reason: "not_connected" };
    if (this.receipts && messageId) {
      const normalizedBehavior: ActiveTurnBehavior = behavior ?? "interrupt";
      const key = `${agentId}:${messageId}`;
      const existing = this.receipts.get(key);
      if (existing) {
        if (existing.state === "completed") {
          return existing.activeTurnBehavior === normalizedBehavior ? { ok: true } : { ok: false, reason: "unknown" };
        }
        return { ok: false, reason: "unknown" };
      }
      const res = this.sendBehavior
        ? await this.sendBehavior("dispatch", agentId, text, behavior)
        : (this.sendQueue.shift() ?? { ok: true as const });
      if (!this.receipts.has(key)) {
        this.receipts.set(key, {
          state: res.ok ? "completed" : "pending",
          activeTurnBehavior: normalizedBehavior,
        });
      }
      this.providerExecutions.push({ agentId, text, messageId });
      return res;
    }
    if (this.sendBehavior) {
      const res = await this.sendBehavior("dispatch", agentId, text, behavior);
      this.providerExecutions.push({ agentId, text, ...(messageId ? { messageId } : {}) });
      return res;
    }
    const res = this.sendQueue.shift() ?? { ok: true };
    this.providerExecutions.push({ agentId, text, ...(messageId ? { messageId } : {}) });
    return res;
  }
  async send(
    agentId: string,
    text: string,
    behavior?: ActiveTurnBehavior,
    options?: SendOptions,
  ): Promise<SendResult> {
    const messageId = (options as { messageId?: string } | undefined)?.messageId;
    this.sends.push({
      kind: "direct",
      agentId,
      text,
      behavior,
      ...(messageId ? { messageId } : {}),
      ...(options ? { options } : {}),
    });
    if (!this._ready) return { ok: false, reason: "not_connected" };
    if (this.receipts && messageId) {
      const normalizedBehavior: ActiveTurnBehavior = behavior ?? "interrupt";
      const key = `${agentId}:${messageId}`;
      const existing = this.receipts.get(key);
      if (existing) {
        if (existing.state === "completed") {
          return existing.activeTurnBehavior === normalizedBehavior ? { ok: true } : { ok: false, reason: "unknown" };
        }
        return { ok: false, reason: "unknown" };
      }
      const res = this.sendBehavior
        ? await this.sendBehavior("direct", agentId, text, behavior, options)
        : (this.sendQueue.shift() ?? { ok: true as const });
      if (!this.receipts.has(key)) {
        this.receipts.set(key, {
          state: res.ok ? "completed" : "pending",
          activeTurnBehavior: normalizedBehavior,
        });
      }
      this.providerExecutions.push({ agentId, text, messageId });
      return res;
    }
    if (this.sendBehavior) {
      const res = await this.sendBehavior("direct", agentId, text, behavior, options);
      this.providerExecutions.push({ agentId, text, ...(messageId ? { messageId } : {}) });
      return res;
    }
    const res = this.sendQueue.shift() ?? { ok: true };
    this.providerExecutions.push({ agentId, text, ...(messageId ? { messageId } : {}) });
    return res;
  }
  async respondToPermission(
    agentId: string,
    requestId: string,
    response: AgentPermissionResponse,
  ): Promise<RespondPermissionResult> {
    this.responds.push({ agentId, requestId, response });
    if (this.respondBehavior) return this.respondBehavior(agentId, requestId, response);
    const list = this.pendings.get(agentId) ?? [];
    this.pendings.set(
      agentId,
      list.filter((p) => p.requestId !== requestId),
    );
    return { ok: true };
  }
  async close(): Promise<void> {}
}

class ControlledFeishu implements FeishuPort {
  seq = 0;
  texts: Array<{ chatId: string; text: string }> = [];
  cards: Array<{ messageId: string; chatId: string; card: FeishuCard }> = [];
  updates: Array<{ messageId: string; card: FeishuCard }> = [];
  sendCardBehavior: ((chatId: string, card: FeishuCard) => Promise<string>) | null = null;
  updateCardBehavior: ((messageId: string, card: FeishuCard) => Promise<void>) | null = null;

  async sendText(chatId: string, text: string): Promise<void> {
    this.texts.push({ chatId, text });
  }
  async sendCard(chatId: string, card: FeishuCard): Promise<string> {
    if (this.sendCardBehavior) return this.sendCardBehavior(chatId, card);
    const messageId = `msg-${++this.seq}`;
    this.cards.push({ messageId, chatId, card });
    return messageId;
  }
  async updateCard(messageId: string, card: FeishuCard): Promise<void> {
    if (this.updateCardBehavior) return this.updateCardBehavior(messageId, card);
    this.updates.push({ messageId, card });
  }
}

function incoming(text: string, messageId = `m-${Math.random().toString(36).slice(2)}`): IncomingText {
  return { messageId, chatId: CHAT, text };
}

function makeToolPerm(id = "req-1", agentId = "a1", over: Partial<PendingPermission> = {}): PendingPermission {
  return {
    requestId: id,
    agentId,
    kind: "tool",
    title: "Run cmd",
    summary: "npm test",
    actions: [
      { id: "allow", label: "允许本次", behavior: "allow", variant: "primary", synthetic: true },
      { id: "deny", label: "拒绝", behavior: "deny", synthetic: true },
    ],
    mappable: true,
    ...over,
  };
}

function makePlanPerm(id = "req-plan", agentId = "a1"): PendingPermission {
  return {
    requestId: id,
    agentId,
    kind: "plan",
    title: "ExitPlanMode",
    summary: "Plan ready",
    planText: "Step 1",
    actions: [
      { id: "allow", label: "Implement", behavior: "allow", variant: "primary" },
      { id: "deny", label: "Reject", behavior: "deny" },
    ],
    mappable: true,
  };
}

const stackStores = new WeakMap<SessionController, MemStore>();

async function createBoundStack(opts: {
  agentId?: string | null;
  persisted?: PersistedState;
  deps?: Partial<SessionDeps>;
  agents?: AgentSummary[];
  initialReady?: boolean;
  shell?: FakeShell;
  setupPaseo?: (paseo: ControlledPaseo) => void;
  setupStore?: (store: MemStore) => void;
  setupFeishu?: (feishu: ControlledFeishu) => void;
} = {}) {
  const persisted = opts.persisted ?? emptyState();
  if (opts.agentId !== null) {
    const aid = opts.agentId ?? "a1";
    persisted.binding = persisted.binding ?? {
      chatId: CHAT,
      openId: OWNER,
      agentId: aid,
      bindingRevision: 1,
      pickerMessageId: "pick-0",
      pickerRevision: 1,
      pickerWorkspaceId: null,
    };
  }
  const store = new MemStore(persisted);
  opts.setupStore?.(store);
  const paseo = new ControlledPaseo(opts.initialReady ?? true);
  for (const a of opts.agents ?? [agentSummary({ id: "a1" }), agentSummary({ id: "a2" })]) {
    paseo.agents.set(a.id, a);
  }
  opts.setupPaseo?.(paseo);
  const feishu = new ControlledFeishu();
  opts.setupFeishu?.(feishu);
  const shell = opts.shell ?? fakeShell();
  const session = await createSession({
    ownerOpenId: OWNER,
    store,
    paseo,
    feishu,
    cards: createCardBuilders(),
    shell,
    defaultCwd: "/tmp/default",
    idleFlushDelayMs: 40,
    advanceBusyBackoffMs: 40,
    advancePrecheckBackoffMs: 40,
    advanceSaveBackoffMs: 40,
    timelineReadIntervalMs: 5,
    cardWriteIntervalMs: 5,
    readTimelineTimeoutMs: 60,
    readFinalTextTimeoutMs: 60,
    cardWriteTimeoutMs: 60,
    pickerWriteTimeoutMs: 60,
    observationReadyTimeoutMs: 60,
    historyPageTimeoutMs: 60,
    shellPollMs: 5,
    ...opts.deps,
  });
  stackStores.set(session, store);
  return { session, store, paseo, feishu, shell, sends: paseo.sends };
}

async function switchTo(
  session: SessionController,
  paseo: ControlledPaseo,
  feishu: ControlledFeishu,
  targetAgentId: string,
  pickerMsgId?: string,
  pickerRev?: number,
): Promise<void> {
  const store = stackStores.get(session);
  if (!pickerMsgId) {
    const before = feishu.cards.length;
    await session.handleText(incoming("/sessions"));
    await vi.waitFor(() => expect(feishu.cards.length).toBeGreaterThan(before));
    const cardId = feishu.cards.at(-1)!.messageId;
    if (store) {
      await vi.waitFor(() => expect(store.state.binding?.pickerMessageId).toBe(cardId));
    }
  }
  const updatesBefore = feishu.updates.length;
  const latestCard = feishu.cards.at(-1)!;
  const msgId = pickerMsgId ?? latestCard.messageId;
  const vals: Array<Record<string, unknown>> = [];
  const walk = (n: unknown): void => {
    if (Array.isArray(n)) {
      for (const x of n) walk(x);
      return;
    }
    if (!n || typeof n !== "object") return;
    const o = n as Record<string, unknown>;
    if (o["tag"] === "button") {
      const b = o["behaviors"] as Array<{ type?: string; value?: Record<string, unknown> }> | undefined;
      const v = b?.find((x) => x.type === "callback")?.value;
      if (v) vals.push(v);
    }
    if (o["elements"]) walk(o["elements"]);
    if (o["columns"]) walk(o["columns"]);
  };
  walk(latestCard.card);
  const workspaces = await paseo.listWorkspaces();
  const holder = workspaces.find((w) => w.agents.some((a) => a.id === targetAgentId));
  const actualRev = pickerRev ?? store?.state.binding?.pickerRevision ?? Number(vals[0]?.["pickerRevision"] ?? 1);
  const wsBtn = vals.find((v) => v["action"] === "select_workspace" && v["workspaceId"] === holder?.id);
  if (wsBtn) {
    await session.handleCardAction({
      messageId: msgId,
      chatId: CHAT,
      action: { action: "select_workspace", workspaceId: holder!.id, pickerRevision: actualRev },
    });
    if (store) {
      await vi.waitFor(() => expect(store.state.binding?.pickerWorkspaceId).toBe(holder!.id));
    } else {
      await vi.waitFor(() => expect(feishu.updates.length).toBeGreaterThan(updatesBefore));
    }
  }
  const selectRes = await session.handleCardAction({
    messageId: msgId,
    chatId: CHAT,
    action: { action: "select_agent", agentId: targetAgentId, pickerRevision: actualRev },
  });
  expect(selectRes.toast.type).toBe("loading");
  await vi.waitFor(() => expect(session.currentScope()?.agentId).toBe(targetAgentId));
}

describe("session executor acceptance T01-T30 & V4", () => {
  it("T01: dispatchSend returning unknown deletes inFlight, never retries m1, marks view unknown, and sends m2 once ready", async () => {
    const s = await createBoundStack();
    s.paseo.readBehavior = async () => page({}, "run", "t0", true);
    await s.session.idle();

    await s.session.handleText(incoming("m1-text", "m1"));
    await s.session.handleText(incoming("m2-text", "m2"));
    expect(s.store.state.queue["a1"]?.map((q) => q.text)).toEqual(["m1-text", "m2-text"]);

    s.paseo.readBehavior = async () => page({});
    s.paseo.sendBehavior = async () => ({ ok: false, reason: "unknown" });
    s.session.onTurnEnded("a1", "A1", "t0", { kind: "completed" });
    await vi.waitFor(() =>
      expect(s.feishu.texts.some((t) => t.text.includes("未自动重发"))).toBe(true),
    );
    expect(s.store.state.inFlight["a1"]).toBeUndefined();
    expect(s.sends.filter((x) => x.text === "m1-text")).toHaveLength(1);

    // 之后恢复正常返回时，仅发送 m2-text，绝不重发 m1-text
    s.paseo.sendBehavior = async () => ({ ok: true });
    await vi.waitFor(() => expect(s.sends.some((x) => x.text === "m2-text")).toBe(true));
    await s.session.idle();
    expect(s.sends.map((x) => x.text)).toEqual(["m1-text", "m2-text"]);
    await s.session.close();
  });

  it("T02: in-flight dispatchSend(m1) receives hookTurnStarted(t1) -> hookTurnEnded(t1), seals in step, and doneSend(m1, ok) advances m2", async () => {
    const s = await createBoundStack();
    s.paseo.readBehavior = async () => page({}, "init", "t0", true);
    await s.session.idle();

    await s.session.handleText(incoming("m1", "id-1"));
    await s.session.handleText(incoming("m2", "id-2"));

    const m1Gate = deferred<SendResult>();
    s.paseo.readBehavior = async () => page({});
    s.paseo.sendBehavior = async (_kind, _aid, text) => {
      if (text === "m1") return m1Gate.promise;
      return { ok: true };
    };

    s.session.onTurnEnded("a1", "A1", "t0", { kind: "completed" });
    await vi.waitFor(() => expect(s.sends.map((x) => x.text)).toEqual(["m1"]));

    // dispatchSend(m1) 在途期间到达 t1 开始与结束：当步封口 t1
    s.session.onTurnStarted("a1", "A1", "t1");
    s.session.onTurnEnded("a1", "A1", "t1", { kind: "completed" });

    // m1 结束回来：写槽释槽当步立即推 m2
    m1Gate.resolve({ ok: true });
    await vi.waitFor(() => expect(s.sends.map((x) => x.text)).toEqual(["m1", "m2"]));
    await s.session.close();
  });

  it("T03-T04: archived clears queued m2 leaving inFlight m1; doneSend ok vs rejected settle accurately", async () => {
    // T03: ok -> accepted & possible unarchive warning
    const s1 = await createBoundStack();
    s1.paseo.readBehavior = async () => page({}, "r", "t0", true);
    await s1.session.idle();
    await s1.session.handleText(incoming("m1", "id-1"));
    await s1.session.handleText(incoming("m2", "id-2"));
    const gateOk = deferred<SendResult>();
    s1.paseo.readBehavior = async () => page({});
    s1.paseo.sendBehavior = async () => gateOk.promise;
    s1.session.onTurnEnded("a1", "A1", "t0", { kind: "completed" });
    await vi.waitFor(() => expect(s1.sends).toHaveLength(1));

    s1.session.onAgentArchived("a1", "A1");
    await vi.waitFor(() =>
      expect(s1.feishu.texts.some((t) => t.text.includes("有 1 条消息在归档前已开始发送"))).toBe(true),
    );
    expect(s1.store.state.queue["a1"]).toBeUndefined();
    expect(s1.store.state.inFlight["a1"]?.text).toBe("m1");

    gateOk.resolve({ ok: true });
    await s1.session.idle();
    expect(s1.store.state.inFlight["a1"]).toBeUndefined();
    expect(s1.feishu.texts.some((t) => t.text.includes("可能已自动取消归档"))).toBe(true);
    await s1.session.close();

    // T04: rejected -> deleted cleanly & honest unsent message
    const s2 = await createBoundStack();
    s2.paseo.readBehavior = async () => page({}, "r", "t0", true);
    await s2.session.idle();
    await s2.session.handleText(incoming("m1", "id-1"));
    await s2.session.handleText(incoming("m2", "id-2"));
    const gateRej = deferred<SendResult>();
    s2.paseo.readBehavior = async () => page({});
    s2.paseo.sendBehavior = async () => gateRej.promise;
    s2.session.onTurnEnded("a1", "A1", "t0", { kind: "completed" });
    await vi.waitFor(() => expect(s2.sends).toHaveLength(1));

    s2.session.onAgentArchived("a1", "A1");
    await vi.waitFor(() => expect(s2.feishu.texts.some((t) => t.text.includes("m2"))).toBe(true));

    gateRej.resolve({ ok: false, reason: "rejected" });
    await s2.session.idle();
    expect(s2.store.state.inFlight["a1"]).toBeUndefined();
    expect(s2.feishu.texts.some((t) => t.text.includes("被 Paseo 拒绝") && t.text.includes("未发送"))).toBe(true);
    await s2.session.close();
  });

  it("T05-T06: respondPermission mismatch hook writes resolved_elsewhere; unconfirmed writes neutral card", async () => {
    const s = await createBoundStack();
    await s.session.idle();

    // T05
    const r5 = makeToolPerm("req-t05", "a1");
    s.paseo.pendings.set("a1", [r5]);
    s.session.onPermissionRequested("a1", "A1", r5);
    await s.session.idle();
    const msg5 = s.feishu.cards.at(-1)!;
    const allow5 = extractBtnToken(msg5.card, "允许本次");
    const gate5 = deferred<RespondPermissionResult>();
    s.paseo.respondBehavior = async () => gate5.promise;
    await s.session.handleCardAction({
      messageId: msg5.messageId,
      chatId: CHAT,
      action: { action: "permission_action", t: allow5 },
    });
    await vi.waitFor(() => expect(s.paseo.responds).toHaveLength(1));

    s.paseo.pendings.set("a1", []);
    s.session.onPermissionResolved("a1", "A1", "req-t05", { behavior: "deny" });
    gate5.resolve({ ok: false, reason: "failed" }); // simulate local timeout
    await s.session.idle();
    expect(s.store.state.decidedPermissions["req-t05"]?.decision).toBe("resolved_elsewhere");
    expect(JSON.stringify(s.feishu.updates.at(-1)!.card)).toContain("已在 Paseo 处理");

    // T06
    const r6 = makeToolPerm("req-t06", "a1");
    s.paseo.pendings.set("a1", [r6]);
    s.session.onPermissionRequested("a1", "A1", r6);
    await s.session.idle();
    const msg6 = s.feishu.cards.at(-1)!;
    const allow6 = extractBtnToken(msg6.card, "允许本次");
    s.paseo.pendings.set("a1", []);
    s.paseo.respondBehavior = async () => ({ ok: false, reason: "unconfirmed" });
    await s.session.handleCardAction({
      messageId: msg6.messageId,
      chatId: CHAT,
      action: { action: "permission_action", t: allow6 },
    });
    await s.session.idle();
    expect(s.store.state.decidedPermissions["req-t06"]?.decision).toBe("unconfirmed");
    const card6Json = JSON.stringify(s.feishu.updates.at(-1)!.card);
    expect(card6Json).toContain("Paseo · 已处理");
    expect(card6Json).toContain("请求已处理，结果待核对");
    await s.session.close();
  });

  it("T07: op2 retry stays isolated under activeOpId when prior op1 failed and during op2 external/stale clicks", async () => {
    const s = await createBoundStack();
    await s.session.idle();
    const r = makeToolPerm("req-t07", "a1");
    s.paseo.pendings.set("a1", [r]);
    s.session.onPermissionRequested("a1", "A1", r);
    await s.session.idle();
    const cardMsg = s.feishu.cards.at(-1)!;
    const allow1 = extractBtnToken(cardMsg.card, "允许本次");

    // op1 fails -> card rotates to fresh allow2
    s.paseo.respondBehavior = async () => ({ ok: false, reason: "failed" });
    await s.session.handleCardAction({
      messageId: cardMsg.messageId,
      chatId: CHAT,
      action: { action: "permission_action", t: allow1 },
    });
    await s.session.idle();
    const allow2 = extractBtnToken(s.feishu.updates.at(-1)!.card, "允许本次");
    const deny2 = extractBtnToken(s.feishu.updates.at(-1)!.card, "拒绝");

    // Start retry op2 gated -> duplicate clicks and matching ambiguous resolved hooks must not reset activeOpId === op2
    const gate2 = deferred<RespondPermissionResult>();
    s.paseo.respondBehavior = async () => gate2.promise;
    await s.session.handleCardAction({
      messageId: cardMsg.messageId,
      chatId: CHAT,
      action: { action: "permission_action", t: allow2 },
    });
    await vi.waitFor(() => expect(s.paseo.responds).toHaveLength(2));

    const oppositeClick = await s.session.handleCardAction({
      messageId: cardMsg.messageId,
      chatId: CHAT,
      action: { action: "permission_action", t: deny2 },
    });
    expect(oppositeClick.toast.content).toContain("处理");

    // Ambiguous resolved hook without full resolution stays waiting on op2's directed reply
    s.session.onPermissionResolved("a1", "A1", "req-t07");
    await new Promise((r) => setTimeout(r, 15));
    expect(s.store.state.decidedPermissions["req-t07"]).toBeUndefined();

    s.paseo.pendings.set("a1", []);
    gate2.resolve({ ok: true });
    await s.session.idle();
    expect(s.store.state.decidedPermissions["req-t07"]?.decision).toBe("allow");
    expect(s.paseo.responds).toHaveLength(2);

    // Late op1 failure returning AFTER external mismatch settled rec (activeOpId already cleared) is ignored cleanly
    const rLate = makeToolPerm("req-t07-late", "a1");
    s.paseo.pendings.set("a1", [rLate]);
    s.session.onPermissionRequested("a1", "A1", rLate);
    await s.session.idle();
    const lateCard = s.feishu.cards.at(-1)!;
    const lateAllow = extractBtnToken(lateCard.card, "允许本次");
    const gateLate = deferred<RespondPermissionResult>();
    s.paseo.respondBehavior = async () => gateLate.promise;
    await s.session.handleCardAction({
      messageId: lateCard.messageId,
      chatId: CHAT,
      action: { action: "permission_action", t: lateAllow },
    });
    await vi.waitFor(() => expect(s.paseo.responds).toHaveLength(3));

    // External mismatch settles rec & clears activeOpId
    s.paseo.pendings.set("a1", []);
    s.session.onPermissionResolved("a1", "A1", "req-t07-late", { behavior: "deny" });
    await vi.waitFor(() =>
      expect(s.store.state.decidedPermissions["req-t07-late"]?.decision).toBe("resolved_elsewhere"),
    );
    const updatesAfterSettle = s.feishu.updates.length;
    const textsAfterSettle = s.feishu.texts.length;

    // Late op1 failure must NOT overwrite card, rotate tokens, or emit failure text
    gateLate.resolve({ ok: false, reason: "failed" });
    await s.session.idle();
    expect(s.store.state.decidedPermissions["req-t07-late"]?.decision).toBe("resolved_elsewhere");
    expect(s.feishu.updates).toHaveLength(updatesAfterSettle);
    expect(s.feishu.texts).toHaveLength(textsAfterSettle);
    await s.session.close();
  });

  it("T08-T10: followUpWait ignores stale turns, survives disconnect until reconnect ready, and appends new queue items in FIFO order", async () => {
    const s = await createBoundStack({ deps: { idleFlushDelayMs: 60 } });
    await s.session.idle();
    // Pre-mark an earlier turn ended/notified
    s.session.onTurnStarted("a1", "A1", "t-old");
    s.session.onTurnEnded("a1", "A1", "t-old", { kind: "completed" });
    await s.session.idle();

    const plan = makePlanPerm("req-t08", "a1");
    s.paseo.pendings.set("a1", [plan]);
    s.session.onPermissionRequested("a1", "A1", plan);
    await s.session.idle();
    const cardMsg = s.feishu.cards.at(-1)!;
    const allowTok = extractBtnToken(cardMsg.card, "Implement");

    await s.session.handleText(incoming("m1", "q1"));
    await s.session.handleText(incoming("m2", "q2"));

    // Approve plan -> arms followUpWait
    await s.session.handleCardAction({
      messageId: cardMsg.messageId,
      chatId: CHAT,
      action: { action: "permission_action", t: allowTok },
    });
    await vi.waitFor(() => expect(s.paseo.responds).toHaveLength(1));

    // T08: stale duplicate hookTurnEnded & stale hookTurnStarted(t-old) must NOT clear followUpWait
    s.session.onTurnEnded("a1", "A1", "t-old", { kind: "completed" });
    s.session.onTurnStarted("a1", "A1", "t-old");
    expect(s.sends).toHaveLength(0);

    // T10: new queue message during followUpWait appends at tail [m1, m2, m3]
    await s.session.handleText(incoming("m3", "q3"));
    expect(s.store.state.queue["a1"]?.map((q) => q.text)).toEqual(["m1", "m2", "m3"]);
    expect(s.sends).toHaveLength(0);

    // T09: disconnect while followUpWaitDue expires -> holds until reconnect snapshot ready
    s.paseo.ready = false;
    await new Promise((r) => setTimeout(r, 90)); // wait past 60ms idleFlushDelayMs while offline
    expect(s.sends).toHaveLength(0);

    // Reconnect while m1 triggers a running turn so we verify strict m1 -> m2 -> m3 FIFO order
    s.paseo.sendBehavior = async () => {
      s.paseo.readBehavior = async () => page({}, "running m1", "t-next", true);
      s.session.onTurnStarted("a1", "A1", "t-next");
      return { ok: true };
    };
    s.paseo.ready = true;
    await vi.waitFor(() => expect(s.sends.map((x) => x.text)).toEqual(["m1"]));
    expect(s.store.state.queue["a1"]?.map((q) => q.text)).toEqual(["m2", "m3"]);
    await s.session.close();
  });

  it("T11-T12: snapshot skips overwriting in_flight request; A->B->A reuses RequestRecord and overwrites expired switched card", async () => {
    const s = await createBoundStack();
    const rawR1 = {
      id: "req-t11",
      provider: "codex",
      kind: "tool",
      name: "exec",
      title: "Run",
      description: "ls",
      actions: [
        { id: "allow", label: "允许本次", behavior: "allow" },
        { id: "deny", label: "拒绝", behavior: "deny" },
      ],
    };
    const snapR1 = () =>
      page({ agent: { title: "A1", status: "idle", pendingPermissions: [rawR1] } as unknown as TimelinePage["agent"] });
    s.paseo.readBehavior = async () => snapR1();
    await s.session.idle();

    const r1Card = s.feishu.cards.find((c) => JSON.stringify(c.card).includes("允许本次"))!;
    const tok1 = extractBtnToken(r1Card.card, "允许本次");

    // T11: put req-t11 into in_flight, then trigger snapshot still containing req-t11 -> must not overwrite or duplicate card
    const gate = deferred<RespondPermissionResult>();
    s.paseo.respondBehavior = async () => gate.promise;
    const cardsBeforeSnap = s.feishu.cards.length;
    await s.session.handleCardAction({
      messageId: r1Card.messageId,
      chatId: CHAT,
      action: { action: "permission_action", t: tok1 },
    });
    await vi.waitFor(() => expect(s.paseo.responds).toHaveLength(1));

    s.paseo.emitTimeline("a1", { type: "timeline", provider: "codex", item: { type: "assistant_message", text: "hi" } });
    await new Promise((r) => setTimeout(r, 25));
    expect(s.feishu.cards).toHaveLength(cardsBeforeSnap);

    // Resolve T11
    s.paseo.pendings.set("a1", []);
    s.paseo.readBehavior = async () => page({});
    gate.resolve({ ok: true });
    await s.session.idle();
    expect(s.store.state.decidedPermissions["req-t11"]?.decision).toBe("allow");

    // T12: open r2 on A -> switch A->B (expires old card) -> switch B->A (re-issues fresh card with new token)
    const rawR2 = { ...rawR1, id: "req-t12" };
    s.paseo.pendings.set("a1", [makeToolPerm("req-t12", "a1")]);
    const snapR2 = () =>
      page({ agent: { title: "A1", status: "idle", pendingPermissions: [rawR2] } as unknown as TimelinePage["agent"] });
    s.paseo.readBehavior = async () => snapR2();
    s.session.onPermissionRequested("a1", "A1", makeToolPerm("req-t12", "a1"));
    await s.session.idle();
    const oldCardMsg = s.feishu.cards.at(-1)!;
    const oldTok = extractBtnToken(oldCardMsg.card, "允许本次");

    // Switch A -> B
    s.paseo.readBehavior = async (id) => (id === "a1" ? snapR2() : page({ agentId: id }));
    await switchTo(s.session, s.paseo, s.feishu, "a2");
    expect(
      s.feishu.updates.some(
        (u) => u.messageId === oldCardMsg.messageId && JSON.stringify(u.card).includes("Paseo · 请求已过期"),
      ),
    ).toBe(true);

    // Switch B -> A: backfills new clickable card for same RequestRecord
    const cardsBeforeBack = s.feishu.cards.length;
    await switchTo(s.session, s.paseo, s.feishu, "a1");
    await vi.waitFor(() =>
      expect(s.feishu.cards.slice(cardsBeforeBack).some((c) => JSON.stringify(c.card).includes("允许本次"))).toBe(true),
    );
    const newCardMsg = s.feishu.cards.slice(cardsBeforeBack).find((c) => JSON.stringify(c.card).includes("允许本次"))!;
    expect(newCardMsg.messageId).not.toBe(oldCardMsg.messageId);
    const newTok = extractBtnToken(newCardMsg.card, "允许本次");
    expect(newTok).not.toBe(oldTok);

    s.paseo.respondBehavior = null;
    await s.session.handleCardAction({
      messageId: newCardMsg.messageId,
      chatId: CHAT,
      action: { action: "permission_action", t: newTok },
    });
    await s.session.idle();
    expect(s.store.state.decidedPermissions["req-t12"]?.decision).toBe("allow");
    await s.session.close();
  });

  it("T13: hookArchived drops late timelineEvent(turn_started) & hookTurnStarted during active turn without marking busy", async () => {
    const s = await createBoundStack();
    s.paseo.readBehavior = async () => page({}, "working", "t1", true);
    await s.session.idle();

    s.session.onAgentArchived("a1", "A1");
    await s.session.idle();

    // Late stream & hook turn_started must be discarded
    s.paseo.emitTimeline("a1", { type: "turn_started", provider: "codex", turnId: "t-late" });
    s.session.onTurnStarted("a1", "A1", "t-late");
    await s.session.idle();

    // Queue-mode text must be rejected as archived, never queued
    await s.session.handleText(incoming("after-arch", "m-arch"));
    expect(s.sends).toHaveLength(0);
    expect(s.store.state.queue["a1"]).toBeUndefined();
    expect(s.feishu.texts.at(-1)?.text).toContain("已归档");
    await s.session.close();
  });

  it("T14-T15: hookPermissionResolved during switching settles A's request immediately; failed verifySwitch save rolls back binding", async () => {
    const s = await createBoundStack();
    await s.session.idle();

    const r = makeToolPerm("req-t14", "a1");
    s.paseo.pendings.set("a1", [r]);
    s.session.onPermissionRequested("a1", "A1", r);
    await s.session.idle();

    await s.session.handleText(incoming("/sessions"));
    await s.session.idle();
    const pick = s.feishu.cards.at(-1)!;
    const pickerRev1 = s.store.state.binding!.pickerRevision;
    await s.session.handleCardAction({
      messageId: pick.messageId,
      chatId: CHAT,
      action: { action: "select_workspace", workspaceId: "w1", pickerRevision: pickerRev1 },
    });
    await s.session.idle();

    // Hold verifySwitch in flight
    const origRefresh = s.paseo.refreshAgent.bind(s.paseo);
    const verifyGate = deferred<AgentSummary | null>();
    s.paseo.refreshAgent = async () => verifyGate.promise;
    await s.session.handleCardAction({
      messageId: pick.messageId,
      chatId: CHAT,
      action: { action: "select_agent", agentId: "a2", pickerRevision: pickerRev1 },
    });
    await new Promise((r) => setTimeout(r, 15));

    // T14: resolve A's permission during switching -> settles immediately
    s.paseo.pendings.set("a1", []);
    s.session.onPermissionResolved("a1", "A1", "req-t14", { behavior: "allow" });
    await new Promise((r) => setTimeout(r, 15));
    expect(s.store.state.decidedPermissions["req-t14"]?.decision).toBe("resolved_elsewhere");

    // Fail switch to null/missing -> A remains intact
    s.paseo.refreshAgent = origRefresh;
    verifyGate.resolve(null);
    await s.session.idle();
    expect(s.session.currentScope()?.agentId).toBe("a1");

    // T15: verifySwitch passes agent refresh, but store.save fails -> binding rolls back to A
    await s.session.handleText(incoming("/sessions"));
    await s.session.idle();
    const pick2 = s.feishu.cards.at(-1)!;
    const pickerRev2 = s.store.state.binding!.pickerRevision;
    await s.session.handleCardAction({
      messageId: pick2.messageId,
      chatId: CHAT,
      action: { action: "select_workspace", workspaceId: "w1", pickerRevision: pickerRev2 },
    });
    await s.session.idle();
    s.store.saveBehavior = (next) => next.binding?.agentId !== "a2";
    await s.session.handleCardAction({
      messageId: pick2.messageId,
      chatId: CHAT,
      action: { action: "select_agent", agentId: "a2", pickerRevision: pickerRev2 },
    });
    await s.session.idle();
    expect(s.session.currentScope()?.agentId).toBe("a1");
    expect(s.store.state.binding?.agentId).toBe("a1");
    expect(s.feishu.texts.at(-1)?.text).toContain("状态写盘失败");
    await s.session.close();
  });

  it("T16: tool approval advances immediately without idleFlushDelayMs; plan wait precheck keeps requireIdle + abortIfPendingPermissions", async () => {
    // Use long idleFlushDelayMs (600ms) so immediate tool advance stands out vs plan followUpWait
    const s = await createBoundStack({ deps: { idleFlushDelayMs: 600, advanceBusyBackoffMs: 20 } });
    await s.session.idle();

    const tool = makeToolPerm("req-t16-tool", "a1");
    s.paseo.pendings.set("a1", [tool]);
    s.session.onPermissionRequested("a1", "A1", tool);
    await s.session.idle();
    const card1 = s.feishu.cards.at(-1)!;
    await s.session.handleText(incoming("after-tool", "m-tool"));

    const tStart = Date.now();
    await s.session.handleCardAction({
      messageId: card1.messageId,
      chatId: CHAT,
      action: { action: "permission_action", t: extractBtnToken(card1.card, "允许本次") },
    });
    await s.session.idle();
    expect(Date.now() - tStart).toBeLessThan(350);
    expect(s.sends.map((x) => x.text)).toEqual(["after-tool"]);
    s.session.onTurnEnded("a1", "A1", "t-tool-done", { kind: "completed" });
    await s.session.idle();

    // Now test plan -> on retry precheck after followUpWaitDue, precheckAgent MUST still receive requireIdle + abortIfPendingPermissions
    const plan = makePlanPerm("req-t16-plan", "a1");
    s.paseo.pendings.set("a1", [plan]);
    s.session.onPermissionRequested("a1", "A1", plan);
    await s.session.idle();
    const card2 = s.feishu.cards.at(-1)!;
    await s.session.handleText(incoming("after-plan", "m-plan"));

    let prechecks = 0;
    s.paseo.precheckBehavior = async (_aid, opts) => {
      prechecks += 1;
      expect(opts).toMatchObject({ requireIdle: true, abortIfPendingPermissions: true });
      return prechecks === 1 ? { ok: false, reason: "pending_permission" } : { ok: true };
    };
    await s.session.handleCardAction({
      messageId: card2.messageId,
      chatId: CHAT,
      action: { action: "permission_action", t: extractBtnToken(card2.card, "Implement") },
    });
    await vi.waitFor(() => expect(s.sends.map((x) => x.text)).toContain("after-plan"), { timeout: 2_000 });
    expect(prechecks).toBeGreaterThanOrEqual(2);
    await s.session.close();
  });

  it("T17-T18: startup gate preserves [m1, 'hi'] and drops legacy inFlight with notice; inFlight save false rolls back to queue[0]", async () => {
    // T17
    const init = emptyState();
    init.binding = {
      chatId: CHAT,
      openId: OWNER,
      agentId: "a1",
      bindingRevision: 1,
      pickerMessageId: "p1",
      pickerRevision: 1,
      pickerWorkspaceId: null,
    };
    init.queue["a1"] = [{ id: "id-m1", text: "m1", behavior: "steer", at: 10 }];
    init.inFlight["a1"] = { id: "id-m0", text: "legacy-m0", behavior: "steer", at: 5 };

    const readGate = deferred<TimelinePage>();
    const s1 = await createBoundStack({ persisted: init });
    await s1.session.idle();
    expect(s1.store.state.inFlight["a1"]).toBeUndefined();
    expect(s1.feishu.texts.some((t) => t.text.includes("legacy-m0") && t.text.includes("可能已发出"))).toBe(true);
    expect(s1.sends.map((x) => x.text)).toEqual(["m1"]);
    await s1.session.close();

    // Test T17 ordering explicitly when initial readTimeline is gated at startup (early text during view==="unknown" joins [m1, "hi"] after startup drops m0)
    const store17 = new MemStore(init);
    const paseo17 = new ControlledPaseo(true);
    paseo17.agents.set("a1", agentSummary({ id: "a1" }));
    paseo17.readBehavior = async () => readGate.promise;
    const feishu17 = new ControlledFeishu();
    const sess17 = await createSession({
      ownerOpenId: OWNER,
      store: store17,
      paseo: paseo17,
      feishu: feishu17,
      cards: createCardBuilders(),
      shell: fakeShell(),
      defaultCwd: "/tmp",
      timelineReadIntervalMs: 5,
    });
    await sess17.handleText(incoming("hi", "id-hi"));
    expect(paseo17.sends).toHaveLength(0);
    expect(store17.state.inFlight["a1"]).toBeUndefined();
    expect(store17.state.queue["a1"]?.map((q) => q.text)).toEqual(["m1", "hi"]);
    expect(feishu17.texts.some((t) => t.text.includes("legacy-m0") && t.text.includes("未重发"))).toBe(true);

    readGate.resolve(page({}));
    await vi.waitFor(() => expect(paseo17.sends.map((x) => x.text)).toContain("m1"));
    await sess17.close();

    // T18: donePrecheck(ok) save(inFlight) === false -> m1 stays queue[0], no dispatchSend, wakes via advanceRetryDue
    const s18 = await createBoundStack({ deps: { advanceSaveBackoffMs: 120 } });
    s18.paseo.readBehavior = async () => page({}, "r", "t0", true);
    await s18.session.idle();
    await s18.session.handleText(incoming("m1-savefail", "id-18"));
    let failedOnce = false;
    s18.store.saveBehavior = (next) => {
      if (!failedOnce && Object.keys(next.inFlight).length > 0) {
        failedOnce = true;
        return false;
      }
      return true;
    };
    s18.paseo.readBehavior = async () => page({});
    s18.session.onTurnEnded("a1", "A1", "t0", { kind: "completed" });
    await vi.waitFor(() => expect(failedOnce).toBe(true), { interval: 5 });
    await vi.waitFor(() => expect(s18.feishu.texts.some((t) => t.text.includes("状态写盘失败"))).toBe(true), { interval: 5 });
    expect(s18.sends).toHaveLength(0);
    expect(s18.store.state.queue["a1"]?.map((q) => q.text)).toEqual(["m1-savefail"]);

    await vi.waitFor(() => expect(s18.sends.map((x) => x.text)).toEqual(["m1-savefail"]));
    await s18.session.close();
  });

  it("T20: slow in-flight turn card update gets finalized cleanly with a single completion reminder", async () => {
    const s = await createBoundStack({ deps: { cardWriteTimeoutMs: 400 } });
    s.paseo.readBehavior = async () => page({}, "first", "t1", true);
    await s.session.idle();
    expect(s.feishu.cards).toHaveLength(1);

    const slowUpdate = deferred<void>();
    s.feishu.updateCardBehavior = async (id, card) => {
      s.feishu.updates.push({ messageId: id, card });
      if (JSON.stringify(card).includes("step2")) {
        await slowUpdate.promise;
      }
    };

    s.paseo.readBehavior = async () => page({}, "step2", "t1", true);
    s.paseo.emitTimeline("a1", { type: "timeline", provider: "codex", item: { type: "assistant_message", text: "step2" } });
    await vi.waitFor(() => expect(s.feishu.updates).toHaveLength(1));

    // Turn ends while update is slow
    s.paseo.readBehavior = async () => page({}, "final-answer", "t1", false);
    s.session.onTurnEnded("a1", "A1", "t1", { kind: "completed" });
    await new Promise((r) => setTimeout(r, 20));
    expect(s.feishu.texts.filter((t) => t.text.includes("已完成"))).toHaveLength(0);

    slowUpdate.resolve();
    await s.session.idle();
    expect(JSON.stringify(s.feishu.updates.at(-1)!.card)).toContain("final-answer");
    expect(s.feishu.texts.filter((t) => t.text.includes("已完成"))).toHaveLength(1);
    await s.session.close();
  });

  it("T21-T22: /shell finished job deduplicates across poll/restart; close() settles queued text & pending card actions", async () => {
    // T21
    const s = await createBoundStack();
    await s.session.idle();
    s.shell.exit = { code: 0, output: "done-out" };
    await s.session.handleText(incoming("/shell echo hi", "sh1"));
    await vi.waitFor(() => expect(s.store.state.shellJobs.at(-1)?.notified).toBe(true));
    const sReopen = await createBoundStack({ persisted: s.store.state });
    await new Promise((r) => setTimeout(r, 25));
    expect(sReopen.feishu.cards).toHaveLength(0);
    await sReopen.session.close();
    await s.session.close();

    // T22: close() settles queued handleText & unresponded handleCardAction promises with 服务已关闭
    const sClose = await createBoundStack();
    await sClose.session.idle();
    const saveGate = deferred<boolean>();
    let stepStarted = false;
    sClose.store.saveBehavior = async () => {
      stepStarted = true;
      return saveGate.promise;
    };
    const pTextRunning = sClose.session.handleText(incoming("/behavior steer", "c-hold"));
    await vi.waitFor(() => expect(stepStarted).toBe(true));

    // Queue a second text & card action behind the hung save() step
    const pTextQueued = sClose.session.handleText(incoming("queued-during-close", "c-q"));
    const pCardQueued: Promise<CardResponse> = sClose.session.handleCardAction({
      messageId: "m-x",
      chatId: CHAT,
      action: { action: "navigate", destination: "sessions" },
    });

    const closing = sClose.session.close();
    saveGate.resolve(true);
    await closing;

    await pTextRunning;
    await pTextQueued;
    expect(await pCardQueued).toEqual({ toast: { type: "error", content: "服务已关闭" } });
  });

  it("T23: /shell dangerous confirm locks creation-time cwd across session switch", async () => {
    const s = await createBoundStack();
    s.paseo.workspaces = [
      { id: "w1", name: "ws-A", projectName: "", agents: [agentSummary({ id: "a1" })], directory: "/tmp/cwd-A" },
      { id: "w2", name: "ws-B", projectName: "", agents: [agentSummary({ id: "a2" })], directory: "/tmp/cwd-B" },
    ];
    await s.session.idle();

    await s.session.handleText(incoming("/shell rm -rf tmp", "sh-risk"));
    const confirmId = s.store.state.shellPending!.id;
    expect(s.store.state.shellPending!.cwd).toBe("/tmp/cwd-A");

    await switchTo(s.session, s.paseo, s.feishu, "a2");
    expect(s.session.currentScope()?.agentId).toBe("a2");

    await s.session.handleCardAction({
      messageId: "c-sh",
      chatId: CHAT,
      action: { action: "shell_confirm", id: confirmId },
    });
    await vi.waitFor(() => expect(s.shell.started).toHaveLength(1));
    expect(s.shell.started[0]!.cwd).toBe("/tmp/cwd-A");
    await s.session.close();
  });

  it("T24: save() false rolls back queue & /queue clear without lying; doneSend(ok) delete-inFlight save failure warns disk & heals later", async () => {
    const s = await createBoundStack();
    s.paseo.readBehavior = async () => page({}, "busy", "t1", true);
    await s.session.idle();

    // 1. enqueue save failure -> rollback + error toast/text
    s.store.saveBehavior = () => false;
    await s.session.handleText(incoming("fail-q", "m-f1"));
    expect(s.store.state.queue["a1"]).toBeUndefined();
    expect(s.store.state.deliveries["m-f1"]).toBeUndefined();
    expect(s.feishu.texts.at(-1)?.text).toContain("状态写盘失败");

    // 2. enqueue succeeds, /queue clear fails -> queue preserved + error text
    s.store.saveBehavior = null;
    await s.session.handleText(incoming("keep-me", "m-ok"));
    s.store.saveBehavior = () => false;
    await s.session.handleText(incoming("/queue clear", "m-clr"));
    expect(s.store.state.queue["a1"]?.map((q) => q.text)).toEqual(["keep-me"]);
    expect(s.feishu.texts.at(-1)?.text).toContain("状态写盘失败");

    // 3. doneSend(ok) deleting inFlight encounters save() === false -> warns check disk & heals on next save
    s.store.saveBehavior = (next) => {
      // allow writing inFlight, fail deleting inFlight after send(ok)
      if (Object.keys(next.inFlight).length === 0 && next.queue["a1"] === undefined) {
        return false;
      }
      return true;
    };
    s.paseo.readBehavior = async () => page({});
    s.session.onTurnEnded("a1", "A1", "t1", { kind: "completed" });
    await vi.waitFor(() =>
      expect(s.feishu.texts.some((t) => t.text.includes("状态写盘失败，请检查磁盘"))).toBe(true),
    );
    expect(s.store.state.inFlight["a1"]).toBeDefined(); // on disk until healed

    // Heal via a routine save (next event / command)
    s.store.saveBehavior = null;
    await s.session.handleText(incoming("/queue", "m-heal"));
    expect(s.store.state.inFlight["a1"]).toBeUndefined();
    await s.session.close();
  });

  it("T25: precheck failure never writes inFlight across crash restart; busy backoff holds until advanceRetryDue even after idle snapshot", async () => {
    const s = await createBoundStack({ deps: { advanceBusyBackoffMs: 120, advancePrecheckBackoffMs: 120 } });
    s.paseo.readBehavior = async () => page({}, "r", "t0", true);
    await s.session.idle();
    await s.session.handleText(incoming("important-m", "id-imp"));

    s.paseo.precheckBehavior = async () => ({ ok: false, reason: "precheck_failed" });
    s.paseo.readBehavior = async () => page({});
    s.session.onTurnEnded("a1", "A1", "t0", { kind: "completed" });
    await vi.waitFor(() => expect(s.paseo.precheckCalls).toHaveLength(1));
    // Message never entered inFlight even if save fails after crash
    expect(s.store.state.inFlight["a1"]).toBeUndefined();
    expect(s.store.state.queue["a1"]?.map((q) => q.text)).toEqual(["important-m"]);
    await s.session.close();

    // Restart with new stack -> important-m intact and sent once ready
    const s2 = await createBoundStack({
      persisted: s.store.state,
      deps: { advanceBusyBackoffMs: 120 },
    });
    // Simulate first precheck returns busy, then clears
    let pre = 0;
    s2.paseo.precheckBehavior = async () => (++pre === 1 ? { ok: false, reason: "busy" } : { ok: true });
    await vi.waitFor(() => expect(pre).toBe(1));

    // Even if idle snapshot arrives 20ms later, backoff holds until 120ms advanceRetryDue fires
    s2.paseo.emitTimeline("a1", { type: "timeline", provider: "codex", item: { type: "assistant_message", text: "idle-ping" } });
    await new Promise((r) => setTimeout(r, 40));
    expect(s2.sends).toHaveLength(0);

    await vi.waitFor(() => expect(s2.sends.map((x) => x.text)).toEqual(["important-m"]));
    await s2.session.close();
  });

  it("T26: idle queue directSend busy/pending_permission unshifts+accepted before save, rolls back on save fail, and arms backoff on success", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    try {
      let clock = 100_000;
      const s = await createBoundStack({
        deps: { advanceBusyBackoffMs: 100, now: () => clock },
      });
      await s.session.idle();

      // Case 1: busy + save fails -> rollback queue & mark delivery rejected
      s.paseo.sendBehavior = async () => ({ ok: false, reason: "busy" });
      s.store.saveBehavior = (next) => (next.queue["a1"]?.length ?? 0) === 0;
      await s.session.handleText(incoming("race-fail", "m-race1"));
      expect(s.store.state.queue["a1"]).toBeUndefined();
      expect(s.store.state.deliveries["m-race1"]?.state).toBe("rejected");
      expect(s.feishu.texts.at(-1)?.text).toContain("状态写盘失败");

      // Case 2: pending_permission + save succeeds -> unshifted at queue[0], accepted, arms 100ms backoff
      await s.session.idle();
      s.store.saveBehavior = null;
      s.paseo.sendBehavior = async () => ({ ok: false, reason: "pending_permission" });
      await s.session.handleText(incoming("race-ok", "m-race2"));
      expect(s.store.state.queue["a1"]?.map((q) => q.text)).toEqual(["race-ok"]);
      expect(s.store.state.deliveries["m-race2"]?.state).toBe("accepted");
      expect(s.feishu.texts.at(-1)?.text).toContain("已排入队首");

      // Not immediately resent before backoff expires; clears once clock advances and precheck passes
      expect(s.sends.filter((x) => x.text === "race-ok")).toHaveLength(1);
      s.paseo.sendBehavior = async () => ({ ok: true });
      clock = 100_050;
      await vi.advanceTimersByTimeAsync(50);
      await s.session.idle();
      expect(s.sends.filter((x) => x.text === "race-ok")).toHaveLength(1);

      clock = 100_110;
      await vi.advanceTimersByTimeAsync(110);
      await s.session.idle();
      expect(s.sends.filter((x) => x.text === "race-ok")).toHaveLength(2);
      await s.session.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("T27: desktop approves plan on A while bound switched A->B->A -> TargetOps.followUpWait holds A's queue after switch-back", async () => {
    const s = await createBoundStack({ deps: { idleFlushDelayMs: 160 } });
    s.paseo.readBehavior = async () => page({}, "r", "t1", true);
    await s.session.idle();
    const plan = makePlanPerm("req-t27", "a1");
    s.paseo.pendings.set("a1", [plan]);
    s.session.onPermissionRequested("a1", "A1", plan);
    await s.session.idle();
    await s.session.handleText(incoming("hold-on-a1", "m-hold"));

    await switchTo(s.session, s.paseo, s.feishu, "a2");
    expect(s.session.currentScope()?.agentId).toBe("a2");

    // Desktop approves A's plan while B is bound -> arms TargetOps.followUpWait on A
    s.paseo.pendings.set("a1", []);
    s.paseo.readBehavior = async () => page({});
    s.session.onTurnEnded("a1", "A1", "t1", { kind: "completed" });
    s.session.onPermissionResolved("a1", "A1", "req-t27", { behavior: "allow" });

    // Switch back B->A immediately while followUpWait window is active
    await switchTo(s.session, s.paseo, s.feishu, "a1");
    expect(s.sends).toHaveLength(0);

    // Once followUpWait expires without a new turn, queued message dispatches
    await vi.waitFor(() => expect(s.sends.map((x) => x.text)).toEqual(["hold-on-a1"]));
    await s.session.close();
  });

  it("T28: disconnect-ended seal, hookTurnEnded(null), in-place turnId backfill, and stale-turn filtering", async () => {
    const s = await createBoundStack();
    await s.session.idle();

    // 1. Anonymous turn_started(null) -> in-place backfill from snapshot ("t-bf") without double card
    s.paseo.readBehavior = async () => page({}, "working", null, true);
    s.session.onTurnStarted("a1", "A1", null);
    await vi.waitFor(() => expect(s.feishu.cards).toHaveLength(1));

    s.paseo.readBehavior = async () => page({}, "backfilled", "t-bf", true);
    s.paseo.emitTimeline("a1", { type: "timeline", provider: "codex", item: { type: "assistant_message", text: "backfilled" } });
    await new Promise((r) => setTimeout(r, 20));
    expect(s.feishu.cards).toHaveLength(1); // updated same card, no second card created!

    // End while disconnected -> reconnect snapshot seals it neutrally without fabricating completed or occupying notified
    s.paseo.ready = false;
    s.paseo.readBehavior = async () => page({});
    s.paseo.ready = true;
    await vi.waitFor(() =>
      expect(s.feishu.updates.some((u) => JSON.stringify(u.card).includes("已结束（状态待核对）"))).toBe(true),
    );
    expect(s.feishu.texts.some((t) => t.text.includes("已完成"))).toBe(false);
    expect(s.store.state.notified.some((n) => n.key === "a1:t-bf")).toBe(false);

    // Stale snapshot claiming t-bf is running must be ignored (no new card, no resurrect)
    const cardsBeforeStale = s.feishu.cards.length;
    s.paseo.readBehavior = async () => page({}, "zombie", "t-bf", true);
    s.paseo.emitTimeline("a1", { type: "timeline", provider: "codex", item: { type: "assistant_message", text: "zombie" } });
    await new Promise((r) => setTimeout(r, 20));
    expect(s.feishu.cards).toHaveLength(cardsBeforeStale);

    // 2. Late anonymous turn_started(null) after sealed turn is ignored; running snapshot establishes new anonymous TurnCard, and hookTurnEnded(null) seals once
    s.session.onTurnStarted("a1", "A1", null);
    await s.session.idle();
    expect(s.feishu.cards).toHaveLength(cardsBeforeStale);

    s.paseo.readBehavior = async () => page({}, "anon", null, true);
    s.paseo.emitTimeline("a1", { type: "timeline", provider: "codex", item: { type: "assistant_message", text: "anon" } });
    await vi.waitFor(() => expect(s.feishu.cards).toHaveLength(cardsBeforeStale + 1));
    const remindersBefore = s.feishu.texts.length;
    s.paseo.readBehavior = async () => page({}, "", null, false);
    s.session.onTurnEnded("a1", "A1", null, { kind: "completed" });
    s.session.onTurnEnded("a1", "A1", null, { kind: "completed" });
    await s.session.idle();
    expect(s.feishu.texts.slice(remindersBefore).filter((t) => t.text.includes("已完成"))).toHaveLength(1);
    await s.session.close();
  });

  it("T29: /goal pause clears 3-field SentTracker via scheduleRead (even across disconnect); steer into active t1 never sets bound.sent", async () => {
    // Part 1: /goal pause -> disconnect before readTimeline -> reconnect -> idle snapshot clears sent
    const s = await createBoundStack();
    await s.session.idle();
    const pauseGate = deferred<SendResult>();
    s.paseo.sendBehavior = async (_k, _a, text) => {
      if (text === "/goal pause") return pauseGate.promise;
      return { ok: true };
    };
    const pPause = s.session.handleText(incoming("/goal pause", "m-pause"));
    await vi.waitFor(() => expect(s.sends).toHaveLength(1));

    // Enqueue m-after while /goal pause is in flight
    await s.session.handleText(incoming("after-pause", "m-ap"));
    expect(s.store.state.queue["a1"]?.map((q) => q.text)).toEqual(["after-pause"]);

    // Disconnect BEFORE /goal pause completes? Or disconnect right after it succeeds before readTimeline completes!
    const readGate = deferred<TimelinePage>();
    s.paseo.readBehavior = async () => readGate.promise;
    pauseGate.resolve({ ok: true });
    await pPause;

    // Disconnect while post-send readTimeline hasn't cleared bound.sent
    s.paseo.ready = false;
    readGate.resolve(page({}));
    await s.session.idle();
    expect(s.sends.filter((x) => x.text === "after-pause")).toHaveLength(0);

    // Reconnect: first snapshot sees idle -> clears SentTracker -> sends after-pause without deadlocking
    s.paseo.readBehavior = async () => page({});
    s.paseo.ready = true;
    await vi.waitFor(() => expect(s.sends.some((x) => x.text === "after-pause")).toBe(true));
    await s.session.close();

    // Part 2: steer into active t1 never arms bound.sent
    const s2 = await createBoundStack();
    s2.paseo.readBehavior = async () => page({}, "r", "t1", true);
    await s2.session.idle();
    await s2.session.handleText(incoming("/behavior steer", "b-steer"));
    await s2.session.handleText(incoming("steer-now", "m-st"));
    expect(s2.sends.at(-1)).toMatchObject({ kind: "direct", text: "steer-now", behavior: "steer" });

    // Switch back to queue & queue a message; when t1 ends, nothing from steer's bound.sent holds it back
    await s2.session.handleText(incoming("/behavior queue", "b-q"));
    await s2.session.handleText(incoming("after-steer", "m-as"));
    s2.paseo.readBehavior = async () => page({});
    s2.session.onTurnEnded("a1", "A1", "t1", { kind: "completed" });
    await vi.waitFor(() => expect(s2.sends.some((x) => x.text === "after-steer")).toBe(true));
    await s2.session.close();
  });

  it("T30: untracked hooks, decided snapshot filter, A->B->A readSlot wake, unarchive vs mid-verify archive, and unbound cmds", async () => {
    // T30a + T30b: untracked agent filtered; decided request filtered from stale snapshot
    const decInit = emptyState();
    decInit.decidedPermissions["req-decided"] = { decision: "deny", at: 1 };
    const s = await createBoundStack({ persisted: decInit });
    await s.session.idle();
    s.session.onPermissionResolved("untracked-agent", "U", "req-untracked", { behavior: "allow" });
    await s.session.idle();
    expect(s.store.state.decidedPermissions["req-untracked"]).toBeUndefined();

    const cardsBefore = s.feishu.cards.length;
    s.paseo.readBehavior = async () =>
      page({
        agent: {
          title: "A1",
          status: "idle",
          pendingPermissions: [{ id: "req-decided", kind: "tool", provider: "codex", name: "exec" }],
        } as unknown as TimelinePage["agent"],
      });
    s.paseo.emitTimeline("a1", { type: "timeline", provider: "codex", item: { type: "assistant_message", text: "ping" } });
    await s.session.idle();
    expect(s.feishu.cards).toHaveLength(cardsBefore);

    // T30c: A->B->A while A's old readTimeline is still hung -> release of readSlot wakes new A read
    const hungA = deferred<TimelinePage>();
    let readsA = 0;
    s.paseo.readBehavior = async (id) => {
      if (id === "a1") {
        readsA += 1;
        return readsA === 1 ? hungA.promise : page({ agentId: "a1" });
      }
      return page({ agentId: id });
    };
    s.paseo.emitTimeline("a1", { type: "timeline", provider: "codex", item: { type: "assistant_message", text: "slow" } });
    await vi.waitFor(() => expect(readsA).toBe(1));
    await switchTo(s.session, s.paseo, s.feishu, "a2");
    await switchTo(s.session, s.paseo, s.feishu, "a1");
    hungA.resolve(page({ agentId: "a1" }));
    await vi.waitFor(() => expect(readsA).toBe(2));

    // T30d: unarchived A reselect succeeds (startedSeq > archivedAtSeq); mid-verify archive blocks (archivedAtSeq > startedSeq)
    s.session.onAgentArchived("a1", "A1");
    await s.session.idle();
    s.paseo.agents.set("a1", agentSummary({ id: "a1", archived: false }));
    await switchTo(s.session, s.paseo, s.feishu, "a1");
    expect(s.session.currentScope()?.agentId).toBe("a1");

    // Mid-verify archive: verifySwitch(a2) begins, hookArchived(a2) fires mid-flight -> blocked!
    s.paseo.agents.set("a2", agentSummary({ id: "a2", archived: false }));
    await s.session.handleText(incoming("/sessions"));
    await s.session.idle();
    const pickArch = s.feishu.cards.at(-1)!;
    const archRev = s.store.state.binding!.pickerRevision;
    await s.session.handleCardAction({
      messageId: pickArch.messageId,
      chatId: CHAT,
      action: { action: "select_workspace", workspaceId: "w1", pickerRevision: archRev },
    });
    await s.session.idle();
    const vGate = deferred<AgentSummary | null>();
    const origRef = s.paseo.refreshAgent.bind(s.paseo);
    s.paseo.refreshAgent = async () => vGate.promise;
    await s.session.handleCardAction({
      messageId: pickArch.messageId,
      chatId: CHAT,
      action: { action: "select_agent", agentId: "a2", pickerRevision: archRev },
    });
    await new Promise((r) => setTimeout(r, 10));
    s.session.onAgentArchived("a2", "A2");
    s.paseo.refreshAgent = origRef;
    vGate.resolve(agentSummary({ id: "a2", archived: false }));
    await s.session.idle();
    expect(s.session.currentScope()?.agentId).toBe("a1");
    await s.session.close();

    // T30e: unbound /help navigation & /shell confirm clickable
    const sUnbound = await createBoundStack({ agentId: null });
    await sUnbound.session.handleText(incoming("/help"));
    await vi.waitFor(() => expect(sUnbound.feishu.cards).toHaveLength(1));
    const navRes = await sUnbound.session.handleCardAction({
      messageId: sUnbound.feishu.cards[0]!.messageId,
      chatId: CHAT,
      action: { action: "navigate", destination: "commands" },
    });
    expect(navRes.toast.type).toBe("loading");
    await vi.waitFor(() => expect(sUnbound.feishu.cards).toHaveLength(2));

    await sUnbound.session.handleText(incoming("/shell rm -rf foo"));
    const confirmId = sUnbound.store.state.shellPending!.id;
    await sUnbound.session.handleCardAction({
      messageId: "c-u",
      chatId: CHAT,
      action: { action: "shell_confirm", id: confirmId },
    });
    await vi.waitFor(() => expect(sUnbound.shell.started).toHaveLength(1));
    expect(sUnbound.shell.started[0]!.cwd).toBe("/tmp/default");
    await sUnbound.session.close();
  });

  it("V4-A1: startup restores persisted inFlight with clientMessageId back to queue[0] without warning and sends once ready", async () => {
    const init = emptyState();
    init.binding = {
      chatId: CHAT,
      openId: OWNER,
      agentId: "a1",
      bindingRevision: 1,
      pickerMessageId: "p1",
      pickerRevision: 1,
      pickerWorkspaceId: null,
    };
    init.inFlight["a1"] = { id: "id-u1", text: "confirmed-unsent", behavior: "steer", at: 10, clientMessageId: "id-u1" };
    init.queue["a1"] = [{ id: "id-u2", text: "queued-after", behavior: "steer", at: 20 }];

    const s = await createBoundStack({ persisted: init });
    s.paseo.sendBehavior = async (_k, _a, text) => {
      if (text === "confirmed-unsent") {
        s.paseo.readBehavior = async () => page({}, "running", "t-u1", true);
        s.session.onTurnStarted("a1", "A1", "t-u1");
      }
      return { ok: true };
    };
    await vi.waitFor(() => expect(s.sends.map((x) => x.text)).toEqual(["confirmed-unsent"]));
    expect(s.feishu.texts.some((t) => t.text.includes("可能已发出"))).toBe(false);
    expect(s.store.state.inFlight["a1"]).toBeUndefined();
    expect(s.store.state.queue["a1"]?.map((q) => q.text)).toEqual(["queued-after"]);
    await s.session.close();
  });

  it("V4-A2: stale-generation doneSend for out-of-band /goal pause wakes current A binding after A->B->A", async () => {
    const s = await createBoundStack();
    await s.session.idle();

    const pauseGate = deferred<SendResult>();
    s.paseo.sendBehavior = async (_k, _a, text) => {
      if (text === "/goal pause") return pauseGate.promise;
      return { ok: true };
    };
    const pPause = s.session.handleText(incoming("/goal pause", "m-p"));
    await vi.waitFor(() => expect(s.sends).toHaveLength(1));

    // Switch A -> B -> A while /goal pause is in flight (so A re-binds with generation 3, writeSlot held by gen 1)
    await switchTo(s.session, s.paseo, s.feishu, "a2");
    await switchTo(s.session, s.paseo, s.feishu, "a1");
    await s.session.handleText(incoming("queued-after-aba", "m-aba"));
    expect(s.sends.filter((x) => x.text === "queued-after-aba")).toHaveLength(0);

    // Resolve old gen 1 pause -> must release writeSlot AND wake current gen 3 A binding to flush queued-after-aba!
    pauseGate.resolve({ ok: true });
    await pPause;
    await vi.waitFor(() => expect(s.sends.some((x) => x.text === "queued-after-aba")).toBe(true));
    await s.session.close();
  });

  it("V4-A3: retiredCards preserves rotating old card messageId across A->B->A backfill and overwrites late PATCH with expired finalCard", async () => {
    const s = await createBoundStack();
    const rawQ = {
      id: "req-v4a3",
      provider: "codex",
      kind: "question",
      name: "AskUserQuestion",
      title: "Pick",
      description: "Pick one",
      input: { questions: [{ question: "Which?", header: "Which", options: [{ label: "A" }], allowOther: true }] },
    };
    const permQ: PendingPermission = {
      requestId: "req-v4a3",
      agentId: "a1",
      kind: "question",
      title: "Pick",
      summary: "Pick one",
      questions: [
        {
          question: "Which?",
          header: "Which",
          options: [{ label: "A" }],
          multiSelect: false,
          allowOther: true,
          allowEmpty: false,
        },
      ],
      mappable: true,
    };
    s.paseo.pendings.set("a1", [permQ]);
    const snapQ = () =>
      page({ agent: { title: "A1", status: "idle", pendingPermissions: [rawQ] } as unknown as TimelinePage["agent"] });
    s.paseo.readBehavior = async (id) => (id === "a1" ? snapQ() : page({ agentId: id }));
    s.session.onPermissionRequested("a1", "A1", permQ);
    await s.session.idle();
    const oldCard = s.feishu.cards.at(-1)!;
    const oldSubmit = extractBtnToken(oldCard.card, "提交自定义回答");

    // Start rotating oldCard and hold PATCH
    const patchGate = deferred<void>();
    s.feishu.updateCardBehavior = async (mid, card) => {
      if (mid === oldCard.messageId && JSON.stringify(card).includes("请填写")) {
        await patchGate.promise;
      }
      s.feishu.updates.push({ messageId: mid, card });
    };
    await s.session.handleCardAction({
      messageId: oldCard.messageId,
      chatId: CHAT,
      action: { action: "question_submit", t: oldSubmit },
      formValue: { q0_txt: "   " },
    });

    // Switch A -> B -> A while old PATCH is still in flight
    await switchTo(s.session, s.paseo, s.feishu, "a2");
    await switchTo(s.session, s.paseo, s.feishu, "a1");
    await vi.waitFor(() =>
      expect(
        s.feishu.cards.some(
          (c) => c.messageId !== oldCard.messageId && JSON.stringify(c.card).includes("提交自定义回答"),
        ),
      ).toBe(true),
    );
    const backfilledNewCard = s.feishu.cards
      .filter((c) => c.messageId !== oldCard.messageId && JSON.stringify(c.card).includes("提交自定义回答"))
      .at(-1)!;
    expect(backfilledNewCard).toBeDefined();

    // Release old PATCH -> must trigger overwrite updateCard(oldCard.messageId, expiredFinalCard)
    patchGate.resolve();
    await s.session.idle();
    const oldUpdates = s.feishu.updates.filter((u) => u.messageId === oldCard.messageId);
    expect(JSON.stringify(oldUpdates.at(-1)!.card)).toContain("Paseo · 请求已过期");
    // And backfilled new card remains usable
    const newOptTok = extractBtnToken(backfilledNewCard.card, "A");
    await s.session.handleCardAction({
      messageId: backfilledNewCard.messageId,
      chatId: CHAT,
      action: { action: "question_option", t: newOptTok },
    });
    await s.session.idle();
    expect(s.store.state.decidedPermissions["req-v4a3"]?.decision).toBe("answered");
    await s.session.close();
  });

  it("V4-A4: OpenCode ambiguous domain event ({ behavior: allow }) + unconfirmed/failed RPC settles neutral unconfirmed without guessing answer", async () => {
    const s = await createBoundStack();
    await s.session.idle();
    const q: PendingPermission = {
      requestId: "req-opencode",
      agentId: "a1",
      kind: "question",
      title: "Framework",
      summary: "Choose framework",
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
    s.paseo.pendings.set("a1", [q]);
    s.session.onPermissionRequested("a1", "OpenCode", q);
    await s.session.idle();
    const msg = s.feishu.cards.at(-1)!;
    const submitTok = extractBtnToken(msg.card, "提交自定义回答");

    const rpcGate = deferred<RespondPermissionResult>();
    s.paseo.respondBehavior = async () => rpcGate.promise;
    await s.session.handleCardAction({
      messageId: msg.messageId,
      chatId: CHAT,
      action: { action: "question_submit", t: submitTok },
      formValue: { q0_txt: "Mocha" },
    });
    await vi.waitFor(() => expect(s.paseo.responds).toHaveLength(1));

    // Domain event only carries { behavior: "allow" } (ambiguous vs submitted answer "Mocha")
    s.paseo.pendings.set("a1", []);
    s.session.onPermissionResolved("a1", "OpenCode", "req-opencode", { behavior: "allow" });
    rpcGate.resolve({ ok: false, reason: "failed" });
    await s.session.idle();

    expect(s.store.state.decidedPermissions["req-opencode"]?.decision).toBe("unconfirmed");
    const openCodeCardJson = JSON.stringify(s.feishu.updates.at(-1)!.card);
    expect(openCodeCardJson).toContain("Paseo · 已处理");
    expect(openCodeCardJson).toContain("请求已处理，结果待核对");
    expect(openCodeCardJson).not.toContain("Mocha");
    await s.session.close();
  });

  it("V4-A5: archived agent receiving not_connected for in-flight dispatchSend clears inFlight, returns m1 to queue, and unblocking resend after unarchive works", async () => {
    const s = await createBoundStack();
    s.paseo.readBehavior = async () => page({}, "r", "t0", true);
    await s.session.idle();
    await s.session.handleText(incoming("arch-unsent", "m-a5"));

    const sendGate = deferred<SendResult>();
    s.paseo.readBehavior = async () => page({});
    s.paseo.sendBehavior = async () => sendGate.promise;
    s.session.onTurnEnded("a1", "A1", "t0", { kind: "completed" });
    await vi.waitFor(() => expect(s.sends).toHaveLength(1));

    // Archived while m-a5 is in flight -> returns not_connected while ops.archived === true
    s.session.onAgentArchived("a1", "A1");
    await vi.waitFor(() => expect(s.feishu.texts.some((t) => t.text.includes("已归档"))).toBe(true));
    sendGate.resolve({ ok: false, reason: "not_connected" });
    await s.session.idle();

    expect(s.store.state.inFlight["a1"]).toBeUndefined();
    expect(s.store.state.queue["a1"]?.map((q) => q.text)).toEqual(["arch-unsent"]);
    expect(s.feishu.texts.some((t) => t.text.includes("确定未发出"))).toBe(true);

    // Unarchive & reselect -> queue advances immediately!
    s.paseo.sendBehavior = async () => ({ ok: true });
    s.paseo.agents.set("a1", agentSummary({ id: "a1", archived: false }));
    await switchTo(s.session, s.paseo, s.feishu, "a1");
    await vi.waitFor(() => expect(s.sends.filter((x) => x.text === "arch-unsent")).toHaveLength(2));
    await s.session.close();
  });

  it("V4-A6: idle queue mode directSend handles unknown & not_connected cleanly in deliveries and user text", async () => {
    const s = await createBoundStack();
    await s.session.idle();

    const readsBeforeUnknown = s.paseo.readCalls.length;
    s.paseo.sendBehavior = async () => ({ ok: false, reason: "unknown" });
    await s.session.handleText(incoming("idle-u", "id-u"));
    expect(s.store.state.deliveries["id-u"]?.state).toBe("unknown");
    expect(s.feishu.texts.at(-1)?.text).toContain("未自动重发");

    // Wait for post-unknown readDue + readTimeline to restore bound.view === "ready"
    await vi.waitFor(() => expect(s.paseo.readCalls.length).toBeGreaterThan(readsBeforeUnknown));
    await s.session.idle();
    s.paseo.sendBehavior = async () => ({ ok: false, reason: "not_connected" });
    await s.session.handleText(incoming("idle-nc", "id-nc"));
    expect(s.store.state.deliveries["id-nc"]?.state).toBe("rejected");
    expect(s.feishu.texts.at(-1)?.text).toContain("Paseo 未连接");
    await s.session.close();
  });

  it("V4-B1 & V4-B2: donePrecheckSend ignores its own writeSlot(opId) when checking idle; fast idle direct turn clears bound.sent when sealed TurnCard stays bound", async () => {
    const s = await createBoundStack();
    // Leave a sealed TurnCard attached from prior turn t1
    s.paseo.readBehavior = async () => page({}, "p1", "t1", true);
    await s.session.idle();
    s.paseo.readBehavior = async () => page({});
    s.session.onTurnEnded("a1", "A1", "t1", { kind: "completed" });
    await s.session.idle();

    // V4-B2: direct idle send starts & completes fast turn tFast WITHOUT emitting hookTurnStarted first
    s.paseo.sendBehavior = async (_k, aid) => {
      s.session.onTurnEnded(aid, "A1", "t-fast", { kind: "completed" });
      return { ok: true };
    };
    await s.session.handleText(incoming("fast-direct", "m-fast"));
    // Because V4-B2 cleared bound.sent despite sealed TurnCard, next idle text sends straight away without queueing!
    await s.session.handleText(incoming("follow-fast", "m-fast2"));
    expect(s.sends.map((x) => x.text)).toEqual(["fast-direct", "follow-fast"]);
    expect(s.store.state.queue["a1"]).toBeUndefined();

    // V4-B1: queue precheck runs while holding its own writeSlot -> must proceed to dispatchSend
    s.paseo.readBehavior = async () => page({}, "r", "t2", true);
    s.session.onTurnStarted("a1", "A1", "t2");
    await s.session.idle();
    await s.session.handleText(incoming("q-b1", "m-b1"));
    s.paseo.readBehavior = async () => page({});
    s.paseo.sendBehavior = async () => ({ ok: true });
    s.session.onTurnEnded("a1", "A1", "t2", { kind: "completed" });
    await vi.waitFor(() => expect(s.sends.some((x) => x.text === "q-b1")).toBe(true));
    await s.session.close();
  });

  it("V4-B3: tracked non-bound cardless agent receiving hookPermissionResolved persists decidedPermissions and arms followUpWait", async () => {
    const init = emptyState();
    init.binding = {
      chatId: CHAT,
      openId: OWNER,
      agentId: "a1",
      bindingRevision: 1,
      pickerMessageId: "p1",
      pickerRevision: 1,
      pickerWorkspaceId: null,
    };
    init.queue["a2"] = [{ id: "q-a2", text: "wait-on-a2", behavior: "steer", at: 10 }];
    const s = await createBoundStack({ persisted: init, deps: { idleFlushDelayMs: 120 } });
    await s.session.idle();

    // a2 is tracked via persisted.queue["a2"], not bound and has no RequestRecord -> external allow records & arms followUpWait
    s.session.onPermissionResolved("a2", "A2", "req-cardless-a2", { behavior: "allow" });
    await s.session.idle();
    expect(s.store.state.decidedPermissions["req-cardless-a2"]?.decision).toBe("resolved_elsewhere");

    // Switching to a2 immediately does NOT jump ahead of followUpWait until delay elapses
    await switchTo(s.session, s.paseo, s.feishu, "a2");
    expect(s.sends).toHaveLength(0);
    await vi.waitFor(() => expect(s.sends.map((x) => x.text)).toEqual(["wait-on-a2"]));
    await s.session.close();
  });

  it("R4-1a: close() during shell_confirm save blocks post-close shellStart and responds 服务已关闭", async () => {
    const s = await createBoundStack();
    await s.session.idle();
    await s.session.handleText(incoming("/shell rm -rf tmp", "sh-r4-1a"));
    const confirmId = s.store.state.shellPending!.id;

    const saveGate = deferred<boolean>();
    let saveEntered = false;
    s.store.saveBehavior = (next) => {
      if (next.shellPending === null) {
        saveEntered = true;
        return saveGate.promise;
      }
      return true;
    };

    const pConfirm = s.session.handleCardAction({
      messageId: "c-r4-1a",
      chatId: CHAT,
      action: { action: "shell_confirm", id: confirmId },
    });
    await vi.waitFor(() => expect(saveEntered).toBe(true));

    const closing = s.session.close();
    saveGate.resolve(true);
    await closing;

    expect(await pConfirm).toEqual({ toast: { type: "error", content: "服务已关闭" } });
    expect(s.shell.started).toHaveLength(0);
    expect(s.store.state.shellJobs).toHaveLength(1);
    expect(s.store.state.shellJobs[0]?.status).toBe("starting");
  });

  it("R4-1b: close() during inFlight save blocks dispatchSend, preserves clientMessageId, and avoids post-close followUpWait timers", async () => {
    // Part 1: donePrecheckSend save suspended -> close() -> dispatchSend never runs, restart restores m1 cleanly
    const s = await createBoundStack();
    s.paseo.readBehavior = async () => page({}, "busy", "t1", true);
    await s.session.idle();
    await s.session.handleText(incoming("safe-m1", "id-r4-1b"));

    const saveGate = deferred<boolean>();
    let precheckSaveEntered = false;
    s.store.saveBehavior = (next) => {
      if (next.inFlight["a1"]?.clientMessageId === "id-r4-1b") {
        precheckSaveEntered = true;
        return saveGate.promise;
      }
      return true;
    };
    s.paseo.readBehavior = async () => page({});
    s.session.onTurnEnded("a1", "A1", "t1", { kind: "completed" });
    await vi.waitFor(() => expect(precheckSaveEntered).toBe(true));

    const closing = s.session.close();
    saveGate.resolve(true);
    await closing;

    expect(s.sends).toHaveLength(0);
    expect(s.store.state.inFlight["a1"]?.clientMessageId).toBe("id-r4-1b");
    expect(s.store.state.queue["a1"] ?? []).toHaveLength(0);

    const sReopen = await createBoundStack({ persisted: s.store.state });
    await vi.waitFor(() => expect(sReopen.sends.map((x) => x.text)).toEqual(["safe-m1"]));
    await sReopen.session.close();

    // Part 2: doneRespondPermission suspended inside settleRequest save -> close() -> no followUpWait timer leak
    vi.useFakeTimers();
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const s2 = await createBoundStack({ deps: { idleFlushDelayMs: 40 } });
      await vi.advanceTimersByTimeAsync(10);
      await s2.session.idle();
      const plan = makePlanPerm("req-r4-1b", "a1");
      s2.paseo.pendings.set("a1", [plan]);
      s2.session.onPermissionRequested("a1", "A1", plan);
      await vi.advanceTimersByTimeAsync(0);
      await s2.session.idle();
      const cardMsg = s2.feishu.cards.at(-1)!;
      const allowTok = extractBtnToken(cardMsg.card, "Implement");

      const permSaveGate = deferred<boolean>();
      let permSaveEntered = false;
      s2.store.saveBehavior = (next) => {
        if (next.decidedPermissions["req-r4-1b"]) {
          permSaveEntered = true;
          return permSaveGate.promise;
        }
        return true;
      };

      const pClick = s2.session.handleCardAction({
        messageId: cardMsg.messageId,
        chatId: CHAT,
        action: { action: "permission_action", t: allowTok },
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(await pClick).toEqual({ toast: { type: "loading", content: "正在处理审批…" } });
      while (!permSaveEntered) {
        await vi.advanceTimersByTimeAsync(0);
      }

      const closing2 = s2.session.close();
      permSaveGate.resolve(true);
      await closing2;
      await vi.advanceTimersByTimeAsync(200);

      expect(vi.getTimerCount()).toBe(0);
      const droppedLogs = errSpy.mock.calls.filter((args) =>
        JSON.stringify(args).includes("executor.dropped"),
      );
      expect(droppedLogs).toHaveLength(0);
    } finally {
      errSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("R4-2: not_connected before handle.send + failed rollback save preserves clientMessageId so restart replays idempotently", async () => {
    // Part 1: disconnect right before handle.send + rollback save failure -> restart restores queue[0] without "可能已发出"
    const s = await createBoundStack();
    s.paseo.readBehavior = async () => page({}, "busy", "t1", true);
    await s.session.idle();
    await s.session.handleText(incoming("must-not-drop", "id-r4-2a"));

    s.paseo.dropNextDispatch = true;
    s.store.saveBehavior = (next) => {
      // Fail only the rollback save after not_connected cleared inFlight back into queue
      if (next.inFlight["a1"] === undefined && (next.queue["a1"]?.length ?? 0) > 0) {
        return false;
      }
      return true;
    };

    s.paseo.readBehavior = async () => page({});
    s.session.onTurnEnded("a1", "A1", "t1", { kind: "completed" });
    await vi.waitFor(() => expect(s.sends.map((x) => x.text)).toContain("must-not-drop"));
    await s.session.idle();
    // Disk still holds clientMessageId so restart recovers cleanly without dropping or duplicating
    expect(s.store.state.inFlight["a1"]?.clientMessageId).toBe("id-r4-2a");
    await s.session.close();

    const sRestart = await createBoundStack({ persisted: s.store.state });
    await vi.waitFor(() => expect(sRestart.sends.map((x) => x.text)).toEqual(["must-not-drop"]));
    expect(sRestart.sends[0]?.messageId).toBe("id-r4-2a");
    expect(sRestart.feishu.texts.some((t) => t.text.includes("可能已发出"))).toBe(false);
    await sRestart.session.close();

    // Part 2: legacy pre-clientMessageId inFlight without clientMessageId still warns cleanly without resending
    const legacyState = emptyState();
    legacyState.binding = {
      chatId: CHAT,
      openId: OWNER,
      agentId: "a1",
      bindingRevision: 1,
      pickerMessageId: "p1",
      pickerRevision: 1,
      pickerWorkspaceId: null,
    };
    legacyState.inFlight["a1"] = { id: "id-r4-2b", text: "may-have-sent", behavior: "steer", at: 10 };
    const s2Restart = await createBoundStack({ persisted: legacyState });
    await s2Restart.session.idle();
    expect(s2Restart.sends).toHaveLength(0);
    expect(s2Restart.feishu.texts.some((t) => t.text.includes("可能已发出"))).toBe(true);
    await s2Restart.session.close();
  });

  it("R4-3: tryAdvance reads now() once so wall-clock crossing 1ms boundary during retry never stalls queue", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    try {
      let baseNow = 10_000;
      let skewArmed = false;
      let skewReads = 0;
      const nowFn = (): number => {
        if (skewArmed) {
          skewReads += 1;
          // 1st read returns 1ms before due (10_049 < 10_050); any subsequent read crosses to 10_050!
          if (skewReads === 1) return 10_049;
          return 10_050;
        }
        return baseNow;
      };

      const s = await createBoundStack({
        deps: { advanceBusyBackoffMs: 50, now: nowFn },
      });
      await s.session.idle();

      s.paseo.sendBehavior = async () => ({ ok: false, reason: "pending_permission" });
      await s.session.handleText(incoming("skew-msg", "m-skew"));
      // Flush the 5ms timeline readDue timer cleanly while still inside the 50ms busy backoff
      baseNow = 10_010;
      await vi.advanceTimersByTimeAsync(10);
      await s.session.idle();
      expect(s.sends.filter((x) => x.text === "skew-msg")).toHaveLength(1);

      // Arm 1ms early timer wake skew right before the 50ms retry fires
      s.paseo.sendBehavior = async () => ({ ok: true });
      skewArmed = true;
      await vi.advanceTimersByTimeAsync(50);
      await s.session.idle();

      expect(s.sends.filter((x) => x.text === "skew-msg")).toHaveLength(2);
      await s.session.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("R4-4: in_flight approval failure after A->B->A reissues fresh interactive card so retry settles and flushes queue", async () => {
    const s = await createBoundStack();
    const rawReq = {
      id: "req-r4-4",
      provider: "codex",
      kind: "tool",
      name: "exec",
      title: "Run",
      description: "ls",
      actions: [
        { id: "allow", label: "允许本次", behavior: "allow" },
        { id: "deny", label: "拒绝", behavior: "deny" },
      ],
    };
    const snapAWithPerm = () =>
      page({
        agentId: "a1",
        agent: { title: "A1", status: "idle", pendingPermissions: [rawReq] } as unknown as TimelinePage["agent"],
      });
    s.paseo.readBehavior = async (id) => (id === "a1" ? snapAWithPerm() : page({ agentId: id }));
    s.paseo.pendings.set("a1", [makeToolPerm("req-r4-4", "a1")]);
    await s.session.idle();

    await s.session.handleText(incoming("after-retry-ok", "id-r4-4"));
    expect(s.sends).toHaveLength(0);

    const oldCard = s.feishu.cards.find((c) => JSON.stringify(c.card).includes("允许本次"))!;
    const oldTok = extractBtnToken(oldCard.card, "允许本次");

    const gate = deferred<RespondPermissionResult>();
    s.paseo.respondBehavior = async () => gate.promise;
    await s.session.handleCardAction({
      messageId: oldCard.messageId,
      chatId: CHAT,
      action: { action: "permission_action", t: oldTok },
    });
    await vi.waitFor(() => expect(s.paseo.responds).toHaveLength(1));

    // While in_flight, switch A -> B (expires old card) then switch B -> A (snapshot skips in_flight)
    await switchTo(s.session, s.paseo, s.feishu, "a2");
    expect(
      s.feishu.updates.some(
        (u) => u.messageId === oldCard.messageId && JSON.stringify(u.card).includes("已过期"),
      ),
    ).toBe(true);

    const cardsBeforeBack = s.feishu.cards.length;
    const readsBeforeBack = s.paseo.readCalls.length;
    await switchTo(s.session, s.paseo, s.feishu, "a1");
    await vi.waitFor(() => expect(s.paseo.readCalls.length).toBeGreaterThan(readsBeforeBack));
    await new Promise((r) => setTimeout(r, 20));
    expect(
      s.feishu.cards.slice(cardsBeforeBack).filter((c) => JSON.stringify(c.card).includes("允许本次")),
    ).toHaveLength(0);

    // in_flight RPC fails back on A -> must reissue a fresh interactive card on current binding
    s.paseo.respondBehavior = null;
    gate.resolve({ ok: false, reason: "failed" });
    await s.session.idle();
    expect(
      s.feishu.cards.slice(cardsBeforeBack).some((c) => JSON.stringify(c.card).includes("允许本次")),
    ).toBe(true);

    const freshCard = s.feishu.cards.slice(cardsBeforeBack).find((c) => JSON.stringify(c.card).includes("允许本次"))!;
    const freshTok = extractBtnToken(freshCard.card, "允许本次");
    expect(freshTok).not.toBe(oldTok);

    s.paseo.readBehavior = async () => page({ agentId: "a1" });
    await s.session.handleCardAction({
      messageId: freshCard.messageId,
      chatId: CHAT,
      action: { action: "permission_action", t: freshTok },
    });
    await s.session.idle();
    expect(s.sends.map((x) => x.text)).toEqual(["after-retry-ok"]);
    expect(s.store.state.decidedPermissions["req-r4-4"]?.decision).toBe("allow");
    await s.session.close();
  });

  it("R4-6: seal_on_idle updates card neutrally without occupying notified so subsequent failed/canceled hookTurnEnded delivers real outcome", async () => {
    // Sub-case 1: failed turn
    const s1 = await createBoundStack();
    s1.paseo.readBehavior = async () => page({}, "working", "t1", true);
    s1.session.onTurnStarted("a1", "A1", "t1");
    await vi.waitFor(() => expect(s1.feishu.cards).toHaveLength(1));
    const card1Id = s1.feishu.cards[0]!.messageId;

    // Idle snapshot arrives BEFORE hookTurnEnded
    s1.paseo.readBehavior = async () => page({}, "working", "t1", false);
    s1.paseo.emitTimeline("a1", { type: "timeline", provider: "codex", item: { type: "assistant_message", text: "idle?" } });
    await vi.waitFor(() =>
      expect(
        s1.feishu.updates.some(
          (u) => u.messageId === card1Id && JSON.stringify(u.card).includes("已结束（状态待核对）"),
        ),
      ).toBe(true),
    );
    expect(s1.store.state.notified.some((n) => n.key === "a1:t1")).toBe(false);
    expect(s1.feishu.texts).toHaveLength(0);

    // Real failed hook arrives -> must not be deduped, updates same card & sends real reminder
    s1.paseo.readBehavior = async (aid, opts) => ({
      ...page({ agentId: aid }, "working", "t1", false),
      entries: [
        {
          provider: "codex",
          turnId: "t1",
          timestamp: "now",
          seqStart: 1,
          seqEnd: 1,
          sourceSeqRanges: [],
          collapsed: [],
          item: { type: "assistant_message", text: "partial error trace" },
        },
      ],
    });
    s1.session.onTurnEnded("a1", "A1", "t1", { kind: "failed", error: { message: "boom" } });
    await s1.session.idle();
    expect(s1.feishu.cards).toHaveLength(1);
    const lastUpdate1 = JSON.stringify(s1.feishu.updates.at(-1));
    expect(lastUpdate1).toContain(card1Id);
    expect(lastUpdate1).toContain("失败");
    expect(s1.feishu.texts.map((t) => t.text)).toEqual(["A1 · 失败：boom"]);
    expect(s1.store.state.notified.some((n) => n.key === "a1:t1")).toBe(true);
    await s1.session.close();

    // Sub-case 2: canceled turn
    const s2 = await createBoundStack();
    s2.paseo.readBehavior = async () => page({}, "working-2", "t2", true);
    s2.session.onTurnStarted("a1", "A1", "t2");
    await vi.waitFor(() => expect(s2.feishu.cards).toHaveLength(1));
    const card2Id = s2.feishu.cards[0]!.messageId;

    s2.paseo.readBehavior = async () => page({}, "working-2", "t2", false);
    s2.paseo.emitTimeline("a1", { type: "timeline", provider: "codex", item: { type: "assistant_message", text: "stop" } });
    await vi.waitFor(() =>
      expect(
        s2.feishu.updates.some(
          (u) => u.messageId === card2Id && JSON.stringify(u.card).includes("已结束（状态待核对）"),
        ),
      ).toBe(true),
    );
    expect(s2.store.state.notified.some((n) => n.key === "a1:t2")).toBe(false);

    s2.session.onTurnEnded("a1", "A1", "t2", { kind: "canceled", reason: "user" });
    await s2.session.idle();
    expect(s2.feishu.cards).toHaveLength(1);
    expect(JSON.stringify(s2.feishu.updates.at(-1))).toContain("已取消");
    expect(s2.feishu.texts.map((t) => t.text)).toEqual(["A1 · 已取消：user"]);
    expect(s2.store.state.notified.some((n) => n.key === "a1:t2")).toBe(true);
    await s2.session.close();
  });

  it("R4-7: concurrent shellKill and shellPoll preserve monotonic endedAt and notified without duplicate or lost shellResult cards", async () => {
    // Sub-case 1: shellKill blocks inside kill() while shellPoll observes exit and sends Result Card #1;
    // resolving kill() afterwards must NOT overwrite endedAt/notified back to null/false or trigger Result Card #2.
    const s1 = await createBoundStack({ deps: { shellPollMs: 5 } });
    await s1.session.handleText(incoming("/shell ls", "sh-r4-7-1"));
    await vi.waitFor(() => expect(s1.shell.started).toHaveLength(1));
    const job1Id = s1.shell.started[0]!.id;

    const killEntered = deferred<void>();
    const killGate = deferred<void>();
    const origKill = s1.shell.kill.bind(s1.shell);
    s1.shell.kill = async (job) => {
      killEntered.resolve();
      await killGate.promise;
      return origKill(job);
    };

    const pKill = s1.session.handleText(incoming(`/shell kill ${job1Id}`, "sh-r4-7-kill1"));
    await killEntered.promise;

    // While shellKill is blocked in kill(), let shellPoll observe job exit and send the single result card
    s1.shell.exit = { code: 0, output: "finished-during-kill" };
    await vi.waitFor(() =>
      expect(
        s1.feishu.cards.filter((c) => JSON.stringify(c.card).includes("finished-during-kill")),
      ).toHaveLength(1),
    );
    expect(s1.store.state.shellJobs[0]?.endedAt).not.toBeNull();
    expect(s1.store.state.shellJobs[0]?.notified).toBe(true);

    // Unblock kill() -> stale { alreadyEnded: false, settled: { endedAt: null, notified: false } } arrives
    killGate.resolve();
    await pKill;
    await vi.waitFor(() =>
      expect(s1.feishu.texts.some((t) => t.text.includes(`已向 #${job1Id} 发送终止信号`))).toBe(true),
    );
    await new Promise((r) => setTimeout(r, 25));
    await s1.session.idle();

    expect(s1.store.state.shellJobs[0]?.endedAt).not.toBeNull();
    expect(s1.store.state.shellJobs[0]?.notified).toBe(true);
    expect(
      s1.feishu.cards.filter((c) => JSON.stringify(c.card).includes("finished-during-kill")),
    ).toHaveLength(1);
    await s1.session.close();

    // Sub-case 2: shellKill discovers alreadyEnded BEFORE shellPoll runs -> delivers shellResult once and sets notified=true
    const s2 = await createBoundStack({ deps: { shellPollMs: 5000 } });
    await s2.session.handleText(incoming("/shell echo hi", "sh-r4-7-2"));
    await vi.waitFor(() => expect(s2.shell.started).toHaveLength(1));
    const job2Id = s2.shell.started[0]!.id;

    s2.shell.exit = { code: 0, output: "ended-before-poll" };
    await s2.session.handleText(incoming(`/shell kill ${job2Id}`, "sh-r4-7-kill2"));
    await s2.session.idle();

    expect(s2.feishu.texts.some((t) => t.text.includes(`#${job2Id} 已经结束了`))).toBe(true);
    expect(
      s2.feishu.cards.filter((c) => JSON.stringify(c.card).includes("ended-before-poll")),
    ).toHaveLength(1);
    expect(s2.store.state.shellJobs[0]?.notified).toBe(true);
    await s2.session.close();
  });

  it("R4-8a: precheckSend(not_found) runs full archived teardown and blocks stale permission card clicks", async () => {
    const s = await createBoundStack();
    s.paseo.readBehavior = async () => page({}, "working", "t1", true);
    s.session.onTurnStarted("a1", "A1", "t1");
    await vi.waitFor(() => expect(s.feishu.cards).toHaveLength(1));

    // Queue a message behind t1
    await s.session.handleText(incoming("queued-8a", "m-8a"));
    expect(s.store.state.queue["a1"]).toHaveLength(1);

    // Hold precheckSend in flight when t1 ends
    const precheckEntered = deferred<void>();
    const precheckGate = deferred<{ ok: true } | { ok: false; reason: "not_found" }>();
    s.paseo.precheckBehavior = async () => {
      precheckEntered.resolve();
      return precheckGate.promise;
    };
    s.paseo.readBehavior = async () => page({});
    s.session.onTurnEnded("a1", "A1", "t1", { kind: "completed" });
    await precheckEntered.promise;

    // While precheckSend is in flight, a permission card and an active turn arrive on A1
    const perm = makeToolPerm("req-r4-8a", "a1");
    s.paseo.pendings.set("a1", [perm]);
    s.session.onPermissionRequested("a1", "A1", perm);
    await vi.waitFor(() => expect(s.feishu.cards.some((c) => JSON.stringify(c.card).includes("允许本次"))).toBe(true));
    const permCard = s.feishu.cards.find((c) => JSON.stringify(c.card).includes("允许本次"))!;
    const tok = extractBtnToken(permCard.card, "允许本次");

    // Precheck completes with not_found -> must run full teardown!
    precheckGate.resolve({ ok: false, reason: "not_found" });
    await s.session.idle();

    // 1) Pending permission card must be expired and subsequent click rejected
    expect(
      s.feishu.updates.some((u) => u.messageId === permCard.messageId && JSON.stringify(u.card).includes("当前会话不可用")),
    ).toBe(true);
    const clickRes = await s.session.handleCardAction({
      messageId: permCard.messageId,
      chatId: CHAT,
      action: { action: "permission_action", t: tok },
    });
    expect(clickRes).toEqual({ toast: { type: "info", content: "卡片已过期" } });
    expect(s.paseo.responds).toHaveLength(0);

    // 2) Bound session must be marked unavailable/archived: follow-up text refuses to send, no further turn cards
    const cardsBefore = s.feishu.cards.length;
    await s.session.handleText(incoming("after-not-found", "m-8a-after"));
    await s.session.idle();
    expect(s.sends).toHaveLength(0);
    expect(s.feishu.texts.at(-1)?.text).toContain("已归档");
    s.session.onTurnStarted("a1", "A1", "t-after");
    await s.session.idle();
    expect(s.feishu.cards).toHaveLength(cardsBefore);

    await s.session.close();
  });

  it("R4-8d-1: not_pending after observed matching deny preserves observedBehavior and skips followUpWait on plan rejection", async () => {
    vi.useFakeTimers();
    try {
      const s = await createBoundStack({ deps: { idleFlushDelayMs: 600 } });
      await vi.advanceTimersByTimeAsync(20);
      await s.session.idle();

      const plan = makePlanPerm("req-r4-8d-1", "a1");
      s.paseo.pendings.set("a1", [plan]);
      s.session.onPermissionRequested("a1", "A1", plan);
      await vi.advanceTimersByTimeAsync(20);
      await s.session.idle();

      const planCard = s.feishu.cards.at(-1)!;
      const denyTok = extractBtnToken(planCard.card, "Reject");

      await s.session.handleText(incoming("queued-after-plan-deny", "m-8d-1"));
      expect(s.sends).toHaveLength(0);

      // Hold respondPermission(deny) in flight, then emit matching desktop deny before not_pending returns
      const respGate = deferred<RespondPermissionResult>();
      s.paseo.respondBehavior = async () => respGate.promise;
      await s.session.handleCardAction({
        messageId: planCard.messageId,
        chatId: CHAT,
        action: { action: "permission_action", t: denyTok },
      });
      await vi.waitFor(() => expect(s.paseo.responds).toHaveLength(1));

      s.paseo.pendings.set("a1", []);
      s.session.onPermissionResolved("a1", "A1", "req-r4-8d-1", { behavior: "deny" });
      await vi.advanceTimersByTimeAsync(5);

      respGate.resolve({ ok: false, reason: "not_pending" });
      // Check well before 600ms idleFlushDelayMs: deny must advance queue immediately without arming followUpWait
      await vi.advanceTimersByTimeAsync(20);
      expect(s.store.state.decidedPermissions["req-r4-8d-1"]?.decision).toBe("resolved_elsewhere");
      expect(s.sends.map((x) => x.text)).toEqual(["queued-after-plan-deny"]);

      await vi.advanceTimersByTimeAsync(600);
      await s.session.idle();
      await s.session.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("R4-8d-2: retiredCards PATCH hitting CardTimeoutError still emits compensating expired card overwrite", async () => {
    vi.useFakeTimers();
    try {
      const s = await createBoundStack({ deps: { cardWriteTimeoutMs: 5_000 } });
      await vi.advanceTimersByTimeAsync(20);
      await s.session.idle();

      const rawQ = {
        id: "req-r4-8d-2",
        provider: "codex",
        kind: "question",
        name: "AskUserQuestion",
        title: "Pick",
        description: "Pick one",
        input: { questions: [{ question: "Which?", header: "Which", options: [{ label: "A" }], allowOther: true }] },
      };
      const permQ: PendingPermission = {
        requestId: "req-r4-8d-2",
        agentId: "a1",
        kind: "question",
        title: "Pick",
        summary: "Pick one",
        questions: [
          {
            question: "Which?",
            header: "Which",
            options: [{ label: "A" }],
            multiSelect: false,
            allowOther: true,
            allowEmpty: false,
          },
        ],
        mappable: true,
      };
      s.paseo.pendings.set("a1", [permQ]);
      const snapQ = () =>
        page({ agent: { title: "A1", status: "idle", pendingPermissions: [rawQ] } as unknown as TimelinePage["agent"] });
      s.paseo.readBehavior = async (id) => (id === "a1" ? snapQ() : page({ agentId: id }));
      s.session.onPermissionRequested("a1", "A1", permQ);
      await vi.advanceTimersByTimeAsync(20);
      await s.session.idle();

      const oldCard = s.feishu.cards.at(-1)!;
      const oldSubmit = extractBtnToken(oldCard.card, "提交自定义回答");

      // Hang rotate PATCH until CardTimeoutError (5_000ms) without awaiting idle()
      s.feishu.updateCardBehavior = async (mid, card) => {
        if (mid === oldCard.messageId && JSON.stringify(card).includes("请输入自定义回答")) {
          return new Promise<void>(() => {});
        }
        s.feishu.updates.push({ messageId: mid, card });
      };

      await s.session.handleCardAction({
        messageId: oldCard.messageId,
        chatId: CHAT,
        action: { action: "question_submit", t: oldSubmit },
        formValue: { q0_txt: "   " },
      });
      await vi.advanceTimersByTimeAsync(20);

      // Switch A -> B -> A before CardTimeoutError so oldCard moves into rec.retiredCards
      await s.session.handleText(incoming("/sessions", "m-sess-8d2-1"));
      await vi.advanceTimersByTimeAsync(50);
      const pick1 = s.feishu.cards.at(-1)!;
      const rev1 = s.store.state.binding!.pickerRevision;
      await s.session.handleCardAction({
        messageId: pick1.messageId,
        chatId: CHAT,
        action: { action: "select_workspace", workspaceId: "w1", pickerRevision: rev1 },
      });
      await vi.advanceTimersByTimeAsync(50);
      await s.session.handleCardAction({
        messageId: pick1.messageId,
        chatId: CHAT,
        action: { action: "select_agent", agentId: "a2", pickerRevision: rev1 },
      });
      await vi.advanceTimersByTimeAsync(50);
      expect(s.session.currentScope()?.agentId).toBe("a2");

      // Switch B -> A (still well before 5_000ms CardTimeoutError) -> backfill puts oldCard in retiredCards
      await s.session.handleText(incoming("/sessions", "m-sess-8d2-2"));
      await vi.advanceTimersByTimeAsync(50);
      const pick2 = s.feishu.cards.at(-1)!;
      const rev2 = s.store.state.binding!.pickerRevision;
      await s.session.handleCardAction({
        messageId: pick2.messageId,
        chatId: CHAT,
        action: { action: "select_workspace", workspaceId: "w1", pickerRevision: rev2 },
      });
      await vi.advanceTimersByTimeAsync(50);
      await s.session.handleCardAction({
        messageId: pick2.messageId,
        chatId: CHAT,
        action: { action: "select_agent", agentId: "a1", pickerRevision: rev2 },
      });
      await vi.advanceTimersByTimeAsync(50);
      expect(s.session.currentScope()?.agentId).toBe("a1");

      const updatesBeforeTimeout = s.feishu.updates.filter((u) => u.messageId === oldCard.messageId).length;

      // Advance past cardWriteTimeoutMs so hung rotate PATCH hits retiredIdx >= 0 with CardTimeoutError
      await vi.advanceTimersByTimeAsync(5_100);
      await s.session.idle();

      const oldUpdatesAfter = s.feishu.updates.filter((u) => u.messageId === oldCard.messageId);
      expect(oldUpdatesAfter.length).toBeGreaterThan(updatesBeforeTimeout);
      expect(JSON.stringify(oldUpdatesAfter.at(-1)!.card)).toContain("Paseo · 请求已过期");
      await s.session.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("R5-1: close/crash during in-flight dispatchSend replays safely via stable Paseo messageId dedup without duplicate provider delivery", async () => {
    // Part A (exact GPT #1 & Gemini #1 race): m1 & m2 queued -> m1 enters handle.send (completed receipt on Paseo),
    // another step holds ctx.save() -> close() drops pending sendDispatched / doneSend before inFlight clears ->
    // restart replays m1 with identical messageId -> Paseo MessageReceipts returns ok without re-executing provider!
    const sharedReceipts = new Map<string, ReceiptEntry>();
    const s = await createBoundStack();
    s.paseo.receipts = sharedReceipts;
    s.paseo.readBehavior = async () => page({}, "busy", "t1", true);
    await s.session.idle();
    await s.session.handleText(incoming("m1-r5-1", "id-r5-1a"));
    await s.session.handleText(incoming("m2-r5-1", "id-r5-1b"));

    const m1Gate = deferred<SendResult>();
    s.paseo.sendBehavior = async (_k, _a, text, behavior) => {
      if (text === "m1-r5-1") {
        // Simulates handle.send() reaching Paseo server, executing provider once, and writing completed receipt
        sharedReceipts.set("a1:id-r5-1a", { state: "completed", activeTurnBehavior: behavior ?? "interrupt" });
        return m1Gate.promise;
      }
      return { ok: true };
    };
    s.paseo.readBehavior = async () => page({});
    s.session.onTurnEnded("a1", "A1", "t1", { kind: "completed" });
    await vi.waitFor(() => expect(s.sends.some((x) => x.text === "m1-r5-1")).toBe(true));

    // Block another queued step in ctx.save() so sendDispatched (if posted) is queued behind it and dropped by close()
    const holdSaveEntered = deferred<void>();
    const holdSaveGate = deferred<boolean>();
    s.store.saveBehavior = (next) => {
      if (next.sendBehavior === "steer") {
        holdSaveEntered.resolve();
        return holdSaveGate.promise;
      }
      return true;
    };
    const pBehavior = s.session.handleText(incoming("/behavior steer", "id-beh-r51"));
    await holdSaveEntered.promise;

    const closing = s.session.close();
    holdSaveGate.resolve(true);
    m1Gate.resolve({ ok: true });
    await closing;
    await pBehavior;

    // On restart with the same shared Paseo receipts store: m1 MUST NOT execute a second time on provider!
    const sRestart = await createBoundStack({ persisted: s.store.state });
    sRestart.paseo.receipts = sharedReceipts;
    await vi.waitFor(() => expect(sRestart.sends.some((x) => x.text === "m2-r5-1")).toBe(true));
    await sRestart.session.idle();

    const m1Execs =
      s.paseo.providerExecutions.filter((x) => x.text === "m1-r5-1").length +
      sRestart.paseo.providerExecutions.filter((x) => x.text === "m1-r5-1").length;
    expect(m1Execs).toBe(1);
    expect(sRestart.feishu.texts.some((t) => t.text.includes("可能已发出"))).toBe(false);
    expect(sRestart.store.state.inFlight["a1"]).toBeUndefined();
    await sRestart.session.close();

    // Part B: pending receipt on Paseo (crashed/closed before completed receipt) -> replay hits agent_request_outcome_unknown -> clears inFlight & warns once
    const pendingReceipts = new Map<string, ReceiptEntry>();
    const s2 = await createBoundStack();
    s2.paseo.receipts = pendingReceipts;
    s2.paseo.readBehavior = async () => page({}, "busy", "t1", true);
    await s2.session.idle();
    await s2.session.handleText(incoming("m1-pending", "id-r5-1-pend"));
    await s2.session.handleText(incoming("m2-after-pend", "id-r5-1-next"));

    const pendGate = deferred<SendResult>();
    s2.paseo.sendBehavior = async (_k, _a, text, behavior) => {
      if (text === "m1-pending") {
        pendingReceipts.set("a1:id-r5-1-pend", { state: "pending", activeTurnBehavior: behavior ?? "interrupt" });
        return pendGate.promise;
      }
      return { ok: true };
    };
    s2.paseo.readBehavior = async () => page({});
    s2.session.onTurnEnded("a1", "A1", "t1", { kind: "completed" });
    await vi.waitFor(() => expect(s2.sends.some((x) => x.text === "m1-pending")).toBe(true));
    await s2.session.close();
    pendGate.resolve({ ok: false, reason: "unknown" });

    const s2Restart = await createBoundStack({ persisted: s2.store.state });
    s2Restart.paseo.receipts = pendingReceipts;
    await vi.waitFor(() => expect(s2Restart.sends.some((x) => x.text === "m2-after-pend")).toBe(true));
    await s2Restart.session.idle();
    expect(s2Restart.feishu.texts.some((t) => t.text.includes("发送结果不确定"))).toBe(true);
    expect(s2Restart.store.state.inFlight["a1"]).toBeUndefined();
    await s2Restart.session.close();
  });

  it("R6-1 (supersedes R5-2): /shell pre-persists starting job before spawn, close() never awaits shellStart, and restart recovers via pid/log or warns", async () => {
    // Sub-case A: close() never blocks even when shell.start hangs indefinitely, while pre-persisted starting job is already on disk
    const sHang = await createBoundStack();
    await sHang.session.idle();
    await sHang.session.handleText(incoming("/shell rm -rf tmp", "sh-r6-1a"));
    const confirmHangId = sHang.store.state.shellPending!.id;

    const hangEntered = deferred<void>();
    sHang.shell.start = async () => {
      hangEntered.resolve();
      return new Promise<ShellJob>(() => {});
    };
    const pConfirmHang = sHang.session.handleCardAction({
      messageId: "c-r6-1a",
      chatId: CHAT,
      action: { action: "shell_confirm", id: confirmHangId },
    });
    await hangEntered.promise;

    expect(sHang.store.state.shellJobs).toHaveLength(1);
    expect(sHang.store.state.shellJobs[0]).toMatchObject({
      command: "rm -rf tmp",
      cwd: "/tmp/ws-a1",
      pid: null,
      status: "starting",
    });

    const t0 = Date.now();
    await sHang.session.close();
    expect(Date.now() - t0).toBeLessThan(200);
    expect(await pConfirmHang).toEqual({ toast: { type: "loading", content: "正在执行…" } });

    // Sub-case B: spawn succeeds with pid 99123, post-spawn save fails, close() runs -> disk keeps starting job -> restart recovers pid via .pid/.log for /shell log & kill
    const sPostFail = await createBoundStack();
    await sPostFail.session.idle();
    await sPostFail.session.handleText(incoming("/shell rm -rf tmp", "sh-r6-1b"));
    const confirmPostId = sPostFail.store.state.shellPending!.id;

    let startedJobId = "";
    const spawned = deferred<void>();
    let failPostSpawnSave = false;
    sPostFail.store.saveBehavior = (next) => {
      if (failPostSpawnSave && next.shellJobs.some((j) => j.pid === 99123)) return false;
      return true;
    };
    sPostFail.shell.start = async ({ id, command, cwd, chatId }) => {
      startedJobId = id;
      failPostSpawnSave = true;
      spawned.resolve();
      return {
        id,
        command,
        cwd,
        chatId,
        startedAt: 100,
        endedAt: null,
        exitCode: null,
        pid: 99123,
        logPath: sPostFail.shell.logPath(id),
        notified: false,
        status: "running",
      };
    };

    const pConfirmPost = sPostFail.session.handleCardAction({
      messageId: "c-r6-1b",
      chatId: CHAT,
      action: { action: "shell_confirm", id: confirmPostId },
    });
    await spawned.promise;
    await sPostFail.session.idle();
    await sPostFail.session.close();
    await pConfirmPost;

    expect(sPostFail.store.state.shellJobs[0]).toMatchObject({
      id: startedJobId,
      pid: null,
      status: "starting",
    });

    const reopenShell = fakeShell();
    reopenShell.probeBehavior = async (job) => ({
      kind: "recovered",
      job: { ...job, pid: 99123, status: "running" },
    });
    reopenShell.exit = null;
    reopenShell.readTail = async () => "r6-1-log-tail";
    const killedJobs: ShellJob[] = [];
    reopenShell.kill = async (job) => {
      killedJobs.push(job);
      reopenShell.killed.push(job.id);
      return { ok: true };
    };
    const sReopen = await createBoundStack({ persisted: sPostFail.store.state, shell: reopenShell });
    await sReopen.session.idle();

    expect(sReopen.store.state.shellJobs[0]).toMatchObject({
      id: startedJobId,
      pid: 99123,
      status: "running",
    });

    await sReopen.session.handleText(incoming(`/shell log ${startedJobId}`, "sh-log-r61b"));
    await sReopen.session.idle();
    expect(sReopen.feishu.cards.some((c) => JSON.stringify(c.card).includes("r6-1-log-tail"))).toBe(true);

    await sReopen.session.handleText(incoming(`/shell kill ${startedJobId}`, "sh-kill-r61b"));
    await sReopen.session.idle();
    expect(killedJobs.map((j) => j.pid)).toEqual([99123]);
    expect(sReopen.feishu.texts.at(-1)?.text).toContain("发送终止信号");
    await sReopen.session.close();

    // Sub-case C: restart log_only starting job (no .pid) -> user warned, /shell log works, /shell kill refuses cleanly without calling kill()
    const logOnlyInit = emptyState();
    logOnlyInit.binding = {
      chatId: CHAT,
      openId: OWNER,
      agentId: "a1",
      bindingRevision: 1,
      pickerMessageId: null,
      pickerRevision: 0,
      pickerWorkspaceId: null,
    };
    logOnlyInit.shellJobs = [
      {
        id: "job-logonly",
        command: "sleep 60",
        cwd: "/tmp/ws-a1",
        chatId: CHAT,
        startedAt: 100,
        endedAt: null,
        exitCode: null,
        pid: null,
        logPath: "/tmp/job-logonly.log",
        notified: false,
        status: "starting",
      },
    ];
    const logOnlyShell = fakeShell();
    logOnlyShell.probeBehavior = async (job) => ({
      kind: "log_only",
      job: { ...job, status: "running" },
    });
    logOnlyShell.exit = null;
    logOnlyShell.readTail = async () => "log-only-tail";
    const sLogOnly = await createBoundStack({ persisted: logOnlyInit, shell: logOnlyShell });
    await sLogOnly.session.idle();
    expect(sLogOnly.feishu.texts.some((t) => t.text.includes("#job-logonly") && t.text.includes("PID"))).toBe(true);

    await sLogOnly.session.handleText(incoming("/shell log job-logonly", "sh-log-only"));
    await sLogOnly.session.idle();
    expect(sLogOnly.feishu.cards.some((c) => JSON.stringify(c.card).includes("log-only-tail"))).toBe(true);

    await sLogOnly.session.handleText(incoming("/shell kill job-logonly", "sh-kill-only"));
    await sLogOnly.session.idle();
    expect(logOnlyShell.killed).toHaveLength(0);
    expect(sLogOnly.feishu.texts.at(-1)?.text).toContain("PID");
    expect(sLogOnly.feishu.texts.at(-1)?.text).not.toContain("发送终止信号");
    await sLogOnly.session.close();

    // Sub-case D: restart missing starting job (no .exit/.pid/.log) -> marked ended/notified and warns user
    const missingInit = emptyState();
    missingInit.binding = logOnlyInit.binding;
    missingInit.shellJobs = [
      {
        id: "job-missing",
        command: "echo vanished",
        cwd: "/tmp/ws-a1",
        chatId: CHAT,
        startedAt: 100,
        endedAt: null,
        exitCode: null,
        pid: null,
        logPath: "/tmp/job-missing.log",
        notified: false,
        status: "starting",
      },
    ];
    const missingShell = fakeShell();
    missingShell.probeBehavior = async (job) => ({
      kind: "missing",
      job: { ...job, endedAt: 500, exitCode: null, notified: true },
    });
    const sMissing = await createBoundStack({ persisted: missingInit, shell: missingShell });
    await sMissing.session.idle();
    expect(sMissing.store.state.shellJobs[0]?.endedAt).toBe(500);
    expect(sMissing.store.state.shellJobs[0]?.notified).toBe(true);
    expect(sMissing.feishu.texts.some((t) => t.text.includes("#job-missing") && t.text.includes("宿主机"))).toBe(true);
    await sMissing.session.close();

    // Sub-case E: pre-spawn ctx.save() fails -> never calls shell.start(), rolls back shellJobs (and shellPending)
    const sPreFail = await createBoundStack();
    await sPreFail.session.idle();
    sPreFail.store.saveBehavior = (next) => !next.shellJobs.some((j) => j.status === "starting");
    await sPreFail.session.handleText(incoming("/shell ls", "sh-prefail-plain"));
    expect(sPreFail.shell.started).toHaveLength(0);
    expect(sPreFail.store.state.shellJobs).toHaveLength(0);
    expect(sPreFail.feishu.texts.at(-1)?.text).toContain("状态写盘失败");

    sPreFail.store.saveBehavior = null;
    await sPreFail.session.handleText(incoming("/shell rm -rf x", "sh-prefail-danger"));
    const dangerId = sPreFail.store.state.shellPending!.id;
    sPreFail.store.saveBehavior = (next) => !next.shellJobs.some((j) => j.status === "starting");
    const preFailResp = await sPreFail.session.handleCardAction({
      messageId: "c-prefail",
      chatId: CHAT,
      action: { action: "shell_confirm", id: dangerId },
    });
    await sPreFail.session.idle();
    expect(preFailResp).toEqual({ toast: { type: "error", content: "状态写盘失败，请稍后重试" } });
    expect(sPreFail.shell.started).toHaveLength(0);
    expect(sPreFail.store.state.shellJobs).toHaveLength(0);
    expect(sPreFail.store.state.shellPending?.id).toBe(dangerId);
    await sPreFail.session.close();

    // Sub-case F: shell.start() rejects -> removes starting job cleanly and notifies failure
    const sRej = await createBoundStack();
    await sRej.session.idle();
    sRej.shell.start = async () => {
      throw new Error("spawn ENOENT");
    };
    await sRej.session.handleText(incoming("/shell missing-bin", "sh-rej-f"));
    await sRej.session.idle();
    expect(sRej.store.state.shellJobs).toHaveLength(0);
    expect(sRej.feishu.texts.at(-1)?.text).toContain("命令未能启动");
    await sRej.session.close();
  });

  it("R5-3: seal_on_idle creates neutral final card and falls back to text when turn_started had no card before disconnect", async () => {
    // Sub-case A: turn_started -> disconnect before card exists -> reconnect idle snapshot -> sends new neutral card, still overwritable by real hookTurnEnded
    let nowMs1 = 1_000;
    const s1 = await createBoundStack({ deps: { timelineReadIntervalMs: 500, now: () => nowMs1 } });
    await s1.session.idle();
    expect(s1.feishu.cards).toHaveLength(0);

    nowMs1 = 1_100;
    s1.session.onTurnStarted("a1", "A1", "t-nocard");
    s1.paseo.ready = false;
    await s1.session.idle();
    expect(s1.feishu.cards).toHaveLength(0);

    s1.paseo.readBehavior = async () => ({
      ...page({ agentId: "a1" }, "", "t-nocard", false),
      entries: [
        {
          provider: "codex",
          turnId: "t-nocard",
          timestamp: "now",
          seqStart: 1,
          seqEnd: 1,
          sourceSeqRanges: [],
          collapsed: [],
          item: { type: "assistant_message", text: "断线前完成的回答" },
        },
      ],
    });
    nowMs1 = 2_000;
    s1.paseo.ready = true;
    await vi.waitFor(() => expect(s1.feishu.cards).toHaveLength(1));
    await s1.session.idle();
    const neutralCard = JSON.stringify(s1.feishu.cards[0]!.card);
    expect(neutralCard).toContain("已结束（状态待核对）");
    expect(neutralCard).toContain("断线前完成的回答");
    expect(s1.store.state.notified.some((n) => n.key === "a1:t-nocard")).toBe(false);

    // Subsequent real hookTurnEnded updates the exact same card and emits real failure reminder
    s1.session.onTurnEnded("a1", "A1", "t-nocard", { kind: "failed", error: { message: "late-fail" } });
    await s1.session.idle();
    expect(s1.feishu.cards).toHaveLength(1);
    expect(JSON.stringify(s1.feishu.updates.at(-1))).toContain("失败");
    expect(s1.feishu.texts.map((t) => t.text)).toEqual(["A1 · 失败：late-fail"]);
    await s1.session.close();

    // Sub-case B: card send rejects during cardless seal_on_idle -> falls back to plain text header + body
    let nowMs2 = 1_000;
    const s2 = await createBoundStack({ deps: { timelineReadIntervalMs: 500, now: () => nowMs2 } });
    await s2.session.idle();
    nowMs2 = 1_100;
    s2.session.onTurnStarted("a1", "A1", "t-nocard-fb");
    s2.paseo.ready = false;
    await s2.session.idle();

    s2.feishu.sendCardBehavior = async () => {
      throw new Error("card API down");
    };
    s2.paseo.readBehavior = async () => ({
      ...page({ agentId: "a1" }, "", "t-nocard-fb", false),
      entries: [
        {
          provider: "codex",
          turnId: "t-nocard-fb",
          timestamp: "now",
          seqStart: 1,
          seqEnd: 1,
          sourceSeqRanges: [],
          collapsed: [],
          item: { type: "assistant_message", text: "兜底正文" },
        },
      ],
    });
    nowMs2 = 2_000;
    s2.paseo.ready = true;
    await vi.waitFor(() => expect(s2.feishu.texts).toHaveLength(1));
    expect(s2.feishu.texts[0]!.text).toContain("Agent A · 已结束（状态待核对）");
    expect(s2.feishu.texts[0]!.text).toContain("兜底正文");
    await s2.session.close();
  });

  it("R5-4: snapshot-sealed anonymous turn does not hijack subsequent t2 or post-send anonymous turn_ended, while still allowing un-sent late anonymous finalize", async () => {
    // Sub-case A (Gemini #2): anonymous turn 1 -> card msg-1 -> disconnect + reconnect idle snapshot seals msg-1 neutrally -> turn 2 ("t2") misses turn_started -> creates msg-2 without overwriting msg-1
    let nowMs1 = 1_000;
    const s1 = await createBoundStack({ deps: { timelineReadIntervalMs: 5, cardWriteIntervalMs: 5, now: () => nowMs1 } });
    await s1.session.idle();

    s1.paseo.readBehavior = async () => page({ agentId: "a1" }, "回合1进度", null, true);
    nowMs1 = 1_100;
    s1.session.onTurnStarted("a1", "A1", null);
    await vi.waitFor(() => expect(s1.feishu.cards).toHaveLength(1));
    await s1.session.idle();
    const msg1 = s1.feishu.cards[0]!;
    expect(JSON.stringify(msg1.card)).toContain("处理中");

    // Disconnect and miss turn 1 hookTurnEnded, then reconnect idle snapshot -> neutral seal on msg-1
    s1.paseo.ready = false;
    await s1.session.idle();
    s1.paseo.readBehavior = async () => page({ agentId: "a1" }, "", null, false);
    nowMs1 = 1_200;
    s1.paseo.ready = true;
    await vi.waitFor(() =>
      expect(
        s1.feishu.updates.some((u) => u.messageId === msg1.messageId && JSON.stringify(u.card).includes("已结束（状态待核对）")),
      ).toBe(true),
    );
    await s1.session.idle();

    // Turn 2 misses hookTurnStarted("t2") and only arrives as hookTurnEnded("t2")
    s1.paseo.readBehavior = async () => page({ agentId: "a1" }, "回合2最终答案", "t2", false);
    nowMs1 = 1_300;
    s1.session.onTurnEnded("a1", "A1", "t2", { kind: "completed" });
    await s1.session.idle();

    expect(
      s1.feishu.updates
        .filter((u) => u.messageId === msg1.messageId)
        .some((u) => JSON.stringify(u.card).includes("回合2最终答案")),
    ).toBe(false);
    expect(s1.feishu.cards).toHaveLength(2);
    expect(JSON.stringify(s1.feishu.cards[1]!.card)).toContain("回合2最终答案");
    expect(s1.feishu.texts.map((t) => t.text)).toEqual(["A1 · 已完成"]);
    await s1.session.close();

    // Sub-case B: snapshot-sealed anonymous turn 1 + new user send (bound.sent armed) -> late anonymous hookTurnEnded(null) must NOT overwrite msg-1
    let nowMs2 = 1_000;
    const s2 = await createBoundStack({ deps: { timelineReadIntervalMs: 5, cardWriteIntervalMs: 5, now: () => nowMs2 } });
    await s2.session.idle();

    s2.paseo.readBehavior = async () => page({ agentId: "a1" }, "回合1内容", null, true);
    nowMs2 = 1_100;
    s2.session.onTurnStarted("a1", "A1", null);
    await vi.waitFor(() => expect(s2.feishu.cards).toHaveLength(1));
    await s2.session.idle();
    const s2Msg1 = s2.feishu.cards[0]!;

    s2.paseo.ready = false;
    await s2.session.idle();
    s2.paseo.readBehavior = async () => page({ agentId: "a1" }, "", null, false);
    nowMs2 = 1_200;
    s2.paseo.ready = true;
    await vi.waitFor(() =>
      expect(
        s2.feishu.updates.some((u) => u.messageId === s2Msg1.messageId && JSON.stringify(u.card).includes("已结束（状态待核对）")),
      ).toBe(true),
    );
    await s2.session.idle();

    const updatesBeforeLate = s2.feishu.updates.length;
    const sendGate = deferred<SendResult>();
    s2.paseo.sendBehavior = async () => sendGate.promise;
    const sendPromise = s2.session.handleText(incoming("后续问题", "m-r5-4b"));
    await vi.waitFor(() => expect(s2.sends.some((x) => x.text === "后续问题")).toBe(true));

    s2.session.onTurnEnded("a1", "A1", null, { kind: "failed", error: { message: "late-anon" } });
    await new Promise((r) => setTimeout(r, 20));

    expect(
      s2.feishu.updates
        .slice(updatesBeforeLate)
        .filter((u) => u.messageId === s2Msg1.messageId)
        .some((u) => JSON.stringify(u.card).includes("失败") || JSON.stringify(u.card).includes("late-anon")),
    ).toBe(false);
    expect(s2.feishu.texts.some((t) => t.text.includes("late-anon"))).toBe(false);

    sendGate.resolve({ ok: true });
    await sendPromise;
    await s2.session.close();

    // Sub-case C: snapshot-sealed anonymous turn 1 + NO new send -> late anonymous hookTurnEnded(null) DOES update msg-1 in place
    let nowMs3 = 1_000;
    const s3 = await createBoundStack({ deps: { timelineReadIntervalMs: 5, cardWriteIntervalMs: 5, now: () => nowMs3 } });
    await s3.session.idle();

    s3.paseo.readBehavior = async () => page({ agentId: "a1" }, "匿名进度", null, true);
    nowMs3 = 1_100;
    s3.session.onTurnStarted("a1", "A1", null);
    await vi.waitFor(() => expect(s3.feishu.cards).toHaveLength(1));
    await s3.session.idle();
    const s3Msg1 = s3.feishu.cards[0]!;

    s3.paseo.ready = false;
    await s3.session.idle();
    s3.paseo.readBehavior = async () => page({ agentId: "a1" }, "", null, false);
    nowMs3 = 1_200;
    s3.paseo.ready = true;
    await vi.waitFor(() =>
      expect(
        s3.feishu.updates.some((u) => u.messageId === s3Msg1.messageId && JSON.stringify(u.card).includes("已结束（状态待核对）")),
      ).toBe(true),
    );
    await s3.session.idle();

    s3.session.onTurnEnded("a1", "A1", null, { kind: "failed", error: { message: "anon-fail" } });
    await s3.session.idle();
    expect(s3.feishu.cards).toHaveLength(1);
    expect(
      s3.feishu.updates.filter((u) => u.messageId === s3Msg1.messageId).some((u) => JSON.stringify(u.card).includes("失败")),
    ).toBe(true);
    expect(s3.feishu.texts.map((t) => t.text)).toEqual(["A1 · 失败：anon-fail"]);
    await s3.session.close();
  });

  it("R6-2: idle/direct sends persist inFlight with stable clientMessageId so close during claimed save recovers without silent loss or replay conflict", async () => {
    // Sub-case A (exact GPT #2): idle queue direct send closed during claimed save -> never calls send before close -> restart recovers & delivers once, redelivery still deduped
    const s1 = await createBoundStack();
    await s1.session.idle();

    const saveEntered1 = deferred<void>();
    const saveGate1 = deferred<boolean>();
    s1.store.saveBehavior = (next) => {
      if (next.deliveries["m-r6-2a"]?.state === "claimed") {
        saveEntered1.resolve();
        return saveGate1.promise;
      }
      return true;
    };
    const pMsg1 = s1.session.handleText(incoming("idle-during-close", "m-r6-2a"));
    await saveEntered1.promise;

    const closing1 = s1.session.close();
    saveGate1.resolve(true);
    await closing1;
    await pMsg1;

    expect(s1.sends).toHaveLength(0);
    expect(s1.store.state.inFlight["a1"]?.clientMessageId).toBe("m-r6-2a");

    const s1Restart = await createBoundStack({ persisted: s1.store.state });
    await vi.waitFor(() => expect(s1Restart.sends.some((x) => x.text === "idle-during-close")).toBe(true));
    await s1Restart.session.idle();
    expect(s1Restart.sends).toHaveLength(1);
    expect(s1Restart.sends[0]!.messageId).toBe("m-r6-2a");
    expect(s1Restart.store.state.inFlight["a1"]).toBeUndefined();
    expect(s1Restart.store.state.deliveries["m-r6-2a"]?.state).toBe("accepted");

    // Feishu redelivery of same messageId remains deduplicated
    await s1Restart.session.handleText(incoming("idle-during-close", "m-r6-2a"));
    await s1Restart.session.idle();
    expect(s1Restart.sends).toHaveLength(1);
    await s1Restart.session.close();

    // Sub-case B: idle direct send accepted by Paseo before close -> restart replays with identical messageId & activeTurnBehavior -> idempotent ok without conflict
    const sharedReceipts = new Map<string, ReceiptEntry>();
    const s2 = await createBoundStack();
    s2.paseo.receipts = sharedReceipts;
    await s2.session.idle();

    const gate2 = deferred<SendResult>();
    s2.paseo.sendBehavior = async (_k, aid, text, behavior) => {
      if (text === "idle-accepted-crash") {
        sharedReceipts.set(`${aid}:m-r6-2b`, {
          state: "completed",
          activeTurnBehavior: behavior ?? "interrupt",
        });
        return gate2.promise;
      }
      return { ok: true };
    };
    const pMsg2 = s2.session.handleText(incoming("idle-accepted-crash", "m-r6-2b"));
    await vi.waitFor(() => expect(s2.sends.some((x) => x.text === "idle-accepted-crash")).toBe(true));

    await s2.session.close();
    gate2.resolve({ ok: true });
    await pMsg2;

    const s2Restart = await createBoundStack({ persisted: s2.store.state });
    s2Restart.paseo.receipts = sharedReceipts;
    await vi.waitFor(() => expect(s2Restart.sends.some((x) => x.text === "idle-accepted-crash")).toBe(true));
    await s2Restart.session.idle();
    const totalExecs2 =
      s2.paseo.providerExecutions.filter((x) => x.text === "idle-accepted-crash").length +
      s2Restart.paseo.providerExecutions.filter((x) => x.text === "idle-accepted-crash").length;
    expect(totalExecs2).toBe(1);
    expect(s2Restart.feishu.texts.some((t) => t.text.includes("不确定"))).toBe(false);
    expect(s2Restart.store.state.inFlight["a1"]).toBeUndefined();
    await s2Restart.session.close();

    // Sub-case C: pre-send ctx.save() failure on idle direct send -> rolls back inFlight & deliveries, never calls send, allows retry
    const s4 = await createBoundStack();
    await s4.session.idle();
    s4.store.saveBehavior = (next) => next.deliveries["m-r6-2d"]?.state !== "claimed";
    await s4.session.handleText(incoming("fail-claimed-save", "m-r6-2d"));

    expect(s4.sends).toHaveLength(0);
    expect(s4.store.state.inFlight["a1"]).toBeUndefined();
    expect(s4.store.state.deliveries["m-r6-2d"]).toBeUndefined();
    expect(s4.feishu.texts.at(-1)?.text).toContain("状态写盘失败");

    s4.store.saveBehavior = null;
    await s4.session.handleText(incoming("fail-claimed-save", "m-r6-2d"));
    expect(s4.sends.map((x) => x.text)).toEqual(["fail-claimed-save"]);
    await s4.session.close();
  });

  it("R7-1: /shell kill refuses mismatch or unverified PID identity and instructs user to verify on host", async () => {
    for (const reason of ["mismatch", "unverified"] as const) {
      const init = emptyState();
      init.binding = {
        chatId: CHAT,
        openId: OWNER,
        agentId: "a1",
        bindingRevision: 1,
        pickerMessageId: null,
        pickerRevision: 0,
        pickerWorkspaceId: null,
      };
      init.shellJobs = [
        {
          id: `job-r7-1-${reason}`,
          command: "sleep 60",
          cwd: "/tmp/ws-a1",
          chatId: CHAT,
          startedAt: 100,
          endedAt: null,
          exitCode: null,
          pid: 54321,
          logPath: `/tmp/job-r7-1-${reason}.log`,
          notified: false,
          status: "running",
        },
      ];
      const sh = fakeShell();
      sh.killBehavior = async () => ({ ok: false, reason });
      const s = await createBoundStack({ persisted: init, shell: sh });
      await s.session.idle();

      await s.session.handleText(incoming(`/shell kill job-r7-1-${reason}`, `k-${reason}`));
      await s.session.idle();
      expect(s.feishu.texts.at(-1)?.text).toContain("无法核实目标进程身份");
      expect(s.feishu.texts.at(-1)?.text).toContain("已拒绝发送终止信号");
      expect(s.feishu.texts.at(-1)?.text).toContain("宿主机核对");
      expect(s.feishu.texts.some((t) => t.text.includes("已向 #"))).toBe(false);
      await s.session.close();
    }
  });

  it("R7-2: interrupt and steer inFlight records warn without asserting unsent and delete only after notice delivery", async () => {
    const promptPrefix = "重启前的打断/插话消息可能已发出，也可能没有，请先在 Paseo 核对再决定是否重发：「";

    // Sub-case A: Paseo already received the in-flight interrupt/steer request before close() -> restart must not assert unsent
    for (const [mode, text, msgId] of [
      ["interrupt", "stop-now", "m-r7-2-int"],
      ["steer", "steer-hint", "m-r7-2-steer"],
    ] as const) {
      const sendEntered = deferred<void>();
      const sendGate = deferred<{ ok: true }>();
      const s = await createBoundStack({
        setupPaseo: (p) => {
          p.receipts = new Map();
          p.readBehavior = async () => page({}, "r", "t1", true);
          p.sendBehavior = async () => {
            sendEntered.resolve();
            return sendGate.promise;
          };
        },
      });
      await s.session.idle();
      await s.session.handleText(incoming(`/behavior ${mode}`, `b-${msgId}`));

      const pSend = s.session.handleText(incoming(text, msgId));
      await sendEntered.promise;
      expect(s.sends).toHaveLength(1);

      await s.session.close();
      sendGate.resolve({ ok: true });
      await pSend;
      expect(s.store.state.inFlight["a1"]?.id).toBe(msgId);

      // Restart with turn t1 STILL running: prompt must tell user to verify in Paseo (never "未发出，请重发") and must not enqueue
      const sRestart = await createBoundStack({
        persisted: s.store.state,
        setupPaseo: (p) => {
          p.readBehavior = async () => page({}, "r", "t1", true);
        },
      });
      await sRestart.session.idle();
      expect(sRestart.store.state.inFlight["a1"]).toBeUndefined();
      expect(sRestart.store.state.queue["a1"]).toBeUndefined();
      expect(sRestart.store.state.deliveries[msgId]?.state).toBe("unknown");
      expect(sRestart.sends).toHaveLength(0);
      expect(
        sRestart.feishu.texts.some((t) => t.text.includes(promptPrefix) && t.text.includes(text)),
      ).toBe(true);
      expect(sRestart.feishu.texts.some((t) => t.text.includes("未发出，请重发"))).toBe(false);

      // Even after turn t1 completes, the discarded interrupt/steer must NEVER be sent onto a new turn
      sRestart.paseo.readBehavior = async () => page({});
      sRestart.session.onTurnEnded("a1", "A1", "t1", { kind: "completed" });
      await sRestart.session.idle();
      expect(sRestart.sends).toHaveLength(0);
      await sRestart.session.close();
    }

    // Sub-case B: close during first restart BEFORE notice finishes delivering -> inFlight stays on disk -> next restart prompts again -> third restart does not
    {
      const s = await createBoundStack({
        setupPaseo: (p) => {
          p.readBehavior = async () => page({}, "r", "t1", true);
        },
      });
      await s.session.idle();
      await s.session.handleText(incoming("/behavior steer", "b-r7-2-close"));

      const saveEntered = deferred<void>();
      const saveGate = deferred<boolean>();
      s.store.saveBehavior = (next) => {
        if (next.deliveries["m-r7-2-close"]?.state === "claimed") {
          saveEntered.resolve();
          return saveGate.promise;
        }
        return true;
      };
      const pSend = s.session.handleText(incoming("steer-before-close", "m-r7-2-close"));
      await saveEntered.promise;
      const closing = s.session.close();
      saveGate.resolve(true);
      await closing;
      await pSend;
      expect(s.store.state.inFlight["a1"]?.id).toBe("m-r7-2-close");

      const noticeEntered = deferred<void>();
      const noticeGate = deferred<void>();
      const sRestart1 = await createBoundStack({
        persisted: s.store.state,
        setupPaseo: (p) => {
          p.readBehavior = async () => page({}, "r", "t1", true);
        },
        setupFeishu: (feishu) => {
          feishu.sendText = async () => {
            noticeEntered.resolve();
            return noticeGate.promise;
          };
        },
      });
      await noticeEntered.promise;
      await sRestart1.session.close();
      noticeGate.resolve();

      expect(sRestart1.store.state.inFlight["a1"]?.id).toBe("m-r7-2-close");

      const sRestart2 = await createBoundStack({
        persisted: sRestart1.store.state,
        setupPaseo: (p) => {
          p.readBehavior = async () => page({}, "r", "t1", true);
        },
      });
      await sRestart2.session.idle();
      expect(
        sRestart2.feishu.texts.filter(
          (t) => t.text.includes(promptPrefix) && t.text.includes("steer-before-close"),
        ),
      ).toHaveLength(1);
      expect(sRestart2.store.state.inFlight["a1"]).toBeUndefined();
      expect(sRestart2.store.state.queue["a1"]).toBeUndefined();
      expect(sRestart2.store.state.deliveries["m-r7-2-close"]?.state).toBe("unknown");
      await sRestart2.session.close();

      const sRestart3 = await createBoundStack({
        persisted: sRestart2.store.state,
        setupPaseo: (p) => {
          p.readBehavior = async () => page({}, "r", "t1", true);
        },
      });
      await sRestart3.session.idle();
      expect(sRestart3.feishu.texts.filter((t) => t.text.includes(promptPrefix))).toHaveLength(0);
      await sRestart3.session.close();
    }

    // Sub-case C: startupDirectNotice and sendText HTTP 400 echoing folded text never leak tokens; queue/steer/interrupt are NOT blocked
    {
      const secretText = "urgent-stop\nghp_1234567890secretPAT";
      const queuedSecret = "queued-line1\nghp_queueSecretToken999";
      const initFail = emptyState();
      initFail.binding = {
        chatId: CHAT,
        openId: OWNER,
        agentId: "a1",
        bindingRevision: 1,
        pickerMessageId: null,
        pickerRevision: 0,
        pickerWorkspaceId: null,
      };
      initFail.inFlight["a1"] = {
        id: "m-r7-2-fail",
        text: secretText,
        behavior: "interrupt",
        at: 100,
        clientMessageId: "m-r7-2-fail",
        origin: "direct_immediate",
      };
      initFail.deliveries["m-r7-2-fail"] = { state: "claimed", at: 100 };
      initFail.queue["a1"] = [
        { id: "q-after-fail", text: "queued-after-fail", behavior: "steer", at: 101 },
      ];

      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const sFail = await createBoundStack({
          persisted: initFail,
          setupPaseo: (p) => {
            p.readBehavior = async () => page({});
          },
          setupFeishu: (feishu) => {
            const orig = feishu.sendText.bind(feishu);
            feishu.sendText = async (chatId, text) => {
              if (text.includes("重启前的打断/插话消息")) {
                throw Object.assign(new Error(`HTTP 400 echo: ${text}`), {
                  response: {
                    status: 400,
                    data: { code: 230001, msg: `invalid text: ${text}` },
                    headers: { "x-tt-logid": "logid-400" },
                  },
                });
              }
              if (text.includes("排队中")) {
                throw Object.assign(new Error(`HTTP 400 queue echo: ${text}`), {
                  response: {
                    status: 400,
                    data: { code: 230002, msg: `bad queue text: ${text}` },
                    headers: { "x-tt-logid": "logid-401" },
                  },
                });
              }
              return orig(chatId, text);
            };
          },
        });
        await sFail.session.idle();

        expect(sFail.store.state.inFlight["a1"]).toBeUndefined();
        expect(sFail.store.state.deliveries["m-r7-2-fail"]?.state).toBe("unknown");
        const errLines = errSpy.mock.calls.map((args) => args.map(String).join(" "));
        expect(
          errLines.some(
            (line) =>
              line.includes("startupDirectNotice") &&
              line.includes("m-r7-2-fail") &&
              line.includes("a1") &&
              line.includes(`"textLength":${secretText.length}`) &&
              line.includes('"errorType":"Error"') &&
              line.includes('"httpStatus":400') &&
              line.includes('"apiCode":230001'),
          ),
        ).toBe(true);
        expect(
          errLines.some(
            (line) =>
              line.includes("urgent-stop") ||
              line.includes("ghp_1234567890secretPAT") ||
              line.includes("HTTP 400 echo") ||
              line.includes("invalid text"),
          ),
        ).toBe(false);
        await vi.waitFor(() =>
          expect(sFail.sends.some((x) => x.text === "queued-after-fail")).toBe(true),
        );

        sFail.paseo.readBehavior = async () => page({}, "r", "t2", true);
        sFail.session.onTurnStarted("a1", "A1", "t2");
        await sFail.session.idle();

        await sFail.session.handleText(incoming("/behavior steer", "b-fail-steer"));
        await sFail.session.handleText(incoming("new-steer", "m-steer-ok"));
        await sFail.session.idle();
        expect(sFail.sends.some((x) => x.text === "new-steer" && x.behavior === "steer")).toBe(true);

        await sFail.session.handleText(incoming("/behavior interrupt", "b-fail-int"));
        await sFail.session.handleText(incoming("new-interrupt", "m-int-ok"));
        await sFail.session.idle();
        expect(sFail.sends.some((x) => x.text === "new-interrupt" && x.behavior === "interrupt")).toBe(true);

        await sFail.session.handleText(incoming("/behavior queue", "b-fail-q"));
        await sFail.session.handleText(incoming(queuedSecret, "q-leak"));
        await sFail.session.handleText(incoming("/queue", "cmd-q-leak"));
        await sFail.session.idle();
        const allErrLines = errSpy.mock.calls.map((args) => args.map(String).join(" "));
        expect(
          allErrLines.some(
            (line) =>
              line.includes("sendText") &&
              line.includes('"httpStatus":400') &&
              line.includes('"apiCode":230002'),
          ),
        ).toBe(true);
        expect(
          allErrLines.some(
            (line) =>
              line.includes("queued-line1") ||
              line.includes("ghp_queueSecretToken999") ||
              line.includes("bad queue text"),
          ),
        ).toBe(false);

        await sFail.session.close();
      } finally {
        errSpy.mockRestore();
      }
    }
  });

  it("R7-3: recovered finished shell jobs persist notified only after result delivery succeeds", async () => {
    // Sub-case A: close() interrupts shellRecoverStarting before card dispatch -> notified stays false on disk -> restart delivers card once
    {
      const init = emptyState();
      init.binding = {
        chatId: CHAT,
        openId: OWNER,
        agentId: "a1",
        bindingRevision: 1,
        pickerMessageId: null,
        pickerRevision: 0,
        pickerWorkspaceId: null,
      };
      init.shellJobs = [
        {
          id: "job-r7-3-close",
          command: "echo done",
          cwd: "/tmp/ws-a1",
          chatId: CHAT,
          startedAt: 100,
          endedAt: null,
          exitCode: null,
          pid: null,
          logPath: "/tmp/job-r7-3-close.log",
          notified: false,
          status: "starting",
        },
      ];
      const probeEntered = deferred<void>();
      const probeGate = deferred<Awaited<ReturnType<FakeShell["probeStarting"]>>>();
      const saveEntered = deferred<void>();
      const saveGate = deferred<boolean>();
      const sh = fakeShell();
      sh.probeBehavior = async () => {
        probeEntered.resolve();
        return probeGate.promise;
      };
      const s = await createBoundStack({
        persisted: init,
        shell: sh,
        setupStore: (store) => {
          store.saveBehavior = (next) => {
            if (next.shellJobs[0]?.endedAt === 500) {
              saveEntered.resolve();
              return saveGate.promise;
            }
            return true;
          };
        },
      });
      await probeEntered.promise;
      probeGate.resolve({
        kind: "recovered",
        job: {
          ...init.shellJobs[0]!,
          status: "running",
          pid: 7777,
          endedAt: 500,
          exitCode: 0,
          notified: false,
        },
      });
      await saveEntered.promise;
      const closing = s.session.close();
      saveGate.resolve(true);
      await closing;

      expect(s.feishu.cards.filter((c) => JSON.stringify(c.card).includes("job-r7-3-close"))).toHaveLength(0);
      expect(s.store.state.shellJobs[0]?.endedAt).toBe(500);
      expect(s.store.state.shellJobs[0]?.notified).toBe(false);

      const sRestart = await createBoundStack({ persisted: s.store.state, shell: fakeShell() });
      await vi.waitFor(() =>
        expect(sRestart.feishu.cards.some((c) => JSON.stringify(c.card).includes("job-r7-3-close"))).toBe(true),
      );
      await sRestart.session.idle();
      expect(sRestart.store.state.shellJobs[0]?.notified).toBe(true);
      await sRestart.session.close();

      const sRestart2 = await createBoundStack({ persisted: sRestart.store.state, shell: fakeShell() });
      await sRestart2.session.idle();
      expect(
        sRestart2.feishu.cards.filter((c) => JSON.stringify(c.card).includes("job-r7-3-close")),
      ).toHaveLength(0);
      await sRestart2.session.close();
    }

    // Sub-case B: result delivery (both card and fallback text) fails -> notified remains false -> subsequent restart retries
    {
      const init = emptyState();
      init.binding = {
        chatId: CHAT,
        openId: OWNER,
        agentId: "a1",
        bindingRevision: 1,
        pickerMessageId: null,
        pickerRevision: 0,
        pickerWorkspaceId: null,
      };
      init.shellJobs = [
        {
          id: "job-r7-3-fail",
          command: "echo fail",
          cwd: "/tmp/ws-a1",
          chatId: CHAT,
          startedAt: 100,
          endedAt: null,
          exitCode: null,
          pid: null,
          logPath: "/tmp/job-r7-3-fail.log",
          notified: false,
          status: "starting",
        },
      ];
      const sh = fakeShell();
      sh.probeBehavior = async (job) => ({
        kind: "recovered",
        job: { ...job, status: "running", pid: 8888, endedAt: 600, exitCode: 1, notified: false },
      });
      const sFail = await createBoundStack({
        persisted: init,
        shell: sh,
        setupFeishu: (feishu) => {
          feishu.sendCardBehavior = async () => {
            throw new Error("card API down");
          };
          feishu.sendText = async () => {
            throw new Error("text API down");
          };
        },
      });
      await sFail.session.idle();
      expect(sFail.store.state.shellJobs[0]?.endedAt).toBe(600);
      expect(sFail.store.state.shellJobs[0]?.notified).toBe(false);
      await sFail.session.close();

      const sRetry = await createBoundStack({ persisted: sFail.store.state, shell: fakeShell() });
      await vi.waitFor(() =>
        expect(sRetry.feishu.cards.some((c) => JSON.stringify(c.card).includes("job-r7-3-fail"))).toBe(true),
      );
      await sRetry.session.idle();
      expect(sRetry.store.state.shellJobs[0]?.notified).toBe(true);
      await sRetry.session.close();
    }
  });
});
