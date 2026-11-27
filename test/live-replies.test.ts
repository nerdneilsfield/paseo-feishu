import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCardBuilders } from "../server/cards.js";
import { emptyState } from "../server/contracts.js";
import type {
  AgentSummary,
  FeishuCard,
  PaseoPort,
  PersistedState,
  SessionDeps,
  TimelineEvent,
  TimelinePage,
  TimelineReadOptions,
} from "../server/contracts.js";
import {
  buildFinalTurnView,
  formatTurnOutcome,
  projectTurnView,
  readIntervalElapsed,
  writeIntervalElapsed,
} from "../server/live-replies.js";
import { createSession } from "../server/session.js";
import { fakeShell } from "./fake-shell.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((r, j) => {
    resolve = r;
    reject = j;
  });
  return { promise, resolve, reject };
}

function page(text = "公开进展", over: Partial<TimelinePage> = {}): TimelinePage {
  return {
    requestId: "read",
    agentId: "a",
    agent: { title: "会话", status: "running", activeTurn: { turnId: "t" } } as TimelinePage["agent"],
    direction: "tail",
    projection: "projected",
    epoch: "e",
    reset: false,
    staleCursor: false,
    gap: false,
    window: { minSeq: 1, maxSeq: 1, nextSeq: 2 },
    startCursor: { epoch: "e", seq: 1 },
    endCursor: { epoch: "e", seq: 1 },
    hasOlder: false,
    hasNewer: false,
    error: null,
    entries: text
      ? [
          {
            provider: "codex",
            turnId: "t",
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

async function setupSession(opts: {
  initialPage?: TimelinePage;
  connected?: boolean;
  readyPromise?: Promise<void>;
  observationReadyTimeoutMs?: number;
} = {}) {
  const st = emptyState();
  st.binding = {
    agentId: "a",
    chatId: "c",
    openId: "owner",
    bindingRevision: 1,
    pickerMessageId: "pick-1",
    pickerRevision: 1,
    pickerWorkspaceId: null,
  };
  let saved: PersistedState = structuredClone(st);
  const store: SessionDeps["store"] = {
    load: async () => structuredClone(saved),
    save: async (next) => {
      saved = structuredClone(next);
    },
  };

  let connected = opts.connected ?? true;
  let timelineListener!: (e: TimelineEvent) => void;
  const connListeners = new Set<(c: boolean) => void>();
  const ready = opts.readyPromise ?? Promise.resolve();
  const unsubscribe = Object.assign(vi.fn(), {
    ready,
    subscriptionId: "sub",
    release: async () => {},
  });

  const read = vi.fn(async (_agentId: string, _opts: TimelineReadOptions): Promise<TimelinePage> => {
    return opts.initialPage ?? page();
  });
  const sends: Array<{ agentId: string; text: string; behavior?: string }> = [];
  const agents = new Map<string, AgentSummary>([
    ["a", { id: "a", title: "会话", provider: "codex", cwdLabel: "c", status: "idle", archived: false, lastActivityAt: 100, pendingCount: 0, workspaceId: "w1" }],
    ["b", { id: "b", title: "会话B", provider: "codex", cwdLabel: "c", status: "idle", archived: false, lastActivityAt: 90, pendingCount: 0, workspaceId: "w1" }],
  ]);

  const paseo: PaseoPort = {
    isReady: () => connected,
    onConnectionState: (cb) => {
      connListeners.add(cb);
      cb(connected);
      return () => connListeners.delete(cb);
    },
    readStatus: vi.fn(),
    listAgents: async () => [...agents.values()],
    listWorkspaces: async () => [{ id: "w1", name: "w1", projectName: "", agents: [...agents.values()], directory: "/tmp" }],
    subscribeTimeline: vi.fn((_id, cb) => {
      timelineListener = cb;
      return unsubscribe;
    }),
    readTimeline: read,
    refreshAgent: async (id) => agents.get(id) ?? null,
    precheckAgent: vi.fn(async () => ({ ok: true as const })),
    dispatchSend: vi.fn(async (agentId, text, behavior) => {
      sends.push({ agentId, text, behavior });
      return { ok: true as const };
    }),
    send: vi.fn(async (agentId, text, behavior) => {
      sends.push({ agentId, text, behavior });
      return { ok: true as const };
    }),
    respondToPermission: vi.fn(async () => ({ ok: true as const })),
    close: vi.fn(async () => {}),
  };

  const feishu = {
    sendCard: vi.fn(async (_chatId: string, _card: FeishuCard) => "card-1"),
    updateCard: vi.fn(async (_messageId: string, _card: FeishuCard) => {}),
    sendText: vi.fn(async (_chatId: string, _text: string) => {}),
  };

  const session = await createSession({
    ownerOpenId: "owner",
    store,
    paseo,
    feishu,
    cards: createCardBuilders(),
    shell: fakeShell(),
    defaultCwd: "/tmp",
    cardWriteIntervalMs: 1_000,
    timelineReadIntervalMs: 1_000,
    ...(opts.observationReadyTimeoutMs !== undefined
      ? { observationReadyTimeoutMs: opts.observationReadyTimeoutMs }
      : {}),
  });

  return {
    session,
    paseo,
    feishu,
    read,
    sends,
    unsubscribe,
    event(e: TimelineEvent["event"]) {
      timelineListener?.({ agentId: session.currentScope()!.agentId, event: e } as TimelineEvent);
    },
    setConnected(next: boolean) {
      connected = next;
      for (const cb of connListeners) cb(next);
    },
  };
}

describe("live-replies pure helpers", () => {
  it("projects assistant text for active turnId and detects incomplete gaps/missing turnId", () => {
    const p = page("公开进展", {
      gap: true,
      entries: [
        {
          provider: "codex",
          turnId: undefined,
          timestamp: "now",
          seqStart: 1,
          seqEnd: 1,
          sourceSeqRanges: [],
          collapsed: [],
          item: { type: "assistant_message", text: "旧答案" },
        },
        {
          provider: "codex",
          turnId: "t",
          timestamp: "now",
          seqStart: 2,
          seqEnd: 2,
          sourceSeqRanges: [],
          collapsed: [],
          item: { type: "reasoning", text: "secret reasoning" },
        },
      ],
    });
    const view = projectTurnView({ page: p, turnId: "t", fallbackTitle: "会话", now: 100 });
    expect(view.incomplete).toBe(true);
    expect(view.text).toBe("");

    const toolView = projectTurnView({
      page: page("", {
        entries: [
          {
            provider: "codex",
            turnId: "t",
            timestamp: "n",
            seqStart: 1,
            seqEnd: 1,
            sourceSeqRanges: [],
            collapsed: [],
            item: { type: "tool_call", status: "running" } as never,
          },
        ],
      }),
      turnId: "t",
      fallbackTitle: "会话",
      now: 100,
    });
    expect(toolView.phase).toBe("正在使用工具");

    const final = buildFinalTurnView({
      agentTitle: "会话",
      outcome: { kind: "completed" },
      text: "最终答案",
      incomplete: false,
      now: 200,
    });
    expect(final.reminder).toBe("会话 · 已完成");
    expect(final.view.phase).toBe("已完成");
    expect(formatTurnOutcome("会话", { kind: "canceled", reason: "user" }).phase).toBe("已取消");
    expect(writeIntervalElapsed(0, 999)).toBe(false);
    expect(writeIntervalElapsed(0, 1000)).toBe(true);
    expect(readIntervalElapsed(0, 1000)).toBe(true);
  });
});

describe("live replies lifecycle through serial executor", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders public text before turn end and coalesces restored snapshots without polling", async () => {
    const established = deferred<void>();
    const gate = deferred<TimelinePage>();
    const t = await setupSession({ readyPromise: established.promise });
    t.read.mockReturnValueOnce(gate.promise);

    await vi.advanceTimersByTimeAsync(10);
    expect(t.read).not.toHaveBeenCalled();

    established.resolve();
    await vi.advanceTimersByTimeAsync(10);
    expect(t.read).toHaveBeenCalledTimes(1);

    gate.resolve(page("公开进展"));
    await vi.advanceTimersByTimeAsync(10);
    expect(JSON.stringify(t.feishu.sendCard.mock.calls)).toContain("公开进展");

    const restoredGate = deferred<TimelinePage>();
    t.read.mockReturnValueOnce(restoredGate.promise);
    t.event({ type: "subscription_restored" });
    for (let i = 0; i < 10; i++) {
      t.event({
        type: "timeline",
        provider: "codex",
        item: { type: "assistant_message", text: "delta" },
      });
    }
    await vi.advanceTimersByTimeAsync(1_000);
    restoredGate.resolve(page("新快照"));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(t.read).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(t.feishu.updateCard.mock.calls)).toContain("新快照");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.read).toHaveBeenCalledTimes(2);
    await t.session.close();
  });

  it("seals during slow card creation, finalizes the same card, and falls back to text if card fails", async () => {
    const gate = deferred<string>();
    const t = await setupSession();
    t.feishu.sendCard.mockReturnValueOnce(gate.promise);
    await vi.advanceTimersByTimeAsync(10);
    expect(t.feishu.sendCard).toHaveBeenCalledTimes(1);

    t.read.mockResolvedValue(
      page("最终答案", { agent: { title: "会话", status: "idle" } as TimelinePage["agent"] }),
    );
    t.session.onTurnEnded("a", "会话", "t", { kind: "completed" });
    await vi.advanceTimersByTimeAsync(10);
    expect(t.feishu.sendText).not.toHaveBeenCalled();

    gate.resolve("card-slow");
    await vi.advanceTimersByTimeAsync(20);
    expect(t.feishu.updateCard).toHaveBeenCalledWith("card-slow", expect.anything());
    expect(JSON.stringify(t.feishu.updateCard.mock.calls)).toContain("最终答案");
    expect(t.feishu.sendText).toHaveBeenCalledExactlyOnceWith("c", "会话 · 已完成");

    // 建卡直接拒绝 -> 回退纯文本带正文
    const t2 = await setupSession();
    t2.feishu.sendCard.mockRejectedValue(new Error("API"));
    t2.read.mockResolvedValue(page("最终答案2"));
    await vi.advanceTimersByTimeAsync(20);
    t2.session.onTurnEnded("a", "会话", "t", { kind: "completed" });
    await vi.advanceTimersByTimeAsync(20);
    expect(t2.feishu.sendText).toHaveBeenCalledWith("c", expect.stringContaining("最终答案2"));

    await t.session.close();
    await t2.session.close();
  });

  it("slow updateCard keeps latest replaceable frame and finalize wins without overwriting with stale progress", async () => {
    const t = await setupSession();
    await vi.advanceTimersByTimeAsync(20);
    const slowUpdate = deferred<void>();
    t.feishu.updateCard.mockReturnValueOnce(slowUpdate.promise);

    t.read.mockResolvedValue(page("mid1"));
    t.event({ type: "timeline", provider: "codex", item: { type: "assistant_message", text: "mid1" } });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(t.feishu.updateCard).toHaveBeenCalledTimes(1);

    t.read.mockResolvedValue(page("stale-after-seal"));
    t.event({ type: "timeline", provider: "codex", item: { type: "assistant_message", text: "stale" } });
    await vi.advanceTimersByTimeAsync(1_000);

    t.read.mockResolvedValue(page("最终结语"));
    t.session.onTurnEnded("a", "会话", "t", { kind: "completed" });
    await vi.advanceTimersByTimeAsync(10);
    slowUpdate.resolve();
    await vi.advanceTimersByTimeAsync(20);
    expect(JSON.stringify(t.feishu.updateCard.mock.calls.at(-1))).toContain("最终结语");
    expect(JSON.stringify(t.feishu.updateCard.mock.calls)).not.toContain("stale-after-seal");
    await t.session.close();
  });

  it("replacement drops pending old text; switch and close clear timers", async () => {
    const t = await setupSession();
    const gate = deferred<TimelinePage>();
    t.read.mockReturnValueOnce(gate.promise);
    await vi.advanceTimersByTimeAsync(10);

    t.event({ type: "replacement", epoch: "new" });
    t.read.mockResolvedValue(page("新 epoch", { epoch: "new" }));
    gate.resolve(page("旧 epoch"));
    await vi.advanceTimersByTimeAsync(1_100);
    expect(JSON.stringify(t.feishu.sendCard.mock.calls)).toContain("新 epoch");
    expect(JSON.stringify(t.feishu.sendCard.mock.calls)).not.toContain("旧 epoch");

    await t.session.close();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("queue mode enqueues while observation is unknown/offline and sends once ready after reconnect", async () => {
    const established = deferred<void>();
    const t = await setupSession({
      connected: false,
      initialPage: page("", { agent: null }),
      readyPromise: established.promise,
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(t.paseo.subscribeTimeline).not.toHaveBeenCalled();

    // 断线直接拒发不排队
    await t.session.handleText({ messageId: "m-off", chatId: "c", text: "offline" });
    expect(t.sends).toHaveLength(0);
    expect(t.feishu.sendText).toHaveBeenLastCalledWith("c", expect.stringContaining("未连接"));

    // 连上但在建立首个 ready 快照前（view=unknown）-> queue 模式安全入队，就绪后自动出队
    t.setConnected(true);
    await vi.advanceTimersByTimeAsync(10);
    expect(t.paseo.subscribeTimeline).toHaveBeenCalledOnce();
    await t.session.handleText({ messageId: "m1", chatId: "c", text: "hello" });
    expect(t.sends).toHaveLength(0);

    established.resolve();
    await vi.advanceTimersByTimeAsync(20);
    expect(t.sends.map((s) => s.text)).toEqual(["hello"]);
    await t.session.close();
  });

  it("tool phase returns to 处理中 once assistant message follows", async () => {
    const t = await setupSession({
      initialPage: page("", {
        entries: [
          {
            provider: "codex",
            turnId: "t",
            timestamp: "n",
            seqStart: 1,
            seqEnd: 1,
            sourceSeqRanges: [],
            collapsed: [],
            item: { type: "tool_call", status: "running" } as never,
          },
        ],
      }),
    });
    await vi.advanceTimersByTimeAsync(20);
    expect(JSON.stringify(t.feishu.sendCard.mock.calls.at(-1))).toContain("正在使用工具");

    t.read.mockResolvedValue(page("工具结果已拿到"));
    t.event({ type: "timeline", provider: "codex", item: { type: "assistant_message", text: "工具结果已拿到" } });
    await vi.advanceTimersByTimeAsync(1_200);
    const latest = JSON.stringify(t.feishu.updateCard.mock.calls.at(-1));
    expect(latest).toContain("处理中");
    expect(latest).not.toContain("正在使用工具");
    await t.session.close();
  });

  it("a new turn invalidates an old snapshot; an unidentified start cannot reopen the sealed turn", async () => {
    const established = deferred<void>();
    const gate = deferred<TimelinePage>();
    const t = await setupSession({ readyPromise: established.promise });
    t.read.mockReturnValueOnce(gate.promise);

    established.resolve();
    await vi.advanceTimersByTimeAsync(10);
    expect(t.read).toHaveBeenCalledTimes(1);

    // 紧接着新回合启动（旧快照在途期间，旧回合 t 未记为结束）
    t.session.onTurnStarted("a", "会话", "new");
    await vi.advanceTimersByTimeAsync(0);

    const nextSnap = page("新一轮", {
      agent: { title: "会话", status: "running", activeTurn: { turnId: "new" } } as TimelinePage["agent"],
      entries: [
        {
          provider: "codex",
          turnId: "new",
          timestamp: "now",
          seqStart: 2,
          seqEnd: 2,
          sourceSeqRanges: [],
          collapsed: [],
          item: { type: "assistant_message", text: "新一轮" },
        },
      ],
    });
    t.read.mockResolvedValue(nextSnap);

    // 迟到的旧快照返回旧回合 t（内容“旧一轮”）：不得替换当前活跃回合卡片
    gate.resolve(page("旧一轮"));
    await vi.advanceTimersByTimeAsync(0);
    expect(JSON.stringify(t.feishu.sendCard.mock.calls)).not.toContain("旧一轮");

    await vi.advanceTimersByTimeAsync(1_100);
    expect(JSON.stringify(t.feishu.sendCard.mock.calls)).toContain("新一轮");
    expect(JSON.stringify(t.feishu.sendCard.mock.calls)).not.toContain("旧一轮");

    // 正常封口后再来匿名 turn_started(null)：不得重开已封口回合
    t.read.mockResolvedValue(
      page("最终答案", {
        agent: { title: "会话", status: "idle" } as TimelinePage["agent"],
        entries: [
          {
            provider: "codex",
            turnId: "new",
            timestamp: "now",
            seqStart: 3,
            seqEnd: 3,
            sourceSeqRanges: [],
            collapsed: [],
            item: { type: "assistant_message", text: "最终答案" },
          },
        ],
      }),
    );
    t.session.onTurnEnded("a", "会话", "new", { kind: "completed" });
    await vi.advanceTimersByTimeAsync(20);
    expect(t.feishu.sendCard).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(t.feishu.updateCard.mock.calls.at(-1))).toContain("最终答案");

    t.session.onTurnStarted("a", "会话", null);
    t.event({ type: "turn_started", provider: "codex" });
    await vi.advanceTimersByTimeAsync(1_100);
    expect(t.feishu.sendCard).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(t.feishu.updateCard.mock.calls.at(-1))).toContain("最终答案");
    await t.session.close();
  });

  it("abandoned turn pendingView is dropped across replacement and new turn", async () => {
    // Sub-case 1: replacement abandons t1 while initial sendCard is in flight and pendingView queued
    const idlePage = page("", { agent: { title: "会话", status: "idle", activeTurn: null } as TimelinePage["agent"] });
    const t = await setupSession({ initialPage: idlePage });
    await vi.advanceTimersByTimeAsync(20);

    const card1Gate = deferred<string>();
    t.feishu.sendCard.mockReturnValueOnce(card1Gate.promise);
    t.read.mockResolvedValue(
      page("t1进度1", {
        agent: { title: "会话", status: "running", activeTurn: { turnId: "t1" } } as TimelinePage["agent"],
        entries: [
          {
            provider: "codex",
            turnId: "t1",
            timestamp: "now",
            seqStart: 1,
            seqEnd: 1,
            sourceSeqRanges: [],
            collapsed: [],
            item: { type: "assistant_message", text: "t1进度1" },
          },
        ],
      }),
    );
    t.session.onTurnStarted("a", "会话", "t1");
    await vi.advanceTimersByTimeAsync(1_100);
    expect(t.feishu.sendCard).toHaveBeenCalledTimes(1);

    // Queue a newer pendingView on t1 while card1Gate is still unresolved
    await vi.advanceTimersByTimeAsync(1_100);
    t.read.mockResolvedValue(
      page("t1进度2-应被丢弃", {
        agent: { title: "会话", status: "running", activeTurn: { turnId: "t1" } } as TimelinePage["agent"],
        entries: [
          {
            provider: "codex",
            turnId: "t1",
            timestamp: "now",
            seqStart: 2,
            seqEnd: 2,
            sourceSeqRanges: [],
            collapsed: [],
            item: { type: "assistant_message", text: "t1进度2-应被丢弃" },
          },
        ],
      }),
    );
    t.event({ type: "timeline", provider: "codex", item: { type: "assistant_message", text: "delta" } });
    await vi.advanceTimersByTimeAsync(20);

    // Emit replacement -> old turn t1 is abandoned before card1Gate resolves
    t.read.mockResolvedValue(
      page("", { epoch: "e2", agent: { title: "会话", status: "idle", activeTurn: null } as TimelinePage["agent"] }),
    );
    t.event({ type: "replacement", epoch: "e2" });
    await vi.advanceTimersByTimeAsync(20);

    card1Gate.resolve("card-t1");
    await vi.advanceTimersByTimeAsync(1_200);
    expect(JSON.stringify(t.feishu.updateCard.mock.calls)).not.toContain("t1进度2-应被丢弃");
    await t.session.close();

    // Sub-case 2: new turn t2 replaces active t1 while t1 card write is in flight with pendingView
    const t2 = await setupSession({ initialPage: idlePage });
    await vi.advanceTimersByTimeAsync(20);
    const card2Gate = deferred<string>();
    t2.feishu.sendCard.mockReturnValueOnce(card2Gate.promise);
    t2.read.mockResolvedValue(
      page("t1旧进度1", {
        agent: { title: "会话", status: "running", activeTurn: { turnId: "t1" } } as TimelinePage["agent"],
        entries: [
          {
            provider: "codex",
            turnId: "t1",
            timestamp: "now",
            seqStart: 1,
            seqEnd: 1,
            sourceSeqRanges: [],
            collapsed: [],
            item: { type: "assistant_message", text: "t1旧进度1" },
          },
        ],
      }),
    );
    t2.session.onTurnStarted("a", "会话", "t1");
    await vi.advanceTimersByTimeAsync(1_100);
    expect(t2.feishu.sendCard).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_100);
    t2.read.mockResolvedValue(
      page("t1旧进度2-切换t2应丢弃", {
        agent: { title: "会话", status: "running", activeTurn: { turnId: "t1" } } as TimelinePage["agent"],
        entries: [
          {
            provider: "codex",
            turnId: "t1",
            timestamp: "now",
            seqStart: 2,
            seqEnd: 2,
            sourceSeqRanges: [],
            collapsed: [],
            item: { type: "assistant_message", text: "t1旧进度2-切换t2应丢弃" },
          },
        ],
      }),
    );
    t2.event({ type: "timeline", provider: "codex", item: { type: "assistant_message", text: "delta" } });
    await vi.advanceTimersByTimeAsync(20);

    // Start new turn t2 before card2Gate resolves
    t2.read.mockResolvedValue(
      page("", { agent: { title: "会话", status: "running", activeTurn: { turnId: "t2" } } as TimelinePage["agent"] }),
    );
    t2.session.onTurnStarted("a", "会话", "t2");
    await vi.advanceTimersByTimeAsync(20);

    card2Gate.resolve("card-old-t1");
    await vi.advanceTimersByTimeAsync(1_200);
    expect(JSON.stringify(t2.feishu.updateCard.mock.calls)).not.toContain("t1旧进度2-切换t2应丢弃");
    await t2.session.close();
  });

  it("subscription_restored invalidates pre-restore readTimeline snapshots", async () => {
    const t = await setupSession();
    await vi.advanceTimersByTimeAsync(1_100);
    expect(t.feishu.sendCard).toHaveBeenCalledTimes(1);

    const staleReadGate = deferred<TimelinePage>();
    const postRestoreGate = deferred<TimelinePage>();
    t.read.mockImplementationOnce(() => staleReadGate.promise).mockImplementationOnce(() => postRestoreGate.promise);

    t.event({ type: "timeline", provider: "codex", item: { type: "assistant_message", text: "trigger-stale-read" } });
    await vi.advanceTimersByTimeAsync(20);

    // subscription_restored arrives while staleReadGate is in flight
    t.event({ type: "subscription_restored" });

    // Resolving the pre-restore snapshot as idle must be ignored (must neither seal turn nor mark bound ready)
    staleReadGate.resolve(
      page("stale-idle", {
        agent: { title: "会话", status: "idle", activeTurn: null } as TimelinePage["agent"],
      }),
    );
    await vi.advanceTimersByTimeAsync(20);
    expect(JSON.stringify(t.feishu.updateCard.mock.calls)).not.toContain("已结束（状态待核对）");

    // Because bound.view must still be unknown until post-restore snapshot lands, text queues instead of sending
    await t.session.handleText({ messageId: "m-before-restore", chatId: "c", text: "hold-until-restored" });
    expect(t.sends).toHaveLength(0);
    expect(t.feishu.sendText.mock.calls.at(-1)?.[1]).toContain("已排队");

    // Post-restore read completes with running progress -> paints card & becomes ready
    postRestoreGate.resolve(page("恢复后进展"));
    await vi.advanceTimersByTimeAsync(1_100);
    expect(JSON.stringify(t.feishu.updateCard.mock.calls)).toContain("恢复后进展");
    await t.session.close();
  });

  it("observationReadyTimeoutMs and subscription error enter faulted without reconnect loops, retrying once only on explicit user input", async () => {
    // 1. observationReadyTimeoutMs fires -> enters faulted, does NOT auto-reconnect, retries once on explicit steer input
    const never = new Promise<void>(() => {});
    const tTimeout = await setupSession({ readyPromise: never, observationReadyTimeoutMs: 500 });
    await vi.advanceTimersByTimeAsync(400);
    expect(tTimeout.paseo.subscribeTimeline).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(200);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(tTimeout.paseo.subscribeTimeline).toHaveBeenCalledTimes(1);

    await tTimeout.session.handleText({ messageId: "m-beh-to", chatId: "c", text: "/behavior steer" });
    await tTimeout.session.handleText({ messageId: "m-retry-to", chatId: "c", text: "retry-after-timeout" });
    expect(tTimeout.sends).toHaveLength(0);
    expect(tTimeout.feishu.sendText.mock.calls.at(-1)?.[1]).toContain("动态回复观察中断");
    expect(tTimeout.paseo.subscribeTimeline).toHaveBeenCalledTimes(2);
    await tTimeout.session.close();

    // 2. subscription error -> enters faulted without reconnect loops, retries once on explicit steer input
    const tErr = await setupSession();
    await vi.advanceTimersByTimeAsync(20);
    expect(tErr.paseo.subscribeTimeline).toHaveBeenCalledTimes(1);
    tErr.event({ type: "error", error: "subscription lost" });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(tErr.paseo.subscribeTimeline).toHaveBeenCalledTimes(1);

    await tErr.session.handleText({ messageId: "m-beh-err", chatId: "c", text: "/behavior steer" });
    await tErr.session.handleText({ messageId: "m-retry-err1", chatId: "c", text: "trigger-resync" });
    expect(tErr.sends).toHaveLength(0);
    expect(tErr.feishu.sendText.mock.calls.at(-1)?.[1]).toContain("动态回复观察中断");
    expect(tErr.paseo.subscribeTimeline).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(20);
    await tErr.session.handleText({ messageId: "m-retry-err2", chatId: "c", text: "sent-after-resync" });
    expect(tErr.sends.map((x) => x.text)).toEqual(["sent-after-resync"]);
    await tErr.session.close();
  });

  it("final update failure falls back, including a current binding with no active card; card creation failure falls back once; reminder failure never resends body", async () => {
    // 1. card creation failure falls back once to final body
    const tCreate = await setupSession();
    tCreate.feishu.sendCard.mockRejectedValueOnce(new Error("card create failed"));
    await vi.advanceTimersByTimeAsync(20);
    tCreate.read.mockResolvedValue(page("最终创建兜底"));
    tCreate.session.onTurnEnded("a", "会话", "t", { kind: "completed" });
    await vi.advanceTimersByTimeAsync(20);
    expect(tCreate.feishu.sendText).toHaveBeenCalledTimes(1);
    expect(tCreate.feishu.sendText.mock.calls[0]?.[1]).toBe("会话 · 已完成\n最终创建兜底");
    await tCreate.session.close();

    // 2. final update failure falls back once
    const tUpdate = await setupSession();
    await vi.advanceTimersByTimeAsync(20);
    tUpdate.feishu.updateCard.mockRejectedValueOnce(new Error("update failed"));
    tUpdate.read.mockResolvedValue(page("最终更新兜底"));
    tUpdate.session.onTurnEnded("a", "会话", "t", { kind: "completed" });
    await vi.advanceTimersByTimeAsync(20);
    expect(tUpdate.feishu.sendText).toHaveBeenCalledTimes(1);
    expect(tUpdate.feishu.sendText.mock.calls[0]?.[1]).toBe("会话 · 已完成\n最终更新兜底");
    await tUpdate.session.close();

    // 3. reminder sendText failure never resends body (attempted once cleanly)
    const tReminder = await setupSession();
    await vi.advanceTimersByTimeAsync(20);
    tReminder.feishu.sendText.mockRejectedValueOnce(new Error("reminder failed"));
    tReminder.read.mockResolvedValue(page("卡片成功"));
    tReminder.session.onTurnEnded("a", "会话", "t", { kind: "completed" });
    await vi.advanceTimersByTimeAsync(20);
    expect(tReminder.feishu.sendText).toHaveBeenCalledExactlyOnceWith("c", "会话 · 已完成");
    await tReminder.session.close();

    // 4. current binding with no active card: fast finish whose sendCard fails falls back without exposing old turn text
    const idleBind = await setupSession({ initialPage: page("旧答案", { agent: null }) });
    await vi.advanceTimersByTimeAsync(20);
    expect(idleBind.feishu.sendCard).not.toHaveBeenCalled();
    idleBind.feishu.sendCard.mockRejectedValueOnce(new Error("no-card send failed"));
    idleBind.read.mockResolvedValue(
      page("新轮最终", {
        agent: { title: "会话", status: "idle", activeTurn: null } as TimelinePage["agent"],
        entries: [
          {
            provider: "codex",
            turnId: "new-turn",
            timestamp: "now",
            seqStart: 2,
            seqEnd: 2,
            sourceSeqRanges: [],
            collapsed: [],
            item: { type: "assistant_message", text: "新轮最终" },
          },
        ],
      }),
    );
    idleBind.session.onTurnStarted("a", "会话", "new-turn");
    idleBind.session.onTurnEnded("a", "会话", "new-turn", { kind: "completed" });
    await vi.advanceTimersByTimeAsync(20);
    expect(idleBind.feishu.sendText).toHaveBeenCalledTimes(1);
    expect(idleBind.feishu.sendText.mock.calls[0]?.[1]).toBe("会话 · 已完成\n新轮最终");
    expect(idleBind.feishu.sendText.mock.calls[0]?.[1]).not.toContain("旧答案");
    await idleBind.session.close();
  });

  it("rejects a previous epoch turn", async () => {
    const t = await setupSession();
    await vi.advanceTimersByTimeAsync(20);
    expect(t.feishu.sendCard).toHaveBeenCalledTimes(1);

    const newEpochPage = page("new epoch progress", {
      epoch: "new",
      agent: { title: "会话", status: "running", activeTurn: { turnId: "t20" } } as TimelinePage["agent"],
      entries: [
        {
          provider: "codex",
          turnId: "t20",
          timestamp: "now",
          seqStart: 1,
          seqEnd: 1,
          sourceSeqRanges: [],
          collapsed: [],
          item: { type: "assistant_message", text: "new epoch progress" },
        },
      ],
    });
    t.read.mockResolvedValue(newEpochPage);
    t.event({ type: "replacement", epoch: "new" });
    await vi.advanceTimersByTimeAsync(1_100);
    expect(t.feishu.sendCard).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(t.feishu.sendCard.mock.calls[1])).toContain("new epoch progress");

    // Stale turn_ended for old-epoch "t" must NOT seal or overwrite active "t20" card
    const card2UpdatesBefore = t.feishu.updateCard.mock.calls.filter(([id]) => id === "card-1").length;
    t.read.mockResolvedValueOnce(
      page("old epoch stale body", {
        epoch: "e",
        entries: [
          {
            provider: "codex",
            turnId: "t",
            timestamp: "now",
            seqStart: 1,
            seqEnd: 1,
            sourceSeqRanges: [],
            collapsed: [],
            item: { type: "assistant_message", text: "old epoch stale body" },
          },
        ],
      }),
    );
    t.session.onTurnEnded("a", "会话", "t", { kind: "completed" });
    await vi.advanceTimersByTimeAsync(20);
    expect(t.feishu.updateCard.mock.calls.filter(([id]) => id === "card-1")).toHaveLength(card2UpdatesBefore);

    // Current epoch "t20" finishes cleanly onto its own card with completion reminder
    t.read.mockResolvedValueOnce(newEpochPage);
    t.session.onTurnEnded("a", "会话", "t20", { kind: "completed" });
    await vi.advanceTimersByTimeAsync(1_100);
    expect(JSON.stringify(t.feishu.updateCard.mock.calls.at(-1))).toContain("new epoch progress");
    expect(t.feishu.sendText.mock.calls.map(([, txt]) => txt)).toContain("会话 · 已完成");
    await t.session.close();
  });
});
