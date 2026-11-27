import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emptyState } from "../server/contracts.js";
import type { ConnectablePaseoPort, FeishuChannel, SessionController, Store, TimelinePage } from "../server/contracts.js";

const mocks = vi.hoisted(() => ({ paseo: vi.fn(), channel: vi.fn(), store: vi.fn() }));
vi.mock("../server/paseo", async (original) => ({
  ...(await original<typeof import("../server/paseo")>()),
  createPaseoPort: mocks.paseo,
}));
vi.mock("../server/channel", () => ({ createFeishuChannel: mocks.channel }));
vi.mock("../server/store", () => ({ createFileStore: mocks.store }));
import { readConfig } from "../index.server.js";
import { logError } from "../server/log.js";
import contribute from "../index.server.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
async function flush() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}
const snapshot = {
  requestId: "read",
  agentId: "a",
  agent: { title: "Running", status: "running", activeTurn: { turnId: "t" } },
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
  entries: [
    {
      provider: "codex",
      turnId: "t",
      timestamp: "now",
      seqStart: 1,
      seqEnd: 1,
      sourceSeqRanges: [],
      collapsed: [],
      item: { type: "assistant_message", text: "running progress" },
    },
  ],
} as unknown as TimelinePage;

beforeEach(() => {
  vi.stubEnv("PASEO_FEISHU_APP_ID", "test-app");
  vi.stubEnv("PASEO_FEISHU_APP_SECRET", "test-secret");
  vi.stubEnv("PASEO_FEISHU_OWNER_OPEN_ID", "owner");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("readConfig & log redaction", () => {
  it("accepts PASEO_FEISHU_* vars while preserving FEISHU_DOMAIN, PASEO_URL, PASEO_PASSWORD, STATE_FILE, and PASEO_HOME", () => {
    const cfg = readConfig({
      PASEO_FEISHU_APP_ID: "cli_abc",
      PASEO_FEISHU_APP_SECRET: "sec_123",
      PASEO_FEISHU_OWNER_OPEN_ID: "ou_owner",
      FEISHU_DOMAIN: "lark",
      PASEO_URL: "ws://10.0.0.1:6767/ws",
      PASEO_PASSWORD: "pw",
      PASEO_HOME: "/custom/home",
    });
    expect(cfg).toEqual({
      feishuAppId: "cli_abc",
      feishuAppSecret: "sec_123",
      feishuDomain: "https://open.larksuite.com",
      ownerOpenId: "ou_owner",
      paseoUrl: "ws://10.0.0.1:6767/ws",
      paseoPassword: "pw",
      stateFile: "/custom/home/plugins-data/paseo-feishu/state.json",
    });

    const withStateFile = readConfig({
      PASEO_FEISHU_APP_ID: "cli_abc",
      PASEO_FEISHU_APP_SECRET: "sec_123",
      PASEO_FEISHU_OWNER_OPEN_ID: "ou_owner",
      STATE_FILE: "/tmp/custom-state.json",
    });
    expect(withStateFile.stateFile).toBe("/tmp/custom-state.json");
  });

  it("throws rename error when legacy FEISHU_* env var is set and new PASEO_FEISHU_* var is unset", () => {
    expect(() =>
      readConfig({
        FEISHU_APP_ID: "cli_old",
        PASEO_FEISHU_APP_SECRET: "sec",
        PASEO_FEISHU_OWNER_OPEN_ID: "ou_1",
      }),
    ).toThrow(/FEISHU_APP_ID -> PASEO_FEISHU_APP_ID/);

    expect(() =>
      readConfig({
        FEISHU_APP_ID: "cli_old",
        FEISHU_APP_SECRET: "sec_old",
        FEISHU_OWNER_OPEN_ID: "ou_old",
        PASEO_FEISHU_APP_ID: "   ",
      }),
    ).toThrow(
      /FEISHU_APP_ID -> PASEO_FEISHU_APP_ID.*FEISHU_APP_SECRET -> PASEO_FEISHU_APP_SECRET.*FEISHU_OWNER_OPEN_ID -> PASEO_FEISHU_OWNER_OPEN_ID/,
    );
  });

  it("succeeds using the new var when both old and new vars are set", () => {
    const cfg = readConfig({
      FEISHU_APP_ID: "cli_old",
      FEISHU_APP_SECRET: "sec_old",
      FEISHU_OWNER_OPEN_ID: "ou_old",
      PASEO_FEISHU_APP_ID: "cli_new",
      PASEO_FEISHU_APP_SECRET: "sec_new",
      PASEO_FEISHU_OWNER_OPEN_ID: "ou_new",
    });
    expect(cfg.feishuAppId).toBe("cli_new");
    expect(cfg.feishuAppSecret).toBe("sec_new");
    expect(cfg.ownerOpenId).toBe("ou_new");
  });

  it("throws missing required env listing PASEO_FEISHU_* names when unset", () => {
    expect(() => readConfig({})).toThrow(
      /missing required env: PASEO_FEISHU_APP_ID, PASEO_FEISHU_APP_SECRET, PASEO_FEISHU_OWNER_OPEN_ID/,
    );
  });

  it("redacts PASEO_FEISHU_APP_SECRET, PASEO_PASSWORD, and authToken/auth_token in logs", () => {
    vi.stubEnv("PASEO_FEISHU_APP_SECRET", "super-app-secret");
    vi.stubEnv("PASEO_PASSWORD", "super-paseo-pass");
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      logError(
        "test.redact",
        new Error('boom super-app-secret super-paseo-pass authToken="tok_abc" auth_token=tok_xyz'),
      );
      const output = errSpy.mock.calls.flat().join("\n");
      expect(output).not.toContain("super-app-secret");
      expect(output).not.toContain("super-paseo-pass");
      expect(output).not.toContain("tok_abc");
      expect(output).not.toContain("tok_xyz");
      expect(output).toContain("[redacted]");
    } finally {
      errSpy.mockRestore();
    }
  });
});

describe("real startup assembly with restored session", () => {
  it.each(["connection first", "session first"])("%s starts observing a running binding without user input", async (order) => {
    const connection = deferred<void>();
    const load = deferred<ReturnType<typeof emptyState>>();
    let ready = false;
    const connListeners = new Set<(c: boolean) => void>();
    let session: SessionController | undefined;
    const unsubscribe = Object.assign(vi.fn(), { ready: Promise.resolve(), subscriptionId: "sub", release: async () => {} });
    const paseo = {
      connect: vi.fn(async () => {
        await connection.promise;
        ready = true;
        for (const cb of connListeners) cb(true);
      }),
      isReady: () => ready,
      onConnectionState: vi.fn((cb: (c: boolean) => void) => {
        connListeners.add(cb);
        cb(ready);
        return () => connListeners.delete(cb);
      }),
      precheckAgent: vi.fn(async () => ({ ok: true as const })),
      dispatchSend: vi.fn(async () => ({ ok: true as const })),
      subscribeTimeline: vi.fn(() => unsubscribe),
      readTimeline: vi.fn(async () => snapshot),
      close: vi.fn(async () => {}),
    };
    const feishu = { sendCard: vi.fn(async () => "reply"), updateCard: vi.fn(async () => {}), sendText: vi.fn(async () => {}) };
    const channel = {
      port: feishu,
      start: vi.fn(async (created: SessionController) => {
        session = created;
      }),
      stop: vi.fn(async () => {}),
    };
    const store: Store = { load: () => load.promise, save: vi.fn(async () => {}) };
    mocks.paseo.mockReturnValue(paseo as unknown as ConnectablePaseoPort);
    mocks.channel.mockReturnValue(channel as FeishuChannel);
    mocks.store.mockReturnValue(store);
    const cleanup = contribute({ on: vi.fn() } as unknown as Parameters<typeof contribute>[0]);
    const state = emptyState();
    state.binding = { agentId: "a", chatId: "c", openId: "owner", bindingRevision: 1, pickerRevision: 0, pickerMessageId: null, pickerWorkspaceId: null };
    if (order === "connection first") {
      connection.resolve();
      await flush();
      expect(channel.start).not.toHaveBeenCalled();
      load.resolve(state);
    } else {
      load.resolve(state);
      await flush();
      expect(session?.currentScope()?.agentId).toBe("a");
      expect(paseo.subscribeTimeline).not.toHaveBeenCalled();
      connection.resolve();
    }
    await flush();
    expect(paseo.subscribeTimeline).toHaveBeenCalledOnce();
    expect(paseo.readTimeline).toHaveBeenCalledOnce();
    expect(JSON.stringify(feishu.sendCard.mock.calls)).toContain("running progress");
    expect(channel.start).toHaveBeenCalledOnce();
    cleanup();
    await flush();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it("finalizes and reminds once through real session executor with equal values and distinct identities", async () => {
    let session: SessionController | undefined;
    const unsubscribe = Object.assign(vi.fn(), { ready: Promise.resolve(), subscriptionId: "sub", release: async () => {} });
    const paseo = {
      connect: vi.fn(async () => {}),
      isReady: () => true,
      onConnectionState: vi.fn((cb: (c: boolean) => void) => {
        cb(true);
        return () => {};
      }),
      precheckAgent: vi.fn(async () => ({ ok: true as const })),
      dispatchSend: vi.fn(async () => ({ ok: true as const })),
      subscribeTimeline: vi.fn(() => unsubscribe),
      readTimeline: vi.fn(async () => snapshot),
      close: vi.fn(async () => {}),
    };
    const feishu = { sendCard: vi.fn(async () => "reply"), updateCard: vi.fn(async () => {}), sendText: vi.fn(async () => {}) };
    const channel = {
      port: feishu,
      start: vi.fn(async (created: SessionController) => {
        session = created;
      }),
      stop: vi.fn(async () => {}),
    };
    const state = emptyState();
    state.binding = { agentId: "a", chatId: "c", openId: "owner", bindingRevision: 1, pickerRevision: 0, pickerMessageId: null, pickerWorkspaceId: null };
    mocks.paseo.mockReturnValue(paseo as unknown as ConnectablePaseoPort);
    mocks.channel.mockReturnValue(channel as FeishuChannel);
    mocks.store.mockReturnValue({ load: async () => state, save: vi.fn(async () => {}) } satisfies Store);
    const on = vi.fn();
    const cleanup = contribute({ on } as unknown as Parameters<typeof contribute>[0]);
    try {
      await flush();
      await session!.idle();
      const first = session!.currentScope()!;
      const second = session!.currentScope()!;
      expect(first).not.toBe(second);
      expect(first).toEqual(second);
      expect(feishu.sendCard).toHaveBeenCalledOnce();
      const ended = on.mock.calls.find(([name]) => name === "agent.turn_ended")![1];
      const event = {
        agent: { id: "a", title: "Running" },
        turnId: "t",
        outcome: { kind: "completed" },
        timeline: [],
      };
      const context = {
        paseo: {
          agents: {
            ref: () => ({
              timeline: {
                refetch: async () => ({
                  ...snapshot,
                  entries: [
                    {
                      provider: "codex",
                      turnId: "t",
                      timestamp: "now",
                      seqStart: 1,
                      seqEnd: 1,
                      sourceSeqRanges: [],
                      collapsed: [],
                      item: { type: "assistant_message", text: "final answer" },
                    },
                  ],
                }),
              },
            }),
          },
        },
      };
      ended(event, context);
      await session!.idle();
      expect(feishu.updateCard).toHaveBeenCalledOnce();
      expect(JSON.stringify(feishu.updateCard.mock.calls)).toContain("final answer");
      expect(JSON.stringify(feishu.updateCard.mock.calls)).toContain("已完成");
      expect(feishu.sendText).toHaveBeenCalledExactlyOnceWith("c", "Running · 已完成");
      ended(event, context);
      await session!.idle();
      expect(feishu.updateCard).toHaveBeenCalledOnce();
      expect(feishu.sendText).toHaveBeenCalledOnce();
    } finally {
      await cleanup();
      await flush();
    }
  });

  it("returns a cleanup Promise that awaits channel.stop, ordered session.close -> paseo.close, and idempotent repeated calls", async () => {
    const channelStop = deferred<void>();
    const paseoClose = deferred<void>();
    const saveEntered = deferred<void>();
    const saveGate = deferred<void>();
    const events: string[] = [];

    const connListeners = new Set<(c: boolean) => void>();
    const unsubscribe = Object.assign(vi.fn(), { ready: Promise.resolve(), subscriptionId: "sub", release: async () => {} });
    const paseo = {
      connect: vi.fn(async () => {}),
      isReady: () => true,
      onConnectionState: vi.fn((cb: (c: boolean) => void) => {
        connListeners.add(cb);
        cb(true);
        return () => connListeners.delete(cb);
      }),
      precheckAgent: vi.fn(async () => ({ ok: true as const })),
      dispatchSend: vi.fn(async () => ({ ok: true as const })),
      send: vi.fn(async () => ({ ok: true as const })),
      subscribeTimeline: vi.fn(() => unsubscribe),
      readTimeline: vi.fn(async () => ({ ...snapshot, agent: { title: "Idle", status: "idle" } }) as unknown as TimelinePage),
      close: vi.fn(async () => {
        events.push("paseo.close.start");
        await paseoClose.promise;
        events.push("paseo.close.done");
      }),
    };
    const feishu = { sendCard: vi.fn(async () => "reply"), updateCard: vi.fn(async () => {}), sendText: vi.fn(async () => {}) };
    let session: SessionController | undefined;
    const channel = {
      port: feishu,
      start: vi.fn(async (created: SessionController) => {
        session = created;
      }),
      stop: vi.fn(async () => {
        events.push("channel.stop.start");
        await channelStop.promise;
        events.push("channel.stop.done");
      }),
    };
    const state = emptyState();
    state.binding = { agentId: "a", chatId: "c", openId: "owner", bindingRevision: 1, pickerRevision: 0, pickerMessageId: null, pickerWorkspaceId: null };
    let holdTextSave = false;
    const store: Store = {
      load: async () => state,
      save: vi.fn(async (next) => {
        if (holdTextSave && next.deliveries["m-hold"]?.state === "claimed") {
          saveEntered.resolve();
          await saveGate.promise;
        }
      }),
    };
    mocks.paseo.mockReturnValue(paseo as unknown as ConnectablePaseoPort);
    mocks.channel.mockReturnValue(channel as FeishuChannel);
    mocks.store.mockReturnValue(store);

    const cleanup = contribute({ on: vi.fn() } as unknown as Parameters<typeof contribute>[0]);
    await flush();
    await session!.idle();

    holdTextSave = true;
    const pText = session!.handleText({ messageId: "m-hold", chatId: "c", text: "in-flight save" });
    await saveEntered.promise;

    let resolved = false;
    const firstCleanup = cleanup();
    expect(firstCleanup).toBeInstanceOf(Promise);
    const secondCleanup = cleanup();
    expect(secondCleanup).toBe(firstCleanup);
    void Promise.resolve(firstCleanup).then(() => {
      resolved = true;
    });

    await flush();
    expect(resolved).toBe(false);
    expect(paseo.close).not.toHaveBeenCalled();

    channelStop.resolve();
    await flush();
    expect(resolved).toBe(false);
    expect(paseo.close).not.toHaveBeenCalled();

    saveGate.resolve();
    await pText;
    await flush();
    expect(events.slice(0, 3)).toEqual(["channel.stop.start", "channel.stop.done", "paseo.close.start"]);
    expect(resolved).toBe(false);

    paseoClose.resolve();
    await firstCleanup;
    expect(resolved).toBe(true);
    expect(channel.stop).toHaveBeenCalledOnce();
    expect(paseo.close).toHaveBeenCalledOnce();
  });

  it("awaits in-progress startup load before closing created session and paseo when cleanup runs early", async () => {
    const load = deferred<ReturnType<typeof emptyState>>();
    const order: string[] = [];
    const unsubscribe = Object.assign(vi.fn(), { ready: Promise.resolve(), subscriptionId: "sub", release: async () => {} });
    const paseo = {
      connect: vi.fn(async () => {}),
      isReady: () => false,
      onConnectionState: vi.fn((cb: (c: boolean) => void) => {
        cb(false);
        return () => {
          order.push("session.closed");
        };
      }),
      subscribeTimeline: vi.fn(() => unsubscribe),
      readTimeline: vi.fn(async () => snapshot),
      close: vi.fn(async () => {
        order.push("paseo.close");
      }),
    };
    const channel = {
      port: { sendCard: vi.fn(async () => "c"), updateCard: vi.fn(async () => {}), sendText: vi.fn(async () => {}) },
      start: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
    };
    const store: Store = { load: () => load.promise, save: vi.fn(async () => {}) };
    mocks.paseo.mockReturnValue(paseo as unknown as ConnectablePaseoPort);
    mocks.channel.mockReturnValue(channel as FeishuChannel);
    mocks.store.mockReturnValue(store);

    const cleanup = contribute({ on: vi.fn() } as unknown as Parameters<typeof contribute>[0]);
    let resolved = false;
    const donePromise = Promise.resolve(cleanup()).then(() => {
      resolved = true;
    });

    await flush();
    expect(resolved).toBe(false);
    expect(paseo.close).not.toHaveBeenCalled();

    const earlyState = emptyState();
    earlyState.binding = { agentId: "a", chatId: "c", openId: "owner", bindingRevision: 1, pickerRevision: 0, pickerMessageId: null, pickerWorkspaceId: null };
    load.resolve(earlyState);
    await donePromise;
    expect(resolved).toBe(true);
    expect(channel.start).not.toHaveBeenCalled();
    expect(order).toEqual(["session.closed", "paseo.close"]);
    expect(paseo.close).toHaveBeenCalledOnce();
  });
});
