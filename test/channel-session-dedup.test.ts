import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LarkChannel } from "@larksuite/channel";
import type { AgentPermissionResponse } from "@getpaseo/protocol/agent-types";
import { createCardBuilders } from "../server/cards.js";
import { createFeishuChannel } from "../server/channel.js";
import { createSession } from "../server/session.js";
import { createFileStore } from "../server/store.js";
import { fakeShell } from "./fake-shell.js";
import type {
  AgentSummary,
  FeishuCard,
  PaseoPort,
  PendingPermission,
  SendOptions,
  SendResult,
  TimelineEvent,
  TimelinePage,
  WorkspaceSummary,
} from "../server/contracts.js";

const OWNER = "ou_owner";
const CHAT = "oc_dm";

interface CardBtnInfo {
  label: string;
  value: Record<string, unknown>;
}

function extractButtons(card: FeishuCard): CardBtnInfo[] {
  const out: CardBtnInfo[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (!node || typeof node !== "object") return;
    const obj = node as Record<string, unknown>;
    if (obj["tag"] === "button") {
      const behaviors = obj["behaviors"] as Array<{ type?: string; value?: Record<string, unknown> }> | undefined;
      const value = behaviors?.find((b) => b.type === "callback")?.value;
      const textObj = obj["text"] as { content?: string } | undefined;
      if (value) out.push({ label: textObj?.content ?? "", value });
    }
    if (obj["elements"]) walk(obj["elements"]);
    if (obj["columns"]) walk(obj["columns"]);
  };
  walk((card as { body?: { elements?: unknown } }).body?.elements);
  return out;
}

class HarnessPaseo implements PaseoPort {
  ready = true;
  pendings = new Map<string, PendingPermission[]>();
  responds: Array<{ agentId: string; requestId: string; response: AgentPermissionResponse }> = [];
  respondResult: { ok: true } | { ok: false; reason: "not_pending" | "not_connected" | "failed" } = {
    ok: true,
  };
  respondError: Error | null = null;
  agent: AgentSummary = {
    id: "a1",
    title: "Codex",
    provider: "codex",
    cwdLabel: "proj",
    status: "idle",
    archived: false,
    lastActivityAt: 100,
    pendingCount: 0,
    workspaceId: "w1",
  };

  isReady(): boolean {
    return this.ready;
  }
  onConnectionState(listener: (connected: boolean) => void): () => void {
    listener(this.ready);
    return () => {};
  }
  async readStatus() {
    return {
      daemon: null,
      daemonError: null,
      host: {
        hostname: "h",
        platform: "linux",
        cpuCount: 1,
        loadAvg: [0, 0, 0] as [number, number, number],
        totalMemBytes: 1,
        freeMemBytes: 1,
        uptimeSec: 1,
      },
      paseoConnected: this.ready,
      pluginRssBytes: 1,
    };
  }
  async listAgents(): Promise<AgentSummary[]> {
    return [this.agent];
  }
  async listWorkspaces(): Promise<WorkspaceSummary[]> {
    return [{ id: "w1", name: "w1", projectName: "", agents: [this.agent], directory: "/tmp" }];
  }
  subscribeTimeline(_agentId: string, _cb: (e: TimelineEvent) => void) {
    return Object.assign(() => {}, {
      ready: Promise.resolve(),
      subscriptionId: null,
      release: async () => {},
    });
  }
  async readTimeline(): Promise<TimelinePage> {
    return {
      requestId: "r",
      agentId: "a1",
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
    };
  }
  async refreshAgent(_agentId: string): Promise<AgentSummary | null> {
    return this.agent;
  }
  async precheckAgent() {
    if (!this.ready) return { ok: false as const, reason: "not_connected" as const };
    return { ok: true as const };
  }
  async dispatchSend(): Promise<SendResult> {
    if (!this.ready) return { ok: false, reason: "not_connected" };
    return { ok: true };
  }
  async send(
    _agentId: string,
    _text: string,
    _behavior?: string,
    _options?: SendOptions,
  ): Promise<SendResult> {
    return { ok: true };
  }
  async respondToPermission(
    agentId: string,
    requestId: string,
    response: AgentPermissionResponse,
  ): Promise<{ ok: true } | { ok: false; reason: "not_pending" | "not_connected" | "failed" }> {
    this.responds.push({ agentId, requestId, response });
    if (this.respondError) throw this.respondError;
    return this.respondResult;
  }
  async close(): Promise<void> {}
}

let msgSeq = 0;

describe("channel + session real @larksuite/channel 12h dedup integration (#5, #7)", () => {
  let larkInstance: LarkChannel | null = null;
  let sentCards: Array<{ messageId: string; card: FeishuCard }> = [];
  let updatedCards: Array<{ messageId: string; card: FeishuCard }> = [];
  let sentTexts: Array<{ to: string; text: string }> = [];
  let failNextUpdateError: Error | null = null;
  let nextUpdateGate: (() => Promise<void>) | null = null;

  beforeEach(() => {
    larkInstance = null;
    sentCards = [];
    updatedCards = [];
    sentTexts = [];
    failNextUpdateError = null;
    nextUpdateGate = null;

    vi.spyOn(LarkChannel.prototype, "fetchBotIdentity" as never).mockResolvedValue({
      openId: "ou_bot",
      name: "TestBot",
    } as never);
    vi.spyOn(LarkChannel.prototype, "connectWebSocket" as never).mockImplementation(async function (
      this: LarkChannel,
    ) {
      larkInstance = this;
    } as never);
    vi.spyOn(LarkChannel.prototype, "send").mockImplementation(async (to: string, input: unknown) => {
      const id = `om_dedup_${++msgSeq}_${Date.now()}`;
      const body = input as { text?: string; card?: FeishuCard };
      if (body.text !== undefined) sentTexts.push({ to, text: body.text });
      if (body.card !== undefined) sentCards.push({ messageId: id, card: body.card });
      return { messageId: id } as never;
    });
    vi.spyOn(LarkChannel.prototype, "updateCard").mockImplementation(
      async (messageId: string, card: unknown) => {
        if (nextUpdateGate) {
          const gate = nextUpdateGate;
          nextUpdateGate = null;
          await gate();
        }
        if (failNextUpdateError) {
          const err = failNextUpdateError;
          failNextUpdateError = null;
          throw err;
        }
        updatedCards.push({ messageId, card: card as FeishuCard });
      },
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function setupStack(opts: { cardWriteTimeoutMs?: number; extraAgents?: AgentSummary[] } = {}) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-dedup-"));
    const storePath = path.join(dir, "state.json");
    const store = createFileStore(storePath);
    const initial = await store.load();
    initial.binding = {
      chatId: CHAT,
      openId: OWNER,
      agentId: "a1",
      bindingRevision: 1,
      pickerMessageId: null,
      pickerRevision: 1,
      pickerWorkspaceId: null,
    };
    await store.save(initial);

    const paseo = new HarnessPaseo();
    if (opts.extraAgents?.length) {
      const extra = opts.extraAgents;
      const origListWorkspaces = paseo.listWorkspaces.bind(paseo);
      paseo.listWorkspaces = async () => {
        const ws = await origListWorkspaces();
        return [{ ...ws[0]!, agents: [paseo.agent, ...extra] }];
      };
      paseo.refreshAgent = async (id: string) =>
        id === paseo.agent.id ? paseo.agent : (extra.find((a) => a.id === id) ?? null);
    }
    const feishuChannel = createFeishuChannel({
      feishuAppId: "cli_test",
      feishuAppSecret: "sec_test",
      ownerOpenId: OWNER,
    });
    const session = await createSession({
      ownerOpenId: OWNER,
      store,
      paseo,
      feishu: feishuChannel.port,
      cards: createCardBuilders(),
      shell: fakeShell(),
      defaultCwd: "/tmp",
      shellPollMs: 5,
      idleFlushDelayMs: 50,
      ...(opts.cardWriteTimeoutMs !== undefined ? { cardWriteTimeoutMs: opts.cardWriteTimeoutMs } : {}),
    });
    await feishuChannel.start(session);
    if (!larkInstance) throw new Error("LarkChannel instance not captured");
    const dispatcher = larkInstance as unknown as {
      dispatchToHandlers(eventType: string, raw: unknown): Promise<unknown>;
    };

    const clickCard = async (
      messageId: string,
      value: Record<string, unknown>,
      formValue?: Record<string, unknown>,
    ) => {
      return dispatcher.dispatchToHandlers("card.action.trigger", {
        context: { open_message_id: messageId, open_chat_id: CHAT },
        operator: { open_id: OWNER },
        action: {
          tag: "button",
          value,
          ...(formValue !== undefined ? { form_value: formValue } : {}),
        },
      });
    };

    return {
      paseo,
      session,
      feishuChannel,
      clickCard,
      cleanup: async () => {
        await feishuChannel.stop();
        await session.close();
      },
    };
  }

  function permBtnValue(card: FeishuCard, label: string): Record<string, unknown> {
    const btn = extractButtons(card).find((b) => b.label === label);
    if (!btn) throw new Error(`missing button ${label}`);
    return btn.value;
  }

  it("failed respondToPermission rotates tokens and updates card so retry passes real @larksuite/channel 12h dedup", async () => {
    const h = await setupStack();
    try {
      const req: PendingPermission = {
        requestId: "req-retry-fail",
        agentId: "a1",
        kind: "tool",
        title: "Run tests",
        summary: "npm test",
        actions: [
          { id: "allow", label: "允许本次", behavior: "allow", variant: "primary", synthetic: true },
          { id: "deny", label: "拒绝", behavior: "deny", synthetic: true },
        ],
        mappable: true,
      };
      h.paseo.pendings.set("a1", [req]);
      await h.session.idle();
      h.session.onPermissionRequested("a1", "Codex", req);
      await h.session.idle();
      await vi.waitFor(() => expect(sentCards).toHaveLength(1));
      const cardMsgId = sentCards[0]!.messageId;
      const firstAllowVal = permBtnValue(sentCards[0]!.card, "允许本次");

      // 首次提交失败（例如 daemon 暂时拒答/刷新未出 pending）
      h.paseo.respondResult = { ok: false, reason: "failed" };
      const firstRes = await h.clickCard(cardMsgId, firstAllowVal);
      expect(firstRes).toMatchObject({ toast: { type: "loading" } });
      await vi.waitFor(() => expect(h.paseo.responds).toHaveLength(1));

      // 必须轮换 token 并更新卡片，否则 @larksuite/channel 12 小时 dedup 会静默吞掉重击
      await vi.waitFor(() => expect(updatedCards).toHaveLength(1));
      const rotatedVal = permBtnValue(updatedCards[0]!.card, "允许本次");
      expect(rotatedVal["t"]).not.toBe(firstAllowVal["t"]);

      // 用旧 token 再次点击会被 @larksuite/channel 真实 12h dedup 吞掉（返回 undefined）
      h.paseo.respondResult = { ok: true };
      const droppedBySdk = await h.clickCard(cardMsgId, firstAllowVal);
      expect(droppedBySdk).toBeUndefined();
      expect(h.paseo.responds).toHaveLength(1);

      // 用更新后卡片上的新 token 重试，真实穿透 SDK dedup 并成功提交
      const retryRes = await h.clickCard(cardMsgId, rotatedVal);
      expect(retryRes).toMatchObject({ toast: { type: "loading" } });
      await vi.waitFor(() => expect(h.paseo.responds).toHaveLength(2));
      await vi.waitFor(() => expect(updatedCards).toHaveLength(2));
      expect(JSON.stringify(updatedCards[1]!.card)).toContain("已允许");
    } finally {
      await h.cleanup();
    }
  });

  it("thrown respondToPermission rotates tokens so retry passes real @larksuite/channel 12h dedup", async () => {
    const h = await setupStack();
    try {
      const req: PendingPermission = {
        requestId: "req-retry-throw",
        agentId: "a1",
        kind: "tool",
        title: "Run tests",
        summary: "npm test",
        actions: [
          { id: "allow", label: "允许本次", behavior: "allow", variant: "primary", synthetic: true },
          { id: "deny", label: "拒绝", behavior: "deny", synthetic: true },
        ],
        mappable: true,
      };
      await h.session.idle();
      h.session.onPermissionRequested("a1", "Codex", req);
      await h.session.idle();
      await vi.waitFor(() => expect(sentCards).toHaveLength(1));
      const cardMsgId = sentCards[0]!.messageId;
      const firstAllowVal = permBtnValue(sentCards[0]!.card, "允许本次");

      h.paseo.respondError = new Error("rpc timeout");
      await h.clickCard(cardMsgId, firstAllowVal);
      await vi.waitFor(() => expect(updatedCards).toHaveLength(1));
      const rotatedVal = permBtnValue(updatedCards[0]!.card, "允许本次");
      expect(rotatedVal["t"]).not.toBe(firstAllowVal["t"]);

      h.paseo.respondError = null;
      const retryRes = await h.clickCard(cardMsgId, rotatedVal);
      expect(retryRes).toMatchObject({ toast: { type: "loading" } });
      await vi.waitFor(() => expect(h.paseo.responds).toHaveLength(2));
    } finally {
      await h.cleanup();
    }
  });

  it("offline Paseo rejection rotates tokens and updates card so retry after reconnect passes real @larksuite/channel 12h dedup", async () => {
    const h = await setupStack();
    try {
      const req: PendingPermission = {
        requestId: "req-retry-offline",
        agentId: "a1",
        kind: "tool",
        title: "Run tests",
        summary: "npm test",
        actions: [
          { id: "allow", label: "允许本次", behavior: "allow", variant: "primary", synthetic: true },
          { id: "deny", label: "拒绝", behavior: "deny", synthetic: true },
        ],
        mappable: true,
      };
      await h.session.idle();
      h.session.onPermissionRequested("a1", "Codex", req);
      await h.session.idle();
      await vi.waitFor(() => expect(sentCards).toHaveLength(1));
      const cardMsgId = sentCards[0]!.messageId;
      const firstAllowVal = permBtnValue(sentCards[0]!.card, "允许本次");

      h.paseo.ready = false;
      const offRes = await h.clickCard(cardMsgId, firstAllowVal);
      expect(offRes).toMatchObject({ toast: { type: "error" } });
      // SDK dedup 已记录 firstAllowVal；卡片必须刷出新 token 才能在重连后重按
      await vi.waitFor(() => expect(updatedCards).toHaveLength(1));
      const rotatedVal = permBtnValue(updatedCards[0]!.card, "允许本次");
      expect(rotatedVal["t"]).not.toBe(firstAllowVal["t"]);

      h.paseo.ready = true;
      expect(await h.clickCard(cardMsgId, firstAllowVal)).toBeUndefined();
      expect(h.paseo.responds).toHaveLength(0);

      const retryRes = await h.clickCard(cardMsgId, rotatedVal);
      expect(retryRes).toMatchObject({ toast: { type: "loading" } });
      await vi.waitFor(() => expect(h.paseo.responds).toHaveLength(1));
    } finally {
      await h.cleanup();
    }
  });

  it("question validation failure keeps original tokens usable when updateCard fails, and rotates submit token on updateCard success", async () => {
    const h = await setupStack();
    try {
      const qReq: PendingPermission = {
        requestId: "req-q-dedup",
        agentId: "a1",
        kind: "question",
        title: "Pick framework",
        summary: "Choose framework",
        rawInput: {
          questions: [{ question: "Framework?", header: "Framework", options: [{ label: "Vitest" }], allowOther: true }],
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
      await h.session.idle();
      h.session.onPermissionRequested("a1", "QA", qReq);
      await h.session.idle();
      await vi.waitFor(() => expect(sentCards).toHaveLength(1));
      const cardMsgId = sentCards[0]!.messageId;
      const origVitestVal = permBtnValue(sentCards[0]!.card, "Vitest");
      const origSubmitVal = permBtnValue(sentCards[0]!.card, "提交自定义回答");
      const origDismissVal = permBtnValue(sentCards[0]!.card, "取消");

      // Case A: updateCard 失败 -> 旧卡仍在用户面前，Vitest 与 取消 按钮绝不能被提前吊销
      failNextUpdateError = new Error("feishu card update failed");
      const invalidA = await h.clickCard(cardMsgId, origSubmitVal, { q0_txt: "   " });
      expect(invalidA).toMatchObject({ toast: { type: "warning" } });
      await vi.waitFor(() => expect(sentTexts.some((t) => t.text.includes("卡片刷新失败"))).toBe(true));

      const stillValidOptionRes = await h.clickCard(cardMsgId, origVitestVal);
      expect(stillValidOptionRes).toMatchObject({ toast: { type: "loading" } });
      await vi.waitFor(() => expect(h.paseo.responds).toHaveLength(1));
      expect(h.paseo.responds[0]?.response).toMatchObject({
        behavior: "allow",
        updatedInput: { answers: { Framework: "Vitest" } },
      });
      await vi.waitFor(() => expect(updatedCards.some((u) => u.messageId === cardMsgId)).toBe(true));
      // 确保未点过的 origDismissVal 不影响下面 Case B
      expect(origDismissVal["t"]).toBeTruthy();

      // Case B: updateCard 成功 -> 旧 submit 被 SDK 12h dedup 吃掉，新 submit token 可正常提交
      const qReq2: PendingPermission = { ...qReq, requestId: "req-q-dedup-2" };
      updatedCards = [];
      h.session.onPermissionRequested("a1", "QA", qReq2);
      await h.session.idle();
      await vi.waitFor(() => expect(sentCards).toHaveLength(2));
      const msgId2 = sentCards[1]!.messageId;
      const oldSubmit2 = permBtnValue(sentCards[1]!.card, "提交自定义回答");

      const invalidB = await h.clickCard(msgId2, oldSubmit2, { q0_txt: "" });
      expect(invalidB).toMatchObject({ toast: { type: "warning" } });
      await vi.waitFor(() => expect(updatedCards.filter((u) => u.messageId === msgId2)).toHaveLength(1));
      const newSubmit2 = permBtnValue(updatedCards.find((u) => u.messageId === msgId2)!.card, "提交自定义回答");
      expect(newSubmit2["t"]).not.toBe(oldSubmit2["t"]);

      // 旧 token 再次点 submit 会被 SDK 12h dedup 吞掉
      expect(await h.clickCard(msgId2, oldSubmit2, { q0_txt: "Mocha" })).toBeUndefined();
      expect(h.paseo.responds).toHaveLength(1);

      // 新 token 带有效表单内容重提，成功通过 SDK dedup 并送达 Paseo
      const validB = await h.clickCard(msgId2, newSubmit2, { q0_txt: "Mocha" });
      expect(validB).toMatchObject({ toast: { type: "loading" } });
      await vi.waitFor(() => expect(h.paseo.responds).toHaveLength(2));
      expect(h.paseo.responds[1]?.response).toMatchObject({
        behavior: "allow",
        updatedInput: { answers: { Framework: "Mocha" } },
      });
    } finally {
      await h.cleanup();
    }
  });

  it("T19a: PATCH explicit HTTP reject preserves unclicked old button tokens and warns current button non-reusable", async () => {
    const h = await setupStack();
    try {
      const qReq: PendingPermission = {
        requestId: "req-t19a",
        agentId: "a1",
        kind: "question",
        title: "Pick tool",
        summary: "Choose one",
        rawInput: {
          questions: [{ question: "Tool?", header: "Tool", options: [{ label: "Vitest" }], allowOther: true }],
        },
        questions: [
          {
            question: "Tool?",
            header: "Tool",
            options: [{ label: "Vitest" }],
            multiSelect: false,
            allowOther: true,
            allowEmpty: false,
          },
        ],
        mappable: true,
      };
      h.paseo.pendings.set("a1", [qReq]);
      await h.session.idle();
      h.session.onPermissionRequested("a1", "QA", qReq);
      await h.session.idle();
      const cardMsgId = sentCards[0]!.messageId;
      const oldSubmit = permBtnValue(sentCards[0]!.card, "提交自定义回答");
      const oldOption = permBtnValue(sentCards[0]!.card, "Vitest");

      failNextUpdateError = new Error("HTTP 400 card update rejected");
      const badRes = await h.clickCard(cardMsgId, oldSubmit, { q0_txt: "   " });
      expect(badRes).toMatchObject({ toast: { type: "warning" } });
      await vi.waitFor(() =>
        expect(sentTexts.some((t) => t.text.includes("卡片刷新失败"))).toBe(true),
      );
      expect(updatedCards).toHaveLength(0);

      // 重按被点过的旧 submit 会被真实 SDK 12h dedup 静默吞掉
      expect(await h.clickCard(cardMsgId, oldSubmit, { q0_txt: "Valid" })).toBeUndefined();
      // 未点击的旧选项按钮仍保留有效且可穿透真实 SDK
      const optRes = await h.clickCard(cardMsgId, oldOption);
      expect(optRes).toMatchObject({ toast: { type: "loading" } });
      await vi.waitFor(() => expect(h.paseo.responds).toHaveLength(1));
      expect(h.paseo.responds[0]?.response).toMatchObject({
        behavior: "allow",
        updatedInput: { answers: { Tool: "Vitest" } },
      });
    } finally {
      await h.cleanup();
    }
  });

  it("T19b: PATCH timeout preserves both unclicked old tokens and late-delivered new tokens", async () => {
    const h = await setupStack({ cardWriteTimeoutMs: 40 });
    try {
      const qOld: PendingPermission = {
        requestId: "req-t19b-old",
        agentId: "a1",
        kind: "question",
        title: "Q1",
        summary: "Choose Q1",
        questions: [
          {
            question: "Q1?",
            header: "Q1",
            options: [{ label: "Vitest" }],
            multiSelect: false,
            allowOther: true,
            allowEmpty: false,
          },
        ],
        mappable: true,
      };
      h.paseo.pendings.set("a1", [qOld]);
      await h.session.idle();
      h.session.onPermissionRequested("a1", "QA", qOld);
      await h.session.idle();
      const msgId1 = sentCards[0]!.messageId;
      const submit1 = permBtnValue(sentCards[0]!.card, "提交自定义回答");
      const oldOpt1 = permBtnValue(sentCards[0]!.card, "Vitest");

      let releaseSlowPatch1!: () => void;
      nextUpdateGate = () => new Promise<void>((r) => void (releaseSlowPatch1 = r));
      await h.clickCard(msgId1, submit1, { q0_txt: "   " });
      await new Promise((r) => setTimeout(r, 70));
      // 超时后未点击的旧按钮仍可通过真实 SDK 提交
      const oldClickRes = await h.clickCard(msgId1, oldOpt1);
      expect(oldClickRes).toMatchObject({ toast: { type: "loading" } });
      await vi.waitFor(() => expect(h.paseo.responds).toHaveLength(1));
      releaseSlowPatch1();
      await h.session.idle();

      // 第二张卡：PATCH 超时后再晚到落地 -> 新卡片上的新 token 同样有效
      const qNew: PendingPermission = { ...qOld, requestId: "req-t19b-new" };
      updatedCards = [];
      h.paseo.pendings.set("a1", [qNew]);
      h.session.onPermissionRequested("a1", "QA", qNew);
      await h.session.idle();
      await vi.waitFor(() => expect(sentCards).toHaveLength(2));
      const msgId2 = sentCards[1]!.messageId;
      const submit2 = permBtnValue(sentCards[1]!.card, "提交自定义回答");

      let releaseSlowPatch2!: () => void;
      nextUpdateGate = () => new Promise<void>((r) => void (releaseSlowPatch2 = r));
      await h.clickCard(msgId2, submit2, { q0_txt: "" });
      await new Promise((r) => setTimeout(r, 70));
      releaseSlowPatch2();
      await vi.waitFor(() => expect(updatedCards.some((u) => u.messageId === msgId2)).toBe(true));
      const newSubmit2 = permBtnValue(updatedCards.find((u) => u.messageId === msgId2)!.card, "提交自定义回答");
      const newClickRes = await h.clickCard(msgId2, newSubmit2, { q0_txt: "Mocha" });
      expect(newClickRes).toMatchObject({ toast: { type: "loading" } });
      await vi.waitFor(() => expect(h.paseo.responds).toHaveLength(2));
      expect(h.paseo.responds[1]?.response).toMatchObject({
        behavior: "allow",
        updatedInput: { answers: { Q1: "Mocha" } },
      });
    } finally {
      await h.cleanup();
    }
  });

  it("T19c: pendingRotate serializes a second offline click while the first rotate PATCH is in flight", async () => {
    const h = await setupStack();
    try {
      const req: PendingPermission = {
        requestId: "req-t19c",
        agentId: "a1",
        kind: "tool",
        title: "Run tests",
        summary: "npm test",
        actions: [
          { id: "allow", label: "允许本次", behavior: "allow", variant: "primary", synthetic: true },
          { id: "deny", label: "拒绝", behavior: "deny", synthetic: true },
        ],
        mappable: true,
      };
      h.paseo.pendings.set("a1", [req]);
      await h.session.idle();
      h.session.onPermissionRequested("a1", "Codex", req);
      await h.session.idle();
      const cardMsgId = sentCards[0]!.messageId;
      const allow1 = permBtnValue(sentCards[0]!.card, "允许本次");
      const deny1 = permBtnValue(sentCards[0]!.card, "拒绝");

      // 离线后连续点击两个不同按钮：第一个触发 rotate1 并挂在 PATCH1 上；第二个写入 pendingRotate
      h.paseo.ready = false;
      let releasePatch1!: () => void;
      nextUpdateGate = () => new Promise<void>((r) => void (releasePatch1 = r));
      const click1 = await h.clickCard(cardMsgId, allow1);
      expect(click1).toMatchObject({ toast: { type: "error" } });
      await new Promise((r) => setTimeout(r, 10));
      const click2 = await h.clickCard(cardMsgId, deny1);
      expect(click2).toMatchObject({ toast: { type: "error" } });
      expect(updatedCards).toHaveLength(0);

      // 放行 PATCH1 -> pendingRotate 串行触发 PATCH2，生成最新可点 token
      releasePatch1();
      await vi.waitFor(() => expect(updatedCards).toHaveLength(2));
      const allow2 = permBtnValue(updatedCards[1]!.card, "允许本次");
      expect(allow2["t"]).not.toBe(allow1["t"]);

      h.paseo.ready = true;
      expect(await h.clickCard(cardMsgId, allow1)).toBeUndefined();
      expect(await h.clickCard(cardMsgId, deny1)).toBeUndefined();
      const retryRes = await h.clickCard(cardMsgId, allow2);
      expect(retryRes).toMatchObject({ toast: { type: "loading" } });
      await vi.waitFor(() => expect(h.paseo.responds).toHaveLength(1));
    } finally {
      await h.cleanup();
    }
  });

  it("T19d: switched-away expired card overwrites late rotate PATCH with expired finalCard", async () => {
    const a2: AgentSummary = {
      id: "a2",
      title: "Other",
      provider: "codex",
      cwdLabel: "other",
      status: "idle",
      archived: false,
      lastActivityAt: 90,
      pendingCount: 0,
      workspaceId: "w1",
    };
    const h = await setupStack({ extraAgents: [a2] });
    try {
      const req: PendingPermission = {
        requestId: "req-t19d",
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
      h.paseo.pendings.set("a1", [req]);
      await h.session.idle();
      h.session.onPermissionRequested("a1", "QA", req);
      await h.session.idle();
      const reqMsgId = sentCards[0]!.messageId;
      const oldSubmit = permBtnValue(sentCards[0]!.card, "提交自定义回答");

      // 校验失败开始换卡 PATCH，挂在 patchGate 上
      let releasePatch!: () => void;
      nextUpdateGate = () => new Promise<void>((r) => void (releasePatch = r));
      await h.clickCard(reqMsgId, oldSubmit, { q0_txt: "   " });

      // PATCH 在途期间切走会话到 a2：reqMsgId 被标 expired 且写入 finalCard
      await h.session.handleText({ messageId: "m-pick", chatId: CHAT, text: "/sessions" });
      await vi.waitFor(() => expect(sentCards).toHaveLength(2));
      const pickerMsgId = sentCards[1]!.messageId;
      const wsBtn = extractButtons(sentCards[1]!.card).find(
        (b) => b.value["action"] === "select_workspace" && b.value["workspaceId"] === "w1",
      )!.value;
      await h.clickCard(pickerMsgId, wsBtn);
      await vi.waitFor(() => expect(updatedCards.some((u) => u.messageId === pickerMsgId)).toBe(true));
      const agentCard = updatedCards.find((u) => u.messageId === pickerMsgId)!.card;
      const a2Btn = extractButtons(agentCard).find((b) => b.value["agentId"] === "a2")!.value;
      await h.clickCard(pickerMsgId, a2Btn);
      await vi.waitFor(() => expect(h.session.currentScope()?.agentId).toBe("a2"));

      // 放行迟到换卡 PATCH：虽然迟到 PATCH 把交互卡短暂覆盖到 updatedCards，但紧接着必须补写 expired finalCard
      releasePatch();
      await h.session.idle();
      const updatesForReq = updatedCards.filter((u) => u.messageId === reqMsgId);
      expect(updatesForReq.length).toBeGreaterThanOrEqual(2);
      expect(JSON.stringify(updatesForReq.at(-1)!.card)).toContain("已过期");
    } finally {
      await h.cleanup();
    }
  });
});
