import { describe, expect, it, vi } from "vitest";
import { createCardBuilders } from "../server/cards.js";
import { emptyState } from "../server/contracts.js";
import type {
  AgentSummary,
  PaseoPort,
  SessionController,
  TimelineEvent,
  TimelinePage,
} from "../server/contracts.js";
import { createSession } from "../server/session.js";
import { fakeShell } from "./fake-shell.js";

function page(over: Partial<TimelinePage> = {}): TimelinePage {
  return {
    requestId: "r",
    agentId: "a",
    agent: null,
    direction: "tail",
    projection: "projected",
    epoch: "e",
    reset: false,
    staleCursor: false,
    gap: false,
    window: { minSeq: 1, maxSeq: 1, nextSeq: 2 },
    startCursor: null,
    endCursor: null,
    hasOlder: false,
    hasNewer: false,
    error: null,
    entries: [],
    ...over,
  };
}

function runningPage(agentId = "a", text = "进展"): TimelinePage {
  return page({
    agentId,
    agent: { title: "t", status: "running", activeTurn: { turnId: "t1" } } as TimelinePage["agent"],
    entries: [
      {
        provider: "p",
        turnId: "t1",
        timestamp: "n",
        seqStart: 1,
        seqEnd: 1,
        sourceSeqRanges: [],
        collapsed: [],
        item: { type: "assistant_message", text },
      },
    ],
  });
}

const never = <T,>() => new Promise<T>(() => {});

function makePaseo(over: Partial<PaseoPort> = {}) {
  const listeners = new Map<string, (e: TimelineEvent) => void>();
  const agents: AgentSummary[] = [
    { id: "a", title: "A", provider: "p", cwdLabel: "c", status: "idle", archived: false, lastActivityAt: 100, pendingCount: 0, workspaceId: "w1" },
    { id: "b", title: "B", provider: "p", cwdLabel: "c", status: "idle", archived: false, lastActivityAt: 90, pendingCount: 0, workspaceId: "w1" },
  ];
  const paseo: PaseoPort = {
    isReady: () => true,
    onConnectionState: (cb) => {
      cb(true);
      return () => {};
    },
    readStatus: vi.fn(),
    listAgents: async () => agents,
    listWorkspaces: async () => [{ id: "w1", name: "w1", projectName: "", agents, directory: "/tmp" }],
    refreshAgent: async (id) => agents.find((a) => a.id === id) ?? null,
    subscribeTimeline: vi.fn((id, cb) => {
      listeners.set(id, cb);
      return Object.assign(() => {}, { ready: Promise.resolve(), subscriptionId: "s", release: async () => {} });
    }),
    readTimeline: vi.fn(async (id) => runningPage(id)),
    precheckAgent: async () => ({ ok: true }),
    dispatchSend: async () => ({ ok: true }),
    send: async () => ({ ok: true }),
    respondToPermission: async () => ({ ok: true }),
    close: async () => {},
    ...over,
  };
  return {
    paseo,
    emit(agentId: string, event: TimelineEvent["event"]) {
      listeners.get(agentId)?.({ agentId, event } as TimelineEvent);
    },
  };
}

async function createBoundHangSession(
  agentId: string,
  paseo: PaseoPort,
  feishuOver: Partial<Record<string, unknown>> = {},
  depsOver: Record<string, unknown> = {},
): Promise<{
  session: SessionController;
  feishu: {
    sendText: ReturnType<typeof vi.fn>;
    sendCard: ReturnType<typeof vi.fn>;
    updateCard: ReturnType<typeof vi.fn>;
  };
}> {
  const state = emptyState();
  state.binding = {
    agentId,
    chatId: "c",
    openId: "o",
    bindingRevision: 1,
    pickerRevision: 1,
    pickerMessageId: "p1",
    pickerWorkspaceId: null,
  };
  const feishu = {
    sendText: vi.fn(async () => {}),
    sendCard: vi.fn(async () => "m"),
    updateCard: vi.fn(async () => {}),
    ...feishuOver,
  };
  const session = await createSession({
    ownerOpenId: "o",
    store: { load: async () => state, save: async () => {} },
    paseo,
    feishu: feishu as never,
    cards: createCardBuilders(),
    shell: fakeShell(),
    defaultCwd: "/tmp",
    readTimelineTimeoutMs: 120,
    cardWriteTimeoutMs: 40,
    pickerWriteTimeoutMs: 40,
    historyPageTimeoutMs: 40,
    readFinalTextTimeoutMs: 40,
    observationReadyTimeoutMs: 40,
    cardWriteIntervalMs: 10,
    timelineReadIntervalMs: 20,
    ...depsOver,
  });
  return { session, feishu };
}

describe("a hung timeline read", () => {
  it("does not stop a later binding from refreshing", async () => {
    const h = makePaseo({
      readTimeline: vi.fn((id) => (id === "a" ? never<TimelinePage>() : Promise.resolve(runningPage(id)))),
    });
    const { session, feishu } = await createBoundHangSession("a", h.paseo);
    await vi.waitFor(() => expect(h.paseo.readTimeline).toHaveBeenCalledTimes(1));

    await session.handleCardAction({
      messageId: "p1",
      chatId: "c",
      action: { action: "select_agent", agentId: "b", pickerRevision: 1 },
    });
    await vi.waitFor(() => expect(session.currentScope()?.agentId).toBe("b"));
    await vi.waitFor(() => expect(h.paseo.readTimeline).toHaveBeenCalledWith("b", expect.anything()));
    await vi.waitFor(() => expect(feishu.sendCard).toHaveBeenCalled());
    await session.close();
  });
});

describe("a hung card write", () => {
  it("times out the progress frame and lets later frames through", async () => {
    let hang = true;
    const h = makePaseo();
    const { session, feishu } = await createBoundHangSession("a", h.paseo, {
      sendCard: vi.fn(() => (hang ? never<string>() : Promise.resolve("card-1"))),
    });
    await vi.waitFor(() => expect(feishu.sendCard).toHaveBeenCalledTimes(1));
    hang = false;
    await new Promise((r) => setTimeout(r, 70));
    h.emit("a", { type: "timeline", provider: "p", item: { type: "assistant_message", text: "update" } } as TimelineEvent["event"]);
    await vi.waitFor(() => expect(feishu.sendCard.mock.calls.length).toBeGreaterThan(1));
    await session.close();
  });

  it("does not strand the completion notification behind a hung updateCard", async () => {
    const h = makePaseo();
    const { session, feishu } = await createBoundHangSession("a", h.paseo, {
      updateCard: vi.fn(() => never<void>()),
    });
    await vi.waitFor(() => expect(feishu.sendCard).toHaveBeenCalledTimes(1));
    session.onTurnEnded("a", "A", "t1", { kind: "completed" });
    await vi.waitFor(() => expect(feishu.sendText).toHaveBeenCalled());
    expect(feishu.sendText.mock.calls[0]![1]).toContain("已完成");
    await session.close();
  });
});

describe("a hung history page", () => {
  it("frees the serialized history chain for the next request after timeout", async () => {
    let reads = 0;
    const h = makePaseo({
      readTimeline: () => {
        reads += 1;
        return never<TimelinePage>();
      },
    });
    const { session } = await createBoundHangSession("a", h.paseo);
    await new Promise((r) => setTimeout(r, 60));
    const afterInit = reads;
    void session.handleText({ messageId: "h1", chatId: "c", text: "/history" }).catch(() => {});
    await vi.waitFor(() => expect(reads).toBeGreaterThan(afterInit));
    const afterFirst = reads;
    void session.handleText({ messageId: "h2", chatId: "c", text: "/history" }).catch(() => {});
    await vi.waitFor(() => expect(reads).toBeGreaterThan(afterFirst));
    await session.close();
  });
});

describe("a hung picker update", () => {
  it("does not block later picker refreshes after pickerWriteTimeoutMs", async () => {
    let writes = 0;
    const h = makePaseo();
    const { session } = await createBoundHangSession("a", h.paseo, {
      updateCard: () => {
        writes += 1;
        return never<void>();
      },
    });
    await session.idle();
    const click = () =>
      session.handleCardAction({
        messageId: "p1",
        chatId: "c",
        action: { action: "refresh_agents", pickerRevision: 1 },
      });
    void click();
    await vi.waitFor(() => expect(writes).toBe(1));
    void click();
    await vi.waitFor(() => expect(writes).toBeGreaterThan(1));
    await session.close();
  });
});

describe("a hung read on the current binding", () => {
  it("releases readSlot on timeout so subsequent events can read again", async () => {
    let n = 0;
    const reads = vi.fn(() => (++n === 2 ? never<TimelinePage>() : Promise.resolve(runningPage("a", `p${n}`))));
    const h = makePaseo({ readTimeline: reads });
    const { session } = await createBoundHangSession("a", h.paseo);
    await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(1));

    await new Promise((r) => setTimeout(r, 20));
    h.emit("a", { type: "timeline", provider: "p", item: { type: "assistant_message", text: "x" } } as TimelineEvent["event"]);
    await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(2));

    // 等待 readTimelineTimeoutMs (120ms) 释放读取槽后再投新事件
    await new Promise((r) => setTimeout(r, 150));
    h.emit("a", { type: "timeline", provider: "p", item: { type: "assistant_message", text: "y" } } as TimelineEvent["event"]);
    await vi.waitFor(() => expect(reads.mock.calls.length).toBeGreaterThan(2));
    await session.close();
  });
});
