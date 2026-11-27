import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockCreatePaseoApi, mockDaemonClients } = vi.hoisted(() => ({
  mockCreatePaseoApi: vi.fn(),
  mockDaemonClients: [] as Array<Record<string, unknown>>,
}));

vi.mock("@getpaseo/client", () => ({
  createPaseoApi: mockCreatePaseoApi,
}));

vi.mock("@getpaseo/client/internal/daemon-client", () => ({
  DaemonClient: class {
    constructor() {
      const next = mockDaemonClients.shift();
      if (next) return next as never;
    }
  },
}));

import { createPaseoPort, toPendingPermission } from "../server/paseo.js";
import type { AgentPermissionRequest } from "@getpaseo/protocol/agent-types";

function fakePermissionRequest(
  overrides: Partial<AgentPermissionRequest> = {},
): AgentPermissionRequest {
  return {
    id: "req-1",
    provider: "codex",
    name: "exec",
    kind: "tool",
    title: "Run command",
    description: "ls -la",
    actions: [
      { id: "a-allow", label: "Allow", behavior: "allow" },
      { id: "a-deny", label: "Deny", behavior: "deny" },
    ],
    ...overrides,
  };
}

function fakeSnapshot(overrides: Record<string, unknown> = {}) {
  return {
    id: "agent-1",
    provider: "codex",
    cwd: "/home/user/projects/myproj",
    status: "idle",
    title: "My Agent",
    updatedAt: "2026-10-19T00:00:00.000Z",
    archivedAt: null,
    pendingPermissions: [],
    ...overrides,
  };
}

interface FakeHandle {
  timeline: { refetch: ReturnType<typeof vi.fn>; subscribe: ReturnType<typeof vi.fn> };
  refresh: ReturnType<typeof vi.fn>;
  send: ReturnType<typeof vi.fn>;
  respondToPermission: ReturnType<typeof vi.fn>;
  pendingPermissions: unknown;
}

function setupClient(
  state: "connected" | "disconnected" = "connected",
  opts: { ownedSubscriptions?: boolean } = {},
) {
  const handles = new Map<string, FakeHandle>();
  const connListeners = new Set<(s: { status: string }) => void>();
  let connStatus: "connected" | "disconnected" = state;
  const ownedSubscriptions = opts.ownedSubscriptions ?? true;
  const callOrder: string[] = [];

  const daemonClient = {
    connect: vi.fn(async () => {}),
    close: vi.fn(async () => {
      callOrder.push("daemonClient.close");
    }),
    getConnectionState: vi.fn(() => ({ status: connStatus })),
    subscribeConnectionStatus: vi.fn((listener: (s: { status: string }) => void) => {
      connListeners.add(listener);
      listener({ status: connStatus });
      return () => connListeners.delete(listener);
    }),
    getLastServerInfoMessage: vi.fn(() => ({
      features: { ownedSubscriptions },
    })),
    respondToPermissionAndWait: vi.fn(async () => ({
      agentId: "a1",
      requestId: "req-1",
      resolution: { behavior: "allow" },
    })),
  };

  const api = {
    agents: {
      list: vi.fn(),
      ref: vi.fn((id: string) => {
        let h = handles.get(id);
        if (!h) {
          h = {
            timeline: { refetch: vi.fn(), subscribe: vi.fn() },
            refresh: vi.fn(),
            send: vi.fn(),
            respondToPermission: vi.fn(),
            pendingPermissions: null,
          };
          handles.set(id, h);
        }
        return h;
      }),
    },
    workspaces: { list: vi.fn() },
    dispose: vi.fn(async () => {
      callOrder.push("api.dispose");
    }),
  };

  mockDaemonClients.length = 0;
  mockDaemonClients.push(daemonClient);
  mockCreatePaseoApi.mockReturnValue(api);

  return {
    daemonClient,
    api,
    handles,
    callOrder,
    setState(next: "connected" | "disconnected") {
      connStatus = next;
      for (const l of connListeners) l({ status: next });
    },
  };
}

function refHandle(api: { agents: { ref: (id: string) => FakeHandle } }, id: string): FakeHandle {
  return api.agents.ref(id);
}

beforeEach(() => {
  mockCreatePaseoApi.mockReset();
  mockDaemonClients.length = 0;
});

describe("toPendingPermission", () => {
  it("tool 有 2 个 / 无 / 3+ 个 actions 均可映射，并在缺 actions 时补默认允许/拒绝", () => {
    const two = toPendingPermission("a1", fakePermissionRequest());
    expect(two.mappable).toBe(true);
    expect(two.actions?.map((a) => ({ id: a.id, behavior: a.behavior }))).toEqual([
      { id: "a-allow", behavior: "allow" },
      { id: "a-deny", behavior: "deny" },
    ]);

    const synthetic = toPendingPermission("a1", fakePermissionRequest({ actions: undefined }));
    expect(synthetic.mappable).toBe(true);
    expect(synthetic.actions).toHaveLength(2);
    expect(synthetic.actions?.every((a) => a.synthetic === true)).toBe(true);

    const three = toPendingPermission(
      "a1",
      fakePermissionRequest({
        actions: [
          { id: "once", label: "Allow once", behavior: "allow" },
          { id: "always", label: "Allow always", behavior: "allow" },
          { id: "reject", label: "Deny", behavior: "deny" },
        ],
      }),
    );
    expect(three.mappable).toBe(true);
    expect(three.actions?.map((a) => a.id)).toEqual(["once", "always", "reject"]);

    const duplicate = toPendingPermission(
      "a1",
      fakePermissionRequest({
        actions: [
          { id: "dup", label: "A", behavior: "allow" },
          { id: "dup", label: "B", behavior: "deny" },
        ],
      }),
    );
    expect(duplicate.mappable).toBe(false);
  });

  it("plan 从 metadata.planText 或 input.plan 安全提取并截断到 3000 字符，支持多动作", () => {
    const fromMeta = toPendingPermission(
      "a1",
      fakePermissionRequest({
        kind: "plan",
        metadata: { planText: "M".repeat(3500), secretEnv: "SHOULD_NOT_LEAK" },
        input: { plan: "fallback-plan", TOKEN: "SECRET" },
        actions: [
          { id: "implement", label: "Implement", behavior: "allow" },
          { id: "implement_resume", label: "Implement & resume", behavior: "allow" },
          { id: "reject", label: "Reject", behavior: "deny" },
        ],
      }),
    );
    expect(fromMeta.mappable).toBe(true);
    expect(fromMeta.planText!.length).toBeLessThanOrEqual(3000);
    expect(fromMeta.planText).toContain("摘录已截断");
    expect(fromMeta.planText).not.toContain("SHOULD_NOT_LEAK");
    expect(fromMeta.actions?.map((a) => a.id)).toEqual(["implement", "implement_resume", "reject"]);

    const fromInput = toPendingPermission(
      "a1",
      fakePermissionRequest({ kind: "plan", actions: undefined, input: { plan: "1. Edit file" } }),
    );
    expect(fromInput.mappable).toBe(true);
    expect(fromInput.planText).toBe("1. Edit file");
    expect(fromInput.actions?.every((a) => a.synthetic === true)).toBe(true);
  });

  it("mode / question / other 按协议白名单映射并截断 summary", () => {
    const mode = toPendingPermission(
      "a1",
      fakePermissionRequest({
        kind: "mode",
        actions: [
          { id: "code", label: "Switch to Code", behavior: "allow" },
          { id: "reject", label: "Stay", behavior: "deny" },
        ],
      }),
    );
    expect(mode.mappable).toBe(true);

    const questionOk = toPendingPermission(
      "a1",
      fakePermissionRequest({
        kind: "question",
        actions: undefined,
        input: {
          questions: [
            { question: "Deploy?", header: "Target", options: [{ label: "Staging" }], multiSelect: false },
          ],
          secretField: "keep-out",
        },
      }),
    );
    expect(questionOk.mappable).toBe(true);
    expect(questionOk.summary).not.toContain("keep-out");

    expect(toPendingPermission("a1", fakePermissionRequest({ kind: "question", input: {} })).mappable).toBe(false);
    expect(toPendingPermission("a1", fakePermissionRequest({ kind: "other", actions: undefined })).mappable).toBe(false);
    expect(toPendingPermission("a1", fakePermissionRequest({ kind: "other" })).mappable).toBe(true);
  });

  it("summary 截断到 300 字符且 tool/mode/other 绝不把 input/detail 放入 summary", () => {
    const long = "x".repeat(500);
    const p = toPendingPermission(
      "a1",
      fakePermissionRequest({ title: long, description: long }),
    );
    expect(p.summary.length).toBeLessThanOrEqual(300);
    expect(p.summary).not.toContain("SECRET");
    const withSecretInput = fakePermissionRequest({
      input: { PASSWORD: "s3cret" } as never,
      detail: { command: "rm -rf /" } as never,
    });
    const q = toPendingPermission("a1", withSecretInput);
    expect(q.summary).not.toContain("s3cret");
    expect(q.summary).not.toContain("rm -rf");
  });
});

describe("createPaseoPort", () => {
  it("未就绪时 isReady false，onConnectionState 同步通知并随通断回调", async () => {
    const t = setupClient("disconnected");
    const port = createPaseoPort({ paseoUrl: "ws://127.0.0.1:6767/ws" });
    expect(port.isReady()).toBe(false);
    const seen: boolean[] = [];
    const unsub = port.onConnectionState((c) => seen.push(c));
    expect(seen).toEqual([false]);
    t.setState("connected");
    expect(seen).toEqual([false, true]);
    t.setState("disconnected");
    expect(seen).toEqual([false, true, false]);
    unsub();
    expect(await port.precheckAgent("a1")).toEqual({ ok: false, reason: "not_connected" });
    expect(await port.dispatchSend("a1", "hi")).toEqual({ ok: false, reason: "not_connected" });
    expect(await port.send("a1", "hi")).toEqual({ ok: false, reason: "not_connected" });
  });

  it("connect 失败不抛，isReady 保持 false", async () => {
    const t = setupClient("disconnected");
    t.daemonClient.connect.mockRejectedValue(new Error("refused"));
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const port = createPaseoPort({ paseoUrl: "ws://127.0.0.1:6767/ws" });
      await port.connect();
      expect(port.isReady()).toBe(false);
      expect(err).toHaveBeenCalled();
    } finally {
      err.mockRestore();
    }
  });

  it("precheckAgent 与 dispatchSend 拆分工作，precheck 抛错返回 precheck_failed 且不发", async () => {
    const { api } = setupClient();
    const port = createPaseoPort({ paseoUrl: "ws://x" });

    refHandle(api, "missing").refresh.mockResolvedValue(null);
    expect(await port.precheckAgent("missing")).toEqual({ ok: false, reason: "not_found" });

    refHandle(api, "old").refresh.mockResolvedValue({
      agent: fakeSnapshot({ id: "old", archivedAt: "2026-01-01" }),
      project: null,
    });
    expect(await port.precheckAgent("old")).toEqual({ ok: false, reason: "archived" });

    const errH = refHandle(api, "err");
    errH.refresh.mockRejectedValue(new Error("refresh timeout"));
    expect(await port.precheckAgent("err")).toEqual({ ok: false, reason: "precheck_failed" });
    expect(errH.send).not.toHaveBeenCalled();

    const pGuard = refHandle(api, "p-guard");
    pGuard.refresh.mockImplementation(async () => {
      pGuard.pendingPermissions = [fakePermissionRequest({ id: "req-live" })];
      return { agent: fakeSnapshot({ id: "p-guard" }), project: null };
    });
    expect(await port.precheckAgent("p-guard", { abortIfPendingPermissions: true })).toEqual({
      ok: false,
      reason: "pending_permission",
    });

    const pBusy = refHandle(api, "p-busy");
    pBusy.refresh.mockResolvedValue({
      agent: fakeSnapshot({ id: "p-busy", status: "running", activeTurn: { turnId: "t1" } }),
      project: null,
    });
    expect(await port.precheckAgent("p-busy", { requireIdle: true })).toEqual({
      ok: false,
      reason: "busy",
    });

    // dispatchSend 直接调 handle.send 一次，rejected 与 unknown 分明
    const d1 = refHandle(api, "d1");
    d1.send.mockRejectedValueOnce(new Error("rejected"));
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await port.dispatchSend("d1", "hi", "steer")).toEqual({ ok: false, reason: "rejected" });
      d1.send.mockRejectedValueOnce(new Error("socket closed"));
      expect(await port.dispatchSend("d1", "hi", "steer")).toEqual({ ok: false, reason: "unknown" });
      expect(d1.send).toHaveBeenCalledTimes(2);
    } finally {
      errSpy.mockRestore();
    }

    // dispatchSend 透传稳定 messageId 且不改动 not_connected 行为
    refHandle(api, "d2").send.mockResolvedValueOnce({} as never);
    await port.dispatchSend("d2", "hello", "steer", "id-d2");
    expect(refHandle(api, "d2").send).toHaveBeenLastCalledWith("hello", {
      activeTurnBehavior: "steer",
      messageId: "id-d2",
    });
    const offlineSetup = setupClient("disconnected");
    const offlinePort = createPaseoPort({ paseoUrl: "ws://x" });
    expect(await offlinePort.dispatchSend("d2", "hello", "steer", "id-d2")).toEqual({
      ok: false,
      reason: "not_connected",
    });
    expect(refHandle(offlineSetup.api, "d2").send).not.toHaveBeenCalled();
  });

  it("respondToPermission 在 ownedSubscriptions 连接使用 respondToPermissionAndWait 定向回执", async () => {
    const t = setupClient("connected", { ownedSubscriptions: true });
    const port = createPaseoPort({ paseoUrl: "ws://x", paseoPassword: "secret-paseo-pw" });
    const h = refHandle(t.api, "a1");
    h.refresh.mockImplementation(async () => {
      h.pendingPermissions = [fakePermissionRequest()];
      return { agent: fakeSnapshot(), project: null };
    });

    // 1. 收到定向回执 -> ok: true
    expect(await port.respondToPermission("a1", "req-1", { behavior: "allow" })).toEqual({ ok: true });
    expect(t.daemonClient.respondToPermissionAndWait).toHaveBeenCalledWith(
      "a1",
      "req-1",
      { behavior: "allow" },
      5000,
    );

    // 2. 等待超时但二次 refresh 仍见 pending -> failed
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      t.daemonClient.respondToPermissionAndWait.mockRejectedValueOnce(new Error("timed out secret-paseo-pw"));
      expect(await port.respondToPermission("a1", "req-1", { behavior: "allow" })).toEqual({
        ok: false,
        reason: "failed",
      });

      // 3. 等待超时且二次 refresh 见请求已消失（无定向回执）-> unconfirmed（绝不猜 allow）
      t.daemonClient.respondToPermissionAndWait.mockRejectedValueOnce(new Error("timed out"));
      let calls = 0;
      h.refresh.mockImplementation(async () => {
        calls += 1;
        h.pendingPermissions = calls === 1 ? [fakePermissionRequest()] : [];
        return { agent: fakeSnapshot(), project: null };
      });
      expect(await port.respondToPermission("a1", "req-1", { behavior: "allow" })).toEqual({
        ok: false,
        reason: "unconfirmed",
      });

      // 4. 等待超时且断线 -> unknown
      t.daemonClient.respondToPermissionAndWait.mockImplementationOnce(async () => {
        t.setState("disconnected");
        throw new Error("disconnected");
      });
      calls = 0;
      h.refresh.mockImplementation(async () => {
        h.pendingPermissions = [fakePermissionRequest()];
        return { agent: fakeSnapshot(), project: null };
      });
      t.setState("connected");
      expect(await port.respondToPermission("a1", "req-1", { behavior: "allow" })).toEqual({
        ok: false,
        reason: "unknown",
      });

      expect(errSpy.mock.calls.flat().join("\n")).not.toContain("secret-paseo-pw");
    } finally {
      errSpy.mockRestore();
    }
  });

  it("旧 daemon 不支持 ownedSubscriptions 时走 handle.respondToPermission，离开 pending 返回 unconfirmed", async () => {
    const t = setupClient("connected", { ownedSubscriptions: false });
    const port = createPaseoPort({ paseoUrl: "ws://x" }, { permissionConfirmDelaysMs: [0, 1] });
    const h = refHandle(t.api, "a1");
    let call = 0;
    h.refresh.mockImplementation(async () => {
      call += 1;
      h.pendingPermissions = call <= 2 ? [fakePermissionRequest()] : [];
      return { agent: fakeSnapshot(), project: null };
    });
    expect(await port.respondToPermission("a1", "req-1", { behavior: "allow" })).toEqual({
      ok: false,
      reason: "unconfirmed",
    });
    expect(t.daemonClient.respondToPermissionAndWait).not.toHaveBeenCalled();
    expect(h.respondToPermission).toHaveBeenCalledOnce();
  });

  it("close() 先调用 api.dispose() 再调用 daemonClient.close()（T22）", async () => {
    const t = setupClient("connected");
    const port = createPaseoPort({ paseoUrl: "ws://x" });
    t.api.dispose.mockImplementationOnce(async () => {
      t.callOrder.push("api.dispose");
      throw new Error("dispose failed");
    });
    await expect(port.close()).rejects.toThrow("dispose failed");
    expect(t.callOrder).toEqual(["api.dispose", "daemonClient.close"]);
  });

  it("listAgents 过滤已归档且 cwd 只留末两级", async () => {
    const { api } = setupClient();
    api.agents.list.mockResolvedValue({
      entries: [
        { agent: fakeSnapshot({ id: "a1", cwd: "/home/u/work/projA" }) },
        { agent: fakeSnapshot({ id: "a2", archivedAt: "2026-01-01" }) },
      ],
      pageInfo: { hasMore: false, nextCursor: null },
    });
    const port = createPaseoPort({ paseoUrl: "ws://x" });
    const agents = await port.listAgents();
    expect(agents.map((a) => a.id)).toEqual(["a1"]);
    expect(agents[0]!.cwdLabel).toBe("work/projA");
  });

  it("timeline read port throws while disconnected", async () => {
    const { api } = setupClient("disconnected");
    const port = createPaseoPort({ paseoUrl: "ws://x" });
    await expect(port.readTimeline("a1", { direction: "tail" })).rejects.toThrow("not connected");
    expect(api.agents.ref).not.toHaveBeenCalled();
  });

  it("refreshAgent 先 refresh，null 表示不存在", async () => {
    const { api } = setupClient();
    const port = createPaseoPort({ paseoUrl: "ws://x" });
    refHandle(api, "a1").refresh.mockResolvedValue(null);
    expect(await port.refreshAgent("a1")).toBeNull();
    refHandle(api, "a2").refresh.mockResolvedValue({
      agent: fakeSnapshot({ id: "a2" }),
      project: null,
    });
    expect((await port.refreshAgent("a2"))?.id).toBe("a2");
  });

  it("send 和 respondToPermission 失败通过 logError 输出并脱敏 paseoPassword", async () => {
    const { api, daemonClient } = setupClient();
    const port = createPaseoPort({ paseoUrl: "ws://x", paseoPassword: "secret-paseo-pw" });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const s = refHandle(api, "s1");
      s.refresh.mockResolvedValue({ agent: fakeSnapshot({ id: "s1" }), project: null });
      s.send.mockRejectedValue(new Error("reject with secret-paseo-pw"));
      await expect(port.send("s1", "hi")).resolves.toEqual({ ok: false, reason: "rejected" });

      const p = refHandle(api, "p1");
      p.refresh.mockImplementation(async () => {
        p.pendingPermissions = [fakePermissionRequest()];
        return { agent: fakeSnapshot({ id: "p1" }), project: null };
      });
      daemonClient.respondToPermissionAndWait.mockRejectedValueOnce(new Error("rpc fail secret-paseo-pw"));
      await expect(port.respondToPermission("p1", "req-1", { behavior: "allow" })).resolves.toEqual({
        ok: false,
        reason: "failed",
      });

      const output = errSpy.mock.calls.flat().join("\n");
      expect(output).toContain('"event":"paseo.send.failed"');
      expect(output).toContain('"event":"paseo.permission.respond.failed"');
      expect(output).not.toContain("secret-paseo-pw");
      expect(output).toContain("[redacted]");
    } finally {
      errSpy.mockRestore();
    }
  });

  it("dispatchSend 与 send 透传稳定 messageId，并在 daemon 返回 agent_request_outcome_unknown 时映射为 unknown", async () => {
    const { api } = setupClient();
    const port = createPaseoPort({ paseoUrl: "ws://x" });

    const h = refHandle(api, "m-agent");
    h.refresh.mockResolvedValue({ agent: fakeSnapshot({ id: "m-agent" }), project: null });
    h.send.mockResolvedValue(undefined);

    await port.dispatchSend("m-agent", "hello", "steer", "msg-stable-1");
    expect(h.send).toHaveBeenLastCalledWith("hello", { activeTurnBehavior: "steer", messageId: "msg-stable-1" });

    await port.send("m-agent", "direct", "interrupt", {
      messageId: "msg-stable-2",
    });
    expect(h.send).toHaveBeenLastCalledWith("direct", { activeTurnBehavior: "interrupt", messageId: "msg-stable-2" });

    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      h.send.mockRejectedValueOnce(new Error("agent_request_outcome_unknown"));
      expect(await port.dispatchSend("m-agent", "hello", "steer", "msg-stable-1")).toEqual({
        ok: false,
        reason: "unknown",
      });

      h.send.mockRejectedValueOnce(new Error("agent_request_key_conflict"));
      expect(await port.dispatchSend("m-agent", "hello", "steer", "msg-stable-1")).toEqual({
        ok: false,
        reason: "unknown",
      });
    } finally {
      errSpy.mockRestore();
    }
  });
});
