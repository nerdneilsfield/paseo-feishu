import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockCreatePaseoClient } = vi.hoisted(() => ({
  mockCreatePaseoClient: vi.fn(),
}));

vi.mock("@getpaseo/client", () => ({
  createPaseoClient: mockCreatePaseoClient,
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

function setupClient(state: "connected" | "disconnected" = "connected") {
  const handles = new Map<string, FakeHandle>();
  const client = {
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
    connect: vi.fn(),
    close: vi.fn(),
    getConnectionState: vi.fn(() =>
      state === "connected" ? { status: "connected" as const } : { status: "disconnected" as const },
    ),
  };
  mockCreatePaseoClient.mockReturnValue(client);
  return { client, handles };
}

function refHandle(client: { agents: { ref: (id: string) => FakeHandle } }, id: string): FakeHandle {
  // ref() 懒创建 handle：先调 ref 拿到它，再配 mock。
  return client.agents.ref(id);
}

beforeEach(() => {
  mockCreatePaseoClient.mockReset();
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

    // 重复 action id 属于非法协议负载，降级为不可映射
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
    expect(fromMeta.planText).toBeDefined();
    expect(fromMeta.planText!.length).toBeLessThanOrEqual(3000);
    expect(fromMeta.planText).toContain("摘录已截断");
    expect(fromMeta.planText).not.toContain("SHOULD_NOT_LEAK");
    expect(fromMeta.actions?.map((a) => a.id)).toEqual(["implement", "implement_resume", "reject"]);

    const fromInput = toPendingPermission(
      "a1",
      fakePermissionRequest({
        kind: "plan",
        actions: undefined,
        input: { plan: "1. Edit file" },
      }),
    );
    expect(fromInput.mappable).toBe(true);
    expect(fromInput.planText).toBe("1. Edit file");
    expect(fromInput.actions?.every((a) => a.synthetic === true)).toBe(true);
  });

  it("mode 支持显式或默认动作；question 按白名单解析 input.questions；other 仅在有 actions 时可映射", () => {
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
    expect(mode.actions).toHaveLength(2);

    const questionOk = toPendingPermission(
      "a1",
      fakePermissionRequest({
        kind: "question",
        actions: undefined,
        input: {
          questions: [
            {
              question: "Deploy target?",
              header: "Target",
              options: [{ label: "Staging" }, { label: "Prod" }],
              multiSelect: false,
            },
          ],
          secretField: "keep-out-of-summary",
        },
      }),
    );
    expect(questionOk.mappable).toBe(true);
    expect(questionOk.questions).toHaveLength(1);
    expect(questionOk.summary).not.toContain("keep-out-of-summary");

    const questionBad = toPendingPermission(
      "a1",
      fakePermissionRequest({ kind: "question", actions: undefined, input: { bad: true } }),
    );
    expect(questionBad.mappable).toBe(false);

    const openCodeV2Question = toPendingPermission(
      "a1",
      fakePermissionRequest({
        provider: "opencode",
        name: "question",
        kind: "question",
        title: "Preferences",
        actions: undefined,
        input: {
          questions: [
            { header: "color", question: "color", options: [{ label: "Blue", value: "blue-id" }], multiSelect: false, allowOther: false },
            { header: "features", question: "features", options: [{ label: "Search", value: "search-id" }], multiSelect: true, allowOther: false },
            { header: "count", question: "count", options: undefined, multiSelect: false, allowOther: false },
            { header: "enabled", question: "enabled", multiSelect: false, allowOther: false },
          ],
        },
      }),
    );
    expect(openCodeV2Question.mappable).toBe(true);
    expect(openCodeV2Question.questions).toHaveLength(4);
    expect(openCodeV2Question.questions?.[2]?.options).toEqual([]);
    expect(openCodeV2Question.questions?.[3]?.options).toEqual([]);

    expect(
      toPendingPermission("a1", fakePermissionRequest({ kind: "other", actions: undefined })).mappable,
    ).toBe(false);
    expect(
      toPendingPermission("a1", fakePermissionRequest({ kind: "other" })).mappable,
    ).toBe(true);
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
  it("未就绪时 isReady false 且 send 返回 not_connected", async () => {
    setupClient("disconnected");
    const port = createPaseoPort({ paseoUrl: "ws://127.0.0.1:6767/ws" });
    expect(port.isReady()).toBe(false);
    expect(await port.send("a1", "hi")).toEqual({ ok: false, reason: "not_connected" });
  });

  it("connect 失败不抛，isReady 保持 false", async () => {
    const { client } = setupClient("disconnected");
    client.connect.mockRejectedValue(new Error("refused"));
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

  it("listAgents 过滤已归档且 cwd 只留末两级", async () => {
    const { client } = setupClient();
    client.agents.list.mockResolvedValue({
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

  it("refreshAgent 先 refresh，null 表示不存在", async () => {
    const { client } = setupClient();
    const port = createPaseoPort({ paseoUrl: "ws://x" });
    refHandle(client, "a1").refresh.mockResolvedValue(null);
    expect(await port.refreshAgent("a1")).toBeNull();
    refHandle(client, "a2").refresh.mockResolvedValue({
      agent: fakeSnapshot({ id: "a2" }),
      project: null,
    });
    expect((await port.refreshAgent("a2"))?.id).toBe("a2");
  });

  it("send：不存在/已归档/unknown 不重试", async () => {
    const { client } = setupClient();
    const port = createPaseoPort({ paseoUrl: "ws://x" });
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      refHandle(client, "missing").refresh.mockResolvedValue(null);
      expect(await port.send("missing", "hi")).toEqual({ ok: false, reason: "not_found" });

      const old = refHandle(client, "old");
      old.refresh.mockResolvedValue({
        agent: fakeSnapshot({ id: "old", archivedAt: "2026-01-01" }),
        project: null,
      });
      expect(await port.send("old", "hi")).toEqual({ ok: false, reason: "archived" });
      expect(old.send).not.toHaveBeenCalled();

      const flaky = refHandle(client, "flaky");
      flaky.refresh.mockResolvedValue({ agent: fakeSnapshot({ id: "flaky" }), project: null });
      flaky.send.mockRejectedValue(new Error("connection timeout"));
      expect(await port.send("flaky", "hi")).toEqual({ ok: false, reason: "unknown" });
      expect(flaky.send).toHaveBeenCalledTimes(1);
    } finally {
      err.mockRestore();
    }
  });

  it("send aborts without calling handle.send when abortIfPendingPermissions is set and refresh shows pending permissions", async () => {
    const { client } = setupClient();
    const port = createPaseoPort({ paseoUrl: "ws://x" });
    const h = refHandle(client, "p-guard");
    h.refresh.mockImplementation(async () => {
      h.pendingPermissions = [fakePermissionRequest({ id: "req-live" })];
      return {
        agent: fakeSnapshot({ id: "p-guard", pendingPermissions: [fakePermissionRequest({ id: "req-live" })] }),
        project: null,
      };
    });
    const guarded = await port.send("p-guard", "queued steer", "steer", {
      abortIfPendingPermissions: true,
    });
    expect(guarded).toEqual({ ok: false, reason: "pending_permission" });
    expect(h.send).not.toHaveBeenCalled();

    // 不带 abortIfPendingPermissions（例如显式打断/用户强制 steer）仍照常发送
    const explicit = await port.send("p-guard", "explicit steer", "steer");
    expect(explicit).toEqual({ ok: true });
    expect(h.send).toHaveBeenCalledTimes(1);
  });

  it("send returns busy without calling handle.send when requireIdle is set and refresh shows running agent", async () => {
    const { client } = setupClient();
    const port = createPaseoPort({ paseoUrl: "ws://x" });
    const h = refHandle(client, "p-busy");
    h.refresh.mockResolvedValue({
      agent: fakeSnapshot({ id: "p-busy", status: "running", activeTurn: { turnId: "t-follow" } }),
      project: null,
    });
    const busy = await port.send("p-busy", "queued msg", "steer", {
      requireIdle: true,
    });
    expect(busy).toEqual({ ok: false, reason: "busy" });
    expect(h.send).not.toHaveBeenCalled();
  });

  it("send 和 respondToPermission 失败通过 logError 输出并脱敏 paseoPassword", async () => {
    const { client } = setupClient();
    const port = createPaseoPort({ paseoUrl: "ws://x", paseoPassword: "secret-paseo-pw" });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const s = refHandle(client, "s1");
      s.refresh.mockResolvedValue({ agent: fakeSnapshot({ id: "s1" }), project: null });
      s.send.mockRejectedValue(new Error("reject with secret-paseo-pw"));
      await expect(port.send("s1", "hi")).resolves.toEqual({ ok: false, reason: "rejected" });

      const p = refHandle(client, "p1");
      p.refresh.mockImplementation(async () => {
        p.pendingPermissions = [fakePermissionRequest()];
        return { agent: fakeSnapshot({ id: "p1" }), project: null };
      });
      p.respondToPermission.mockRejectedValue(new Error("rpc fail secret-paseo-pw"));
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

  it("respondToPermission：不在 pending 返回 not_pending，透传完整 AgentPermissionResponse（含 selectedActionId 与 updatedInput）", async () => {
    const { client } = setupClient();
    const port = createPaseoPort({ paseoUrl: "ws://x" }, { permissionConfirmDelaysMs: [0, 1, 1] });
    const h = refHandle(client, "a1");
    let refreshes = 0;
    h.refresh.mockImplementation(async () => {
      refreshes += 1;
      h.pendingPermissions = refreshes < 3 ? [fakePermissionRequest()] : [];
      return { agent: fakeSnapshot(), project: null };
    });
    expect(await port.respondToPermission("a1", "nope", { behavior: "allow" })).toEqual({
      ok: false,
      reason: "not_pending",
    });
    expect(h.respondToPermission).not.toHaveBeenCalled();

    const response = { behavior: "deny" as const, selectedActionId: "a-deny", message: "Denied by user" };
    expect(await port.respondToPermission("a1", "req-1", response)).toEqual({ ok: true });
    expect(h.respondToPermission).toHaveBeenCalledWith({
      requestId: "req-1",
      response,
    });

    refreshes = 0;
    const answerResp = {
      behavior: "allow" as const,
      updatedInput: { answers: { Target: "Staging" } },
    };
    expect(await port.respondToPermission("a1", "req-1", answerResp)).toEqual({ ok: true });
    expect(h.respondToPermission).toHaveBeenLastCalledWith({
      requestId: "req-1",
      response: answerResp,
    });
  });

  it("异步 provider 首次 refresh 仍在 pending 时通过短退避重试确认成功；始终未离开才报 failed", async () => {
    const { client } = setupClient();
    const port = createPaseoPort({ paseoUrl: "ws://x" }, { permissionConfirmDelaysMs: [0, 1, 1, 1] });
    const h = refHandle(client, "a1");
    const req = fakePermissionRequest();
    let call = 0;
    // 第 1 次（提交前）在 pending；第 2、3 次（提交后头两次）仍在 pending；第 4 次才离开 pending
    h.refresh.mockImplementation(async () => {
      call += 1;
      h.pendingPermissions = call <= 3 ? [req] : [];
      return { agent: fakeSnapshot(), project: null };
    });
    await expect(port.respondToPermission("a1", "req-1", { behavior: "allow" })).resolves.toEqual({
      ok: true,
    });
    expect(h.refresh).toHaveBeenCalledTimes(4);

    // 若全部重试后仍在 pending，才判 failed
    h.refresh.mockImplementation(async () => {
      h.pendingPermissions = [req];
      return { agent: fakeSnapshot(), project: null };
    });
    h.refresh.mockClear();
    expect(await port.respondToPermission("a1", "req-1", { behavior: "allow" })).toEqual({
      ok: false,
      reason: "failed",
    });
    expect(h.refresh).toHaveBeenCalledTimes(5);
  });


});


describe("timeline read port", () => {
  it("does not enqueue a read while disconnected", async () => {
    const { client } = setupClient("disconnected");
    const port = createPaseoPort({ paseoUrl: "ws://x" });
    await expect(port.readTimeline("a1", { direction: "tail" })).rejects.toThrow("not connected");
    expect(client.agents.ref).not.toHaveBeenCalled();
  });
});
