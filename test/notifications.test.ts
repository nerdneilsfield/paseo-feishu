import { beforeEach, describe, expect, it, vi } from "vitest";
import { createCardBuilders } from "../server/cards.js";
import { registerNotifications } from "../server/notifications.js";
import { createSession } from "../server/session.js";
import { emptyState } from "../server/contracts.js";
import { fakeShell } from "./fake-shell.js";
import type {
  AgentSummary,
  PaseoPort,
  SessionController,
  TimelineEvent,
  TimelinePage,
} from "../server/contracts.js";

type Handler = (event: never, ctx?: never) => unknown;
type FinalItem = { type: string; text?: string };

const agent = {
  id: "agent-1",
  workspaceId: null,
  parentAgentId: null,
  provider: "codex",
  cwd: "/x",
  title: "Relay",
};

const permRequest = {
  id: "req-1",
  provider: "codex",
  name: "exec",
  kind: "tool",
  title: "Run",
  description: "ls",
  actions: [
    { id: "a-allow", label: "Allow", behavior: "allow" },
    { id: "a-deny", label: "Deny", behavior: "deny" },
  ],
};

function turnEvent(
  outcome:
    | { kind: "completed" }
    | { kind: "failed"; error: { message: string } }
    | { kind: "canceled"; reason: string },
  timeline: { type: string; text?: string }[] = [],
  turnId: string | null = "turn-1",
) {
  return { agent, turnId, outcome, timeline };
}

function emptyPage(over: Partial<TimelinePage> = {}): TimelinePage {
  return {
    requestId: "r",
    agentId: "agent-1",
    agent: null,
    direction: "tail",
    projection: "projected",
    epoch: "e1",
    reset: false,
    staleCursor: false,
    gap: false,
    window: { minSeq: 1, maxSeq: 1, nextSeq: 1 },
    startCursor: null,
    endCursor: null,
    hasOlder: false,
    hasNewer: false,
    entries: [],
    error: null,
    ...over,
  };
}

async function setupE2E(opts: { bound?: boolean; readBackTimeoutMs?: number } = {}) {
  const handlers = new Map<string, Handler>();
  const server = {
    on: vi.fn((name: string, handler: Handler) => {
      handlers.set(name, handler);
      return () => handlers.delete(name);
    }),
  };

  type Page = { item: FinalItem; turnId: string | undefined; seqStart: number; seqEnd: number }[];
  let finalEntries: Page = [];
  let pages: Page[] | null = null;
  let timelineListener: ((e: TimelineEvent) => void) | null = null;

  const refetch = vi.fn(async (..._args: unknown[]) => {
    const body = pages ? (pages.shift() ?? []) : finalEntries;
    return {
      error: null,
      hasOlder: pages !== null && pages.length > 0,
      startCursor: pages && pages.length > 0 ? { epoch: "e", seq: pages.length } : null,
      entries: body.map((e) => ({
        ...e,
        timestamp: "t",
        provider: "codex",
        sourceSeqRanges: [],
        collapsed: [],
      })),
    };
  });
  const hookPaseo = {
    agents: { ref: vi.fn(() => ({ timeline: { refetch } })) },
  };

  const state = emptyState();
  if (opts.bound !== false) {
    state.binding = {
      chatId: "chat-1",
      openId: "owner",
      agentId: "agent-1",
      bindingRevision: 1,
      pickerMessageId: null,
      pickerRevision: 0,
      pickerWorkspaceId: null,
    };
  }

  let sendCardImpl: ((chatId: string, card: unknown) => Promise<string>) | null = null;
  let cardSeq = 0;
  const feishu = {
    sendText: vi.fn<(chatId: string, text: string) => Promise<void>>(async () => {}),
    sendCard: vi.fn<(chatId: string, card: unknown) => Promise<string>>((chatId, card) =>
      sendCardImpl ? sendCardImpl(chatId, card) : Promise.resolve(`msg-${++cardSeq}`),
    ),
    updateCard: vi.fn<(messageId: string, card: unknown) => Promise<void>>(async () => {}),
  };
  const paseo: PaseoPort = {
    isReady: () => true,
    onConnectionState: (cb) => {
      cb(true);
      return () => {};
    },
    readStatus: vi.fn(),
    listAgents: vi.fn(async () => []),
    listWorkspaces: vi.fn(async () => []),
    subscribeTimeline: (_id, cb) => {
      timelineListener = cb;
      return Object.assign(() => {}, {
        ready: Promise.resolve(),
        subscriptionId: null,
        release: async () => {},
      });
    },
    readTimeline: async () => emptyPage(),
    refreshAgent: async () => ({
      id: "agent-1",
      title: "Relay",
      provider: "codex",
      cwdLabel: "proj",
      status: "idle",
      archived: false,
      lastActivityAt: 0,
      pendingCount: 0,
      workspaceId: null,
    } satisfies AgentSummary),
    precheckAgent: vi.fn(async () => ({ ok: true as const })),
    dispatchSend: vi.fn(async () => ({ ok: true as const })),
    send: vi.fn(async () => ({ ok: true as const })),
    respondToPermission: vi.fn(async () => ({ ok: true as const })),
    close: vi.fn(async () => {}),
  };

  const cards = createCardBuilders();
  const session = await createSession({
    ownerOpenId: "owner",
    store: { load: async () => state, save: async () => {} },
    paseo,
    feishu,
    cards,
    shell: fakeShell(),
    defaultCwd: "/tmp",
    ...(opts.readBackTimeoutMs !== undefined
      ? { readFinalTextTimeoutMs: opts.readBackTimeoutMs }
      : {}),
  });
  registerNotifications(server as never, { session: () => session });
  await session.idle();

  const setTimeline = (turnId: string, items: FinalItem[]) => {
    finalEntries = items.map((item, i) => ({ item, turnId, seqStart: i, seqEnd: i }));
    pages = null;
  };
  const setPages = (turnId: string, pageItems: (FinalItem & { turnId?: string | null })[][]) => {
    let seq = 1000;
    pages = pageItems.map((items) =>
      items.map(({ turnId: own, ...item }) => ({
        item,
        turnId: own === null ? undefined : (own ?? turnId),
        seqStart: seq--,
        seqEnd: seq,
      })),
    );
  };

  const emitTurnStarted = (turnId: string | null) => {
    handlers.get("agent.turn_started")!({ agent, turnId } as never, { paseo: hookPaseo } as never);
  };

  const emit = async (name: string, payload: unknown) => {
    const h = handlers.get(name);
    if (!h) throw new Error(`no handler for ${name}`);
    if (name === "agent.turn_ended") {
      const e = payload as { turnId?: string | null; timeline?: FinalItem[] };
      const tid = e.turnId ?? "turn-1";
      if (pages === null) setTimeline(tid, e.timeline ?? []);
    }
    await h(payload as never, { paseo: hookPaseo } as never);
    await session.idle();
  };

  return {
    handlers,
    session,
    paseo,
    feishu,
    refetch,
    hookPaseo,
    emit,
    emitTurnStarted,
    setTimeline,
    setPages,
    setSendCardImpl(fn: (chatId: string, card: unknown) => Promise<string>) {
      sendCardImpl = fn;
    },
    emitTimeline(e: TimelineEvent["event"]) {
      timelineListener?.({ agentId: "agent-1", event: e } as TimelineEvent);
    },
  };
}

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("registerNotifications (stateless forwarding)", () => {
  it("无状态全量转发全部 5 类 hook（含 turnId=null 与非当前绑定）且 session=null 时安全忽略", async () => {
    const handlers = new Map<string, Handler>();
    const server = {
      on: vi.fn((name: string, h: Handler) => {
        handlers.set(name, h);
        return () => handlers.delete(name);
      }),
    };
    const mockSession: SessionController = {
      handleText: vi.fn(),
      handleCardAction: vi.fn(),
      onTurnStarted: vi.fn(),
      onTurnEnded: vi.fn(),
      onPermissionRequested: vi.fn(),
      onPermissionResolved: vi.fn(),
      onAgentArchived: vi.fn(),
      currentScope: () => null,
      idle: async () => {},
      close: async () => {},
    };
    let active: SessionController | null = null;
    registerNotifications(server as never, { session: () => active });

    await handlers.get("agent.turn_started")!({ agent, turnId: null } as never);
    await handlers.get("agent.turn_ended")!({ agent, turnId: null, outcome: { kind: "completed" } } as never);
    await handlers.get("agent.permission_requested")!({ agent, request: permRequest } as never);
    await handlers.get("agent.permission_resolved")!({ agent, requestId: "req-1", resolution: { behavior: "allow" } } as never);
    await handlers.get("agent.archived")!({ agent, archivedAt: "x" } as never);
    expect(mockSession.onTurnStarted).not.toHaveBeenCalled();

    active = mockSession;
    const hookPaseo = { agents: {} };
    await handlers.get("agent.turn_started")!({ agent: { ...agent, id: "other" }, turnId: "t0" } as never);
    await handlers.get("agent.turn_ended")!(
      { agent: { ...agent, id: "other" }, turnId: null, outcome: { kind: "completed" } } as never,
      { paseo: hookPaseo } as never,
    );
    await handlers.get("agent.permission_requested")!({ agent: { ...agent, id: "other" }, request: permRequest } as never);
    await handlers.get("agent.permission_resolved")!(
      { agent: { ...agent, id: "other" }, requestId: "req-1", resolution: { behavior: "deny" } } as never,
    );
    await handlers.get("agent.archived")!({ agent: { ...agent, id: "other" }, archivedAt: "2026" } as never);

    expect(mockSession.onTurnStarted).toHaveBeenCalledWith("other", "Relay", "t0");
    expect(mockSession.onTurnEnded).toHaveBeenCalledWith("other", "Relay", null, { kind: "completed" }, hookPaseo);
    expect(mockSession.onPermissionRequested).toHaveBeenCalledWith(
      "other",
      "Relay",
      expect.objectContaining({ requestId: "req-1", kind: "tool", mappable: true }),
    );
    expect(mockSession.onPermissionResolved).toHaveBeenCalledWith("other", "Relay", "req-1", { behavior: "deny" });
    expect(mockSession.onAgentArchived).toHaveBeenCalledWith("other", "Relay");
  });

  it("hook 在 feishu 挂起时立刻返回不阻塞 daemon", async () => {
    const t = await setupE2E();
    t.feishu.sendText.mockImplementation(() => new Promise(() => {}));
    const h = t.handlers.get("agent.turn_ended")!;
    const started = Date.now();
    await h(turnEvent({ kind: "completed" }, []) as never, { paseo: t.hookPaseo } as never);
    expect(Date.now() - started).toBeLessThan(200);
    await t.session.close();
  });
});

describe("notifications + real session executor integration", () => {
  it("非当前绑定 agent 的 turn_ended 与 permission_requested 不触发发送；无绑定时忽略", async () => {
    const t = await setupE2E({ bound: false });
    await t.emit("agent.turn_ended", turnEvent({ kind: "completed" }));
    await t.emit("agent.permission_requested", { agent, request: permRequest });
    expect(t.feishu.sendText).not.toHaveBeenCalled();
    expect(t.feishu.sendCard).not.toHaveBeenCalled();
    await t.session.close();
  });

  it("turn_ended 按 completed/failed/canceled 映射且重复只发一次", async () => {
    const t = await setupE2E();
    const e1 = turnEvent({ kind: "completed" }, [{ type: "assistant_message", text: "done" }]);
    await t.emit("agent.turn_ended", e1);
    await t.emit("agent.turn_ended", e1);
    expect(t.feishu.sendText).toHaveBeenCalledTimes(1);
    expect(t.feishu.sendText).toHaveBeenLastCalledWith("chat-1", expect.stringContaining("已完成"));

    await t.emit("agent.turn_ended", turnEvent({ kind: "failed", error: { message: "boom" } }, [], "turn-2"));
    expect(t.feishu.sendText).toHaveBeenLastCalledWith("chat-1", expect.stringContaining("失败"));

    await t.emit("agent.turn_ended", turnEvent({ kind: "canceled", reason: "user" }, [], "turn-3"));
    expect(t.feishu.sendText).toHaveBeenLastCalledWith("chat-1", expect.stringContaining("已取消"));
    await t.session.close();
  });

  it("delivers a late old turn once without sealing or repainting the new turn", async () => {
    const t = await setupE2E();
    t.emitTurnStarted("turn-2");
    await t.session.idle();
    const ended = t.handlers.get("agent.turn_ended")!;
    const ctx = { paseo: t.hookPaseo } as never;
    const old = turnEvent({ kind: "completed" });
    t.setTimeline("turn-1", [{ type: "assistant_message", text: "old result" }]);
    await ended(old as never, ctx);
    await ended(old as never, ctx);
    await t.session.idle();
    expect(t.feishu.sendText).toHaveBeenCalledExactlyOnceWith("chat-1", "Relay · 已完成（轮次 turn-1）\nold result");
    expect(t.feishu.sendCard).not.toHaveBeenCalled();
    expect(t.feishu.updateCard).not.toHaveBeenCalled();

    await t.emit("agent.turn_ended", turnEvent({ kind: "completed" }, [{ type: "assistant_message", text: "new result" }], "turn-2"));
    expect(t.feishu.sendText).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(t.feishu.sendCard.mock.calls)).toContain("new result");
    expect(JSON.stringify(t.feishu.sendCard.mock.calls)).not.toContain("old result");
    await t.session.close();
  });

  it("reads the final answer from timeline.refetch, pages backwards, stops on stalled cursor, and handles empty/error", async () => {
    const t = await setupE2E();
    t.setPages("turn-1", [
      [{ type: "tool_call" }],
      [{ type: "assistant_message", text: "paged answer" }],
      [{ type: "assistant_message", text: "previous turn", turnId: "turn-0" }],
    ]);
    await t.emit("agent.turn_ended", turnEvent({ kind: "completed" }, []));
    expect(t.refetch).toHaveBeenCalledTimes(3);
    expect(t.refetch.mock.calls[1]![0]).toMatchObject({ direction: "before" });
    expect(JSON.stringify(t.feishu.sendCard.mock.calls)).toContain("paged answer");
    expect(JSON.stringify(t.feishu.sendCard.mock.calls)).not.toContain("previous turn");

    // stagnant cursor
    t.refetch.mockResolvedValue({
      error: null,
      hasOlder: true,
      startCursor: { epoch: "e", seq: 1 },
      entries: [],
    });
    t.emitTurnStarted("turn-stagnant");
    await t.session.idle();
    await t.handlers.get("agent.turn_ended")!(
      turnEvent({ kind: "completed" }, [], "turn-stagnant") as never,
      { paseo: t.hookPaseo } as never,
    );
    await t.session.idle();
    expect(t.feishu.sendText).toHaveBeenLastCalledWith("chat-1", "Relay · 已完成");

    // read error
    t.refetch.mockRejectedValueOnce(new Error("daemon gone"));
    await t.emit("agent.turn_ended", turnEvent({ kind: "completed" }, [], "turn-err"));
    expect(t.feishu.sendText).toHaveBeenLastCalledWith("chat-1", "Relay · 已完成");

    // forked entries without turnId fallback
    const tFork = await setupE2E();
    tFork.setPages("turn-1", [[{ type: "assistant_message", text: "forked body", turnId: null }]]);
    await tFork.emit("agent.turn_ended", turnEvent({ kind: "completed" }, []));
    expect(JSON.stringify(tFork.feishu.sendCard.mock.calls)).toContain("forked body");
    await tFork.session.close();

    // turnId === null when no open turn is ignored safely
    const tNull = await setupE2E();
    await tNull.emit("agent.turn_ended", turnEvent({ kind: "completed" }, [{ type: "assistant_message", text: "old" }], null));
    expect(tNull.feishu.sendCard).not.toHaveBeenCalled();
    expect(tNull.feishu.sendText).not.toHaveBeenCalled();
    await tNull.session.close();
    await t.session.close();
  });

  it("excludes reasoning/tool/old dialogue, bounds text to 12000, preserves bounded error/cancel reasons, and handles card API down", async () => {
    const t = await setupE2E();
    await t.emit("agent.turn_ended", turnEvent({ kind: "completed" }, [
      { type: "assistant_message", text: "old answer" },
      { type: "user_message", text: "new question" },
      { type: "assistant_message", text: "new answer" + "x".repeat(13000) },
      { type: "reasoning", text: "private" },
      { type: "tool_call", text: "secret" },
    ]));
    const card = JSON.stringify(t.feishu.sendCard.mock.calls);
    expect(card).toContain("new answer");
    expect(card).toContain("截断");
    expect(card).toContain("Paseo");
    expect(card).not.toContain("old answer");
    expect(card).not.toContain("private");
    expect(card).not.toContain("secret");
    expect(card.length).toBeLessThan(13000);
    await t.session.close();

    for (const kind of ["failed", "canceled"] as const) {
      const reason = "specific reason\n" + "x".repeat(500);
      const outcome =
        kind === "failed"
          ? { kind, error: { message: reason, diagnostic: "DO NOT SERIALIZE" } }
          : { kind, reason };
      const t2 = await setupE2E();
      await t2.emit("agent.turn_ended", turnEvent(outcome, [{ type: "assistant_message", text: "final body" }]));
      const c = JSON.stringify(t2.feishu.sendCard.mock.calls);
      expect(c).toContain("specific reason");
      expect(c).not.toContain("DO NOT SERIALIZE");
      const reminder = (t2.feishu.sendText.mock.calls as unknown as [string, string][])[0]![1];
      expect(reminder).toContain("specific reason");
      expect(reminder.length).toBeLessThan(350);
      await t2.session.close();

      const fb = await setupE2E();
      fb.feishu.sendCard.mockRejectedValueOnce(new Error("card API"));
      await fb.emit("agent.turn_ended", turnEvent(outcome, [{ type: "assistant_message", text: "final body" }]));
      expect(fb.feishu.sendText).toHaveBeenCalledExactlyOnceWith("chat-1", `${reminder}\nfinal body`);
      await fb.session.close();
    }
  });

  it("handles permission_resolved arriving mid-sendCard, duplicate resolved, unmappable notice, and archive cleanup", async () => {
    const t = await setupE2E();
    let resolveCardSend!: (id: string) => void;
    let sendCount = 0;
    t.setSendCardImpl((_chatId, _card) => {
      sendCount += 1;
      if (sendCount === 1) {
        return new Promise<string>((r) => {
          resolveCardSend = r;
        });
      }
      return Promise.resolve(`msg-${sendCount}`);
    });

    // 1. 权限卡建卡尚在途中，外部已抢先 resolved -> 等建卡拿到 messageId 后必须补一次 updateCard
    t.handlers.get("agent.permission_requested")!({ agent, request: permRequest } as never);
    await vi.waitFor(() => expect(t.feishu.sendCard).toHaveBeenCalledTimes(1));

    t.handlers.get("agent.permission_resolved")!({
      agent,
      requestId: "req-1",
      resolution: { behavior: "allow" },
    } as never);
    t.handlers.get("agent.permission_resolved")!({
      agent,
      requestId: "req-1",
      resolution: { behavior: "allow" },
    } as never);
    await new Promise((r) => setTimeout(r, 10));
    expect(t.feishu.updateCard).not.toHaveBeenCalled();

    resolveCardSend("msg-perm-1");
    await t.session.idle();
    expect(t.feishu.updateCard).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(t.feishu.updateCard.mock.calls[0])).toContain("已在 Paseo 处理");

    // 2. 不可映射 other 降级只读 notice 卡
    await t.emit("agent.permission_requested", {
      agent,
      request: { ...permRequest, id: "req-other", kind: "other", actions: undefined },
    });
    expect(t.feishu.sendCard).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(t.feishu.sendCard.mock.calls[1]![1])).toContain("请回 Paseo 处理");

    // 3. 排队后触发 agent.archived -> req-other 置过期、清空队列并汇报
    await t.session.handleText({ messageId: "m-q-arch", chatId: "chat-1", text: "被归档前排队的任务" });
    await t.emit("agent.archived", { agent, archivedAt: "2026-01-01" });
    expect(
      t.feishu.updateCard.mock.calls.some(([id, card]) => id === "msg-2" && JSON.stringify(card).includes("已过期")),
    ).toBe(true);
    expect(t.feishu.sendText.mock.calls.map(([, txt]) => txt).join("\n")).toContain("被归档前排队的任务");
    await t.session.close();
  });

  it("turns without prior turn_started render a final card, and late old turns bound fallback text to 12k", async () => {
    // 1. Direct agent.turn_ended without prior turn_started still creates & seals a final reply card + reminder
    const tDirect = await setupE2E();
    await tDirect.emit("agent.turn_ended", turnEvent({ kind: "completed" }, [{ type: "assistant_message", text: "直达正文" }], "turn-direct-no-start"));
    expect(tDirect.feishu.sendCard).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(tDirect.feishu.sendCard.mock.calls[0])).toContain("直达正文");
    expect(tDirect.feishu.sendText.mock.calls.map(([, txt]) => txt)).toContain("Relay · 已完成");
    await tDirect.session.close();

    // 2. Late old turn (>12,000 chars) while newer unsealed turn-new is active sends bounded text notice without altering turn-new card
    const tLate = await setupE2E();
    tLate.emitTurnStarted("turn-new");
    tLate.setTimeline("turn-old-12345", [{ type: "assistant_message", text: "X".repeat(13_000) }]);
    await tLate.emit("agent.turn_ended", turnEvent({ kind: "completed" }, [{ type: "assistant_message", text: "X".repeat(13_000) }], "turn-old-12345"));
    expect(tLate.feishu.sendCard).not.toHaveBeenCalled();
    expect(tLate.feishu.updateCard).not.toHaveBeenCalled();
    expect(tLate.feishu.sendText).toHaveBeenCalledTimes(1);
    const notice = tLate.feishu.sendText.mock.calls[0]![1];
    expect(notice).toContain("turn-old");
    expect(notice).toContain("截断");
    expect(notice.length).toBeLessThan(13_000);
    await tLate.session.close();
  });
});
