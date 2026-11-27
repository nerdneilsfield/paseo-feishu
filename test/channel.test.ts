import { beforeEach, describe, expect, test, vi } from "vitest";

const mocks = vi.hoisted(() => {
  return { createLarkChannel: vi.fn() };
});

vi.mock("@larksuite/channel", () => ({
  createLarkChannel: mocks.createLarkChannel,
}));

import { createFeishuChannel } from "../server/channel.js";
import type { SessionController } from "../server/contracts.js";

const OWNER = "ou_owner";
const OTHER = "ou_stranger";

interface FakeSdk {
  handlers: Record<string, (...args: Array<any>) => unknown>;
  unsubs: Array<() => void>;
  sent: Array<{ to: string; input: unknown }>;
  updated: Array<{ messageId: string; card: unknown }>;
  connectCalls: number;
  disconnectCalls: number;
  botIdentity?: { openId: string };
  options: unknown;
  on: (name: string, handler: (...args: Array<any>) => unknown) => () => void;
  onRawEvent: (name: string, handler: (...args: Array<any>) => unknown) => () => void;
  send: (to: string, input: unknown) => Promise<{ messageId: string }>;
  updateCard: (messageId: string, card: unknown) => Promise<void>;
  connect: () => Promise<void>;
  disconnect: () => Promise<void>;
}

function makeFakeSdk(): FakeSdk {
  const fake: FakeSdk = {
    handlers: {},
    unsubs: [],
    sent: [],
    updated: [],
    connectCalls: 0,
    disconnectCalls: 0,
    botIdentity: { openId: "ou_bot" },
    options: undefined,
    on: (name, handler) => {
      fake.handlers[name] = handler;
      const unsub = vi.fn();
      fake.unsubs.push(unsub);
      return unsub;
    },
    onRawEvent: (name, handler) => fake.on(`raw:${name}`, handler),
    send: async (to: string, input: unknown) => {
      fake.sent.push({ to, input });
      return { messageId: "om_new" };
    },
    updateCard: async (messageId: string, card: unknown) => {
      fake.updated.push({ messageId, card });
    },
    connect: async () => {
      fake.connectCalls += 1;
    },
    disconnect: async () => {
      fake.disconnectCalls += 1;
    },
  };
  return fake;
}

function makeSession(over: Partial<SessionController> = {}): SessionController {
  return {
    handleText: vi.fn().mockResolvedValue(undefined),
    handleCardAction: vi.fn().mockResolvedValue({ toast: { type: "success", content: "ok" } }),
    onTurnStarted: vi.fn(),
    onTurnEnded: vi.fn(),
    onPermissionRequested: vi.fn(),
    onPermissionResolved: vi.fn(),
    onAgentArchived: vi.fn(),
    currentScope: () => null,
    idle: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    ...over,
  };
}

function textMsg(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    messageId: "om_1",
    chatId: "oc_dm",
    chatType: "p2p",
    senderId: OWNER,
    content: "hello",
    rawContentType: "text",
    senderIsBot: false,
    ...over,
  };
}

function cardEvt(
  value: unknown,
  operatorOpenId = OWNER,
  formValue?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    messageId: "om_card",
    chatId: "oc_dm",
    operator: { openId: operatorOpenId },
    action: { value, tag: "button", ...(formValue !== undefined ? { formValue } : {}) },
  };
}

const VALID_SELECT = { action: "select_agent", agentId: "a1", pickerRevision: 3 };

beforeEach(() => {
  mocks.createLarkChannel.mockReset();
  mocks.createLarkChannel.mockImplementation((options: unknown) => {
    const fake = makeFakeSdk();
    fake.options = options;
    return fake;
  });
});

function setup() {
  const feishu = createFeishuChannel({
    feishuAppId: "app",
    feishuAppSecret: "secret",
    ownerOpenId: OWNER,
  });
  const fake = mocks.createLarkChannel.mock.results[0]?.value as FakeSdk;
  return { feishu, fake };
}

describe("建通道配置", () => {
  test("transport/policty/safety 按设计显式设置，不开 mergeWhileBusy", () => {
    setup();
    const opts = mocks.createLarkChannel.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(opts["transport"]).toBe("websocket");
    expect(opts["policy"]).toMatchObject({ dmMode: "allowlist", dmAllowlist: [OWNER] });
    const safety = opts["safety"] as { chatQueue: Record<string, unknown> };
    // cardActions: separate —— 卡片点击不能排在一个卡住的 message handler 后面。
    expect(safety.chatQueue).toMatchObject({ enabled: true, cardActions: "separate" });
    expect(safety.chatQueue["mergeWhileBusy"]).not.toBe(true);
    // 没有 REST 超时时，一个卡住的飞书 API 会把私聊永久挂住。
    expect(opts["httpTimeoutMs"]).toBe(20_000);
  });
});

describe("domain", () => {
  test("未设置时不传 domain，设置后原样传给 SDK", () => {
    mocks.createLarkChannel.mockClear();
    createFeishuChannel({ feishuAppId: "a", feishuAppSecret: "s", ownerOpenId: OWNER });
    createFeishuChannel({
      feishuAppId: "a",
      feishuAppSecret: "s",
      feishuDomain: "https://open.larksuite.com",
      ownerOpenId: OWNER,
    });
    const calls = mocks.createLarkChannel.mock.calls.map((c) => c[0] as Record<string, unknown>);
    expect("domain" in (calls[0] ?? {})).toBe(false);
    expect(calls[1]?.["domain"]).toBe("https://open.larksuite.com");
  });
});

describe("port 发送", () => {
  test("sendCard 返回新 messageId，updateCard 透传", async () => {
    const { feishu, fake } = setup();
    const id = await feishu.port.sendCard("oc_dm", { schema: "2.0" });
    expect(id).toBe("om_new");
    await feishu.port.updateCard("om_old", { schema: "2.0" });
    expect(fake.updated).toHaveLength(1);
    expect(fake.updated[0]?.messageId).toBe("om_old");
    await feishu.port.sendText("oc_dm", "hi");
    expect(fake.sent[1]?.input).toEqual({ text: "hi" });
  });
});

describe("message 监听", () => {
  test("SDK 拒绝和原始事件有诊断记录，消息正文不进日志", async () => {
    const info = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const { feishu, fake } = setup();
      const session = makeSession();
      await feishu.start(session);
      fake.handlers["reject"]?.({ messageId: "om_rejected", chatId: "oc_dm", senderId: OTHER, reason: "sender_not_allowed" });
      fake.handlers["raw:im.message.receive_v1"]?.({ message: { message_id: "om_rejected", message_type: "text", content: "PRIVATE_MESSAGE" } });
      const output = info.mock.calls.flat().join("\n");
      expect(output).toContain('"event":"feishu.policy.rejected"');
      expect(output).toContain('"reason":"sender_not_allowed"');
      expect(output).toContain('"event":"feishu.event.observed"');
      expect(output).toContain("om_rejected");
      expect(output).not.toContain("PRIVATE_MESSAGE");
      expect(session.handleText).not.toHaveBeenCalled();
      await feishu.stop();
    } finally {
      info.mockRestore();
    }
  });

  test("sender_not_allowed 拒绝日志包含按应用区分 open_id 与 PASEO_FEISHU_OWNER_OPEN_ID 提示", async () => {
    const info = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const { feishu, fake } = setup();
      const session = makeSession();
      await feishu.start(session);
      fake.handlers["reject"]?.({ messageId: "om_r1", chatId: "oc_dm", senderId: OTHER, reason: "sender_not_allowed" });
      await fake.handlers["message"]?.(textMsg({ messageId: "om_r2", senderId: OTHER }));
      await fake.handlers["cardAction"]?.(cardEvt(VALID_SELECT, OTHER));
      const lines = info.mock.calls
        .flat()
        .filter((l): l is string => typeof l === "string" && l.includes("sender_not_allowed"));
      expect(lines).toHaveLength(3);
      for (const line of lines) {
        expect(line).toContain("PASEO_FEISHU_OWNER_OPEN_ID");
        expect(line).toContain("app");
      }
      await feishu.stop();
    } finally {
      info.mockRestore();
    }
  });

  test("发送错误保留诊断字段并脱敏凭证、正文和请求对象", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const info = vi.spyOn(console, "log").mockImplementation(() => {});
    const body = "PRIVATE_MESSAGE";
    const err = Object.assign(new Error(`cannot send ${body}: secret Bearer token123`), {
      code: "permission_denied",
      response: {
        status: 403,
        data: { code: 99991672, msg: "missing scope" },
        headers: { "x-tt-logid": "request-123", authorization: "HEADER_SECRET" },
        config: { data: body },
      },
    });
    try {
      const { feishu, fake } = setup();
      fake.send = vi.fn().mockRejectedValue(err);
      await expect(feishu.port.sendText("oc_dm", body)).rejects.toBe(err);
      const output = errorLog.mock.calls.flat().join("\n");
      expect(output).toContain('"event":"feishu.send.failed"');
      expect(output).toContain('"errorType":"Error"');
      expect(output).toContain('"errorCode":"permission_denied"');
      expect(output).toContain('"apiCode":99991672');
      expect(output).toContain('"httpStatus":403');
      expect(output).toContain("request-123");
      expect(output).not.toContain("missing scope");
      expect(output).not.toContain(body);
      expect(output).not.toContain("secret");
      expect(output).not.toContain("token123");
      expect(output).not.toContain("HEADER_SECRET");
      expect(info.mock.calls.flat().join("\n")).not.toContain("feishu.send.succeeded");
    } finally {
      errorLog.mockRestore();
      info.mockRestore();
    }
  });

  test("文字含引号与卡片含假 token 时，400 回显不泄露 token", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { feishu, fake } = setup();

      const textWithQuotes = 'quote "hello"\nghp_textToken123456';
      const escapedText = JSON.stringify(textWithQuotes);
      const errText = Object.assign(new Error(`HTTP 400 echo: ${escapedText}`), {
        response: {
          status: 400,
          data: { code: 230001, msg: `invalid text: ${escapedText}` },
          headers: { "x-tt-logid": "req-text-400" },
        },
      });
      fake.send = vi.fn().mockRejectedValueOnce(errText);
      await expect(feishu.port.sendText("oc_dm", textWithQuotes)).rejects.toBe(errText);

      const cardSend = {
        schema: "2.0" as const,
        body: { elements: [{ tag: "markdown" as const, content: "pat ghp_cardSendToken789" }] },
      };
      const escapedCardSend = JSON.stringify(cardSend);
      const errCardSend = Object.assign(new Error(`HTTP 400 card echo: ${escapedCardSend}`), {
        response: {
          status: 400,
          data: { code: 230002, msg: `invalid card: ${escapedCardSend}` },
          headers: { "x-tt-logid": "req-card-400" },
        },
      });
      fake.send = vi.fn().mockRejectedValueOnce(errCardSend);
      await expect(feishu.port.sendCard("oc_dm", cardSend)).rejects.toBe(errCardSend);

      const cardUpdate = {
        schema: "2.0" as const,
        body: { elements: [{ tag: "markdown" as const, content: "pat ghp_cardUpdateToken456" }] },
      };
      const escapedCardUpdate = JSON.stringify(cardUpdate);
      const errCardUpdate = Object.assign(new Error(`HTTP 400 update echo: ${escapedCardUpdate}`), {
        response: {
          status: 400,
          data: { code: 230003, msg: `invalid update: ${escapedCardUpdate}` },
          headers: { "x-tt-logid": "req-upd-400" },
        },
      });
      fake.updateCard = vi.fn().mockRejectedValueOnce(errCardUpdate);
      await expect(feishu.port.updateCard("om_target", cardUpdate)).rejects.toBe(errCardUpdate);

      const output = errorLog.mock.calls.flat().join("\n");
      expect(output).toContain('"event":"feishu.send.failed"');
      expect(output).toContain('"event":"feishu.card.update.failed"');
      expect(output).toContain('"httpStatus":400');
      expect(output).toContain('"apiCode":230001');
      expect(output).toContain('"apiCode":230002');
      expect(output).toContain('"apiCode":230003');
      expect(output).toContain('"requestId":"req-text-400"');
      expect(output).toContain('"requestId":"req-card-400"');
      expect(output).toContain('"requestId":"req-upd-400"');
      expect(output).not.toContain("ghp_textToken123456");
      expect(output).not.toContain("ghp_cardSendToken789");
      expect(output).not.toContain("ghp_cardUpdateToken456");
      expect(output).not.toContain("quote");
    } finally {
      errorLog.mockRestore();
    }
  });

  test("合法私聊文本转交给 session", async () => {
    const { feishu, fake } = setup();
    const session = makeSession();
    await feishu.start(session);
    await fake.handlers["message"]?.(textMsg());
    await new Promise((r) => setTimeout(r, 0));
    expect(session.handleText).toHaveBeenCalledTimes(1);
    expect(session.handleText).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: "om_1", text: "hello" }),
    );
    await feishu.stop();
  });

  test.each([
    ["富文本 post", textMsg({ rawContentType: "post", content: "富文本内容" })],
    ["非授权用户", textMsg({ senderId: OTHER })],
    ["非 p2p", textMsg({ chatType: "group" })],
    ["非 text/post", textMsg({ rawContentType: "image" })],
    ["机器人自身", textMsg({ senderIsBot: true })],
    ["senderId 等于 bot 自身", textMsg({ senderId: "ou_bot" })],
  ])("%s 消息处理行为", async (label, msg) => {
    const { feishu, fake } = setup();
    const session = makeSession();
    await feishu.start(session);
    await fake.handlers["message"]?.(msg);
    await new Promise((r) => setTimeout(r, 0));
    if (label === "富文本 post") {
      expect(session.handleText).toHaveBeenCalledWith(expect.objectContaining({ text: "富文本内容" }));
    } else {
      expect(session.handleText).not.toHaveBeenCalled();
    }
    await feishu.stop();
  });
});

describe("cardAction 监听", () => {
  test.each([
    { action: "navigate", destination: "history" },
    { action: "history_page", latest: false },
    { action: "history_page", latest: true },
  ])("parses local navigation values: %j", async (action) => {
    const { feishu, fake } = setup();
    const session = makeSession();
    await feishu.start(session);
    await fake.handlers["cardAction"]?.(cardEvt(action));
    expect(session.handleCardAction).toHaveBeenCalledWith(expect.objectContaining({ action }));
    expect(session.handleText).not.toHaveBeenCalled();
    await feishu.stop();
  });

  test.each([
    { action: "permission_action", t: "0123456789abcdef" },
    { action: "question_option", t: "fedcba9876543210" },
    { action: "question_dismiss", t: "0011223344556677" },
  ])("parses short-token callback action %j", async (action) => {
    const { feishu, fake } = setup();
    const session = makeSession();
    await feishu.start(session);
    await fake.handlers["cardAction"]?.(cardEvt(action));
    expect(session.handleCardAction).toHaveBeenCalledWith(expect.objectContaining({ action }));
    await feishu.stop();
  });

  test("forwards formValue on question_submit card action", async () => {
    const { feishu, fake } = setup();
    const session = makeSession();
    await feishu.start(session);
    const formValue = { q0_sel: ["0", "1"], q0_txt: "custom" };
    await fake.handlers["cardAction"]?.(
      cardEvt({ t: "abcdef0123456789", action: "question_submit" }, OWNER, formValue),
    );
    expect(session.handleCardAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: { action: "question_submit", t: "abcdef0123456789" },
        formValue,
      }),
    );
    await feishu.stop();
  });

  test("rejects malformed short tokens for permission/question actions", async () => {
    const { feishu, fake } = setup();
    const session = makeSession();
    await feishu.start(session);
    for (const bad of [
      { action: "permission_action", t: "short" },
      { action: "question_submit", t: "0123456789ABCDEF" },
      { action: "question_option", t: "0123456789abcdeg" },
      { action: "question_dismiss" },
    ]) {
      const res = (await fake.handlers["cardAction"]?.(cardEvt(bad))) as {
        toast: { type: string };
      };
      expect(res.toast.type).toBe("error");
    }
    expect(session.handleCardAction).not.toHaveBeenCalled();
    await feishu.stop();
  });

  test("合法点击返回 session 的 toast", async () => {
    const { feishu, fake } = setup();
    const session = makeSession({
      handleCardAction: vi
        .fn()
        .mockResolvedValue({ toast: { type: "success", content: "已绑定" } }),
    });
    await feishu.start(session);
    const res = await fake.handlers["cardAction"]?.(cardEvt(VALID_SELECT));
    expect(res).toEqual({ toast: { type: "success", content: "已绑定" } });
    expect(session.handleCardAction).toHaveBeenCalledWith(
      expect.objectContaining({ action: VALID_SELECT }),
    );
    await feishu.stop();
  });

  test("非法/旧格式 value 一律拒绝且不调用 session、不泄露信息", async () => {
    const { feishu, fake } = setup();
    const session = makeSession();
    await feishu.start(session);
    for (const bad of [
      "not-json{{{",
      42,
      null,
      { action: "select_agent" },
      { action: "nope", pickerRevision: 1 },
      { action: "approve_permission", agentId: "a", requestId: "req-1" },
      { action: "deny_permission", agentId: "a", requestId: "req-1" },
      { action: "page_agents", page: "x", pickerRevision: 1 },
    ]) {
      const res = (await fake.handlers["cardAction"]?.(cardEvt(bad))) as {
        toast: { type: string; content: string };
      };
      expect(res.toast.type).toBe("error");
      expect(JSON.stringify(res)).not.toContain("a1");
    }
    expect(session.handleCardAction).not.toHaveBeenCalled();
    await feishu.stop();
  });

  test("未授权 operator 返回通用拒绝且不调用 session", async () => {
    const { feishu, fake } = setup();
    const session = makeSession();
    await feishu.start(session);
    const res = (await fake.handlers["cardAction"]?.(cardEvt(VALID_SELECT, OTHER))) as {
      toast: { content: string };
    };
    expect(session.handleCardAction).not.toHaveBeenCalled();
    expect(res.toast.content).not.toContain(OWNER);
    await feishu.stop();
  });

  test("2.5 秒超时返回 loading，后台继续且 rejection 不泄漏", async () => {
    vi.useFakeTimers();
    try {
      const { feishu, fake } = setup();
      let resolveLater!: (v: { toast: { type: string; content: string } }) => void;
      const pending = new Promise<{ toast: { type: string; content: string } }>((r) => {
        resolveLater = r;
      });
      const session = makeSession({ handleCardAction: vi.fn().mockReturnValue(pending) });
      await feishu.start(session);
      const promise = fake.handlers["cardAction"]?.(cardEvt(VALID_SELECT)) as Promise<unknown>;
      const settled: Array<unknown> = [];
      void promise.then((v) => settled.push(v));
      await vi.advanceTimersByTimeAsync(2600);
      expect(settled).toHaveLength(1);
      expect(settled[0]).toEqual({ toast: { type: "loading", content: "正在处理…" } });
      // 后台继续完成：先 resolve 再让 race 清掉 timer，不抛。
      resolveLater({ toast: { type: "success", content: "done" } });
      await vi.advanceTimersByTimeAsync(0);
      await feishu.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  test("session 抛错时返回失败 toast 而不是把 rejection 抛给 SDK", async () => {
    const { feishu, fake } = setup();
    const session = makeSession({
      handleCardAction: vi.fn().mockRejectedValue(new Error("boom")),
    });
    await feishu.start(session);
    const res = (await fake.handlers["cardAction"]?.(cardEvt(VALID_SELECT))) as {
      toast: { type: string };
    };
    expect(res.toast.type).toBe("error");
    await feishu.stop();
  });
});

describe("stop 幂等", () => {
  test("重复 stop 不报错", async () => {
    const { feishu, fake } = setup();
    const session = makeSession();
    await feishu.start(session);
    await feishu.stop();
    await feishu.stop();
    expect(fake.disconnectCalls).toBeGreaterThanOrEqual(2);
  });

  test("未 start 直接 stop 不报错", async () => {
    const { feishu } = setup();
    await expect(feishu.stop()).resolves.toBeUndefined();
  });
});
