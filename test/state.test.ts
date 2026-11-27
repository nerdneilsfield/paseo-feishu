import { describe, expect, it } from "vitest";
import { emptyState, type PendingPermission, type QueuedMessage } from "../server/contracts.js";
import {
  canAdvanceQueue,
  canSwitchVerifyProceed,
  claimSlot,
  classifyPermissionResolution,
  classifySnapshotTurn,
  classifyTurnStart,
  createSessionState,
  getOrCreateOps,
  isBusy,
  isTrackedAgent,
  maybeCleanupRequest,
  releaseSlot,
  shouldArmFollowUpWait,
  toQueuedMessage,
  type PersistedInFlight,
  type RequestRecord,
} from "../server/state.js";

function perm(over: Partial<PendingPermission> = {}): PendingPermission {
  return {
    requestId: "r1",
    agentId: "a1",
    kind: "tool",
    title: "Run",
    summary: "npm test",
    mappable: true,
    ...over,
  };
}

function requestRec(over: Partial<RequestRecord> = {}): RequestRecord {
  return {
    requestId: "r1",
    agentId: "a1",
    agentTitle: "A1",
    permission: perm(),
    createdSeq: 1,
    lifecycle: "open",
    activeOpId: null,
    submitted: null,
    observedResolution: null,
    card: {
      chatId: "c1",
      displayGeneration: 1,
      status: "active",
      messageId: "m1",
      sendOpId: null,
      rotateOpId: null,
      tokens: new Set(),
      pendingRotate: null,
      pendingFinalCard: null,
      finalCard: null,
    },
    retiredCards: [],
    ...over,
  };
}

describe("state machine pure helpers", () => {
  it("createSessionState loads binding into unknown view and captures startupLeftovers with clientMessageId", () => {
    const raw = emptyState();
    raw.binding = {
      chatId: "c1",
      openId: "ou_1",
      agentId: "a1",
      bindingRevision: 1,
      pickerMessageId: null,
      pickerRevision: 1,
      pickerWorkspaceId: null,
    };
    const inFlight: Record<string, PersistedInFlight> = {
      a1: { id: "q1", text: "hi", behavior: "steer", at: 10, clientMessageId: "q1" },
    };
    (raw as unknown as { inFlight: Record<string, PersistedInFlight> }).inFlight = inFlight;

    const state = createSessionState(raw, true);
    expect(state.bound).toMatchObject({ agentId: "a1", chatId: "c1", view: "unknown", generation: 1 });
    expect(state.startupLeftovers).toEqual([["a1", inFlight.a1]]);
    expect(toQueuedMessage(inFlight.a1!)).toEqual<QueuedMessage>({
      id: "q1",
      text: "hi",
      behavior: "steer",
      at: 10,
    });
  });

  it("claimSlot and releaseSlot enforce single-holder ownership per agent and slot", () => {
    const state = createSessionState(emptyState(), true);
    expect(claimSlot(state, "a1", "writeSlot", "op-1")).toBe(true);
    expect(claimSlot(state, "a1", "writeSlot", "op-2")).toBe(false);
    expect(claimSlot(state, "a1", "readSlot", "op-2")).toBe(true);
    expect(releaseSlot(state, "a1", "writeSlot", "op-2")).toBe(false);
    expect(releaseSlot(state, "a1", "writeSlot", "op-1")).toBe(true);
    expect(claimSlot(state, "a1", "writeSlot", "op-3")).toBe(true);
  });

  it("isBusy honors ignoreWriteOpId (B1) so precheck does not block itself", () => {
    const raw = emptyState();
    raw.binding = {
      chatId: "c1",
      openId: "ou_1",
      agentId: "a1",
      bindingRevision: 1,
      pickerMessageId: null,
      pickerRevision: 1,
      pickerWorkspaceId: null,
    };
    raw.queue["a1"] = [{ id: "q1", text: "next", behavior: "steer", at: 1 }];
    const state = createSessionState(raw, true);
    state.startupDone = true;
    state.bound!.view = "ready";

    expect(canAdvanceQueue(state, 100)).toBe(true);
    claimSlot(state, "a1", "writeSlot", "op-1");
    expect(isBusy(state, state.bound!)).toBe(true);
    expect(isBusy(state, state.bound!, { ignoreWriteOpId: "op-1" })).toBe(false);
    expect(isBusy(state, state.bound!, { ignoreWriteOpId: "op-other" })).toBe(true);
  });

  it("isTrackedAgent ignores unrelated agents and recognizes bound/switching/ops/queue/requests", () => {
    const raw = emptyState();
    raw.binding = {
      chatId: "c1",
      openId: "ou_1",
      agentId: "a1",
      bindingRevision: 1,
      pickerMessageId: null,
      pickerRevision: 1,
      pickerWorkspaceId: null,
    };
    raw.queue["q-only"] = [{ id: "q", text: "t", behavior: "steer", at: 1 }];
    const state = createSessionState(raw, true);
    state.switching = {
      targetAgentId: "sw",
      opId: "op-s",
      startedSeq: 1,
      cardEpoch: 1,
      pickerMessageId: "pm",
      pickerRev: 1,
      chatId: "c1",
      pickerWorkspaceId: null,
    };
    state.requests.set("r-old", requestRec({ requestId: "r-old", agentId: "req-only" }));

    expect(isTrackedAgent(state, "a1")).toBe(true);
    expect(isTrackedAgent(state, "sw")).toBe(true);
    expect(isTrackedAgent(state, "q-only")).toBe(true);
    expect(isTrackedAgent(state, "req-only")).toBe(true);
    expect(isTrackedAgent(state, "unrelated-bg")).toBe(false);
  });

  it("classifyPermissionResolution treats missing OpenCode answers or missing selectedActionId as ambiguous (A4)", () => {
    // OpenCode 仅发 { behavior: "allow" } 不带 updatedInput.answers
    expect(
      classifyPermissionResolution(
        { behavior: "allow", updatedInput: { answers: { H: "A" } } },
        { behavior: "allow" },
      ),
    ).toBe("ambiguous");
    // 3+ actions 缺 selectedActionId
    expect(
      classifyPermissionResolution(
        { behavior: "allow", selectedActionId: "always" },
        { behavior: "allow" },
      ),
    ).toBe("ambiguous");
    // 矛盾
    expect(
      classifyPermissionResolution(
        { behavior: "allow", updatedInput: { answers: { H: "A" } } },
        { behavior: "allow", updatedInput: { answers: { H: "B" } } },
      ),
    ).toBe("mismatch");
    expect(
      classifyPermissionResolution({ behavior: "allow" }, { behavior: "deny" }),
    ).toBe("mismatch");
    // 完全一致
    expect(
      classifyPermissionResolution(
        { behavior: "allow", updatedInput: { answers: { H: "A" } } },
        { behavior: "allow", updatedInput: { answers: { H: "A" } } },
      ),
    ).toBe("match");
    expect(
      classifyPermissionResolution(
        { behavior: "allow", selectedActionId: "once" },
        { behavior: "allow", selectedActionId: "once" },
      ),
    ).toBe("match");
  });

  it("shouldArmFollowUpWait narrows to non-denied plan/question or un-carded external resolution (B3)", () => {
    const state = createSessionState(emptyState(), true);
    expect(shouldArmFollowUpWait(state, "a1", "tool", "allow")).toBe(false);
    expect(shouldArmFollowUpWait(state, "a1", "mode", "allow")).toBe(false);
    expect(shouldArmFollowUpWait(state, "a1", "plan", "deny")).toBe(false);
    expect(shouldArmFollowUpWait(state, "a1", "plan", "allow")).toBe(true);
    expect(shouldArmFollowUpWait(state, "a1", "question", "allow")).toBe(true);
    // 非当前绑定且无 rec 时（kind = null），非 deny 同样需要武装防 followUpPrompt 抢跑
    expect(shouldArmFollowUpWait(state, "a1", null, "allow")).toBe(true);
    expect(shouldArmFollowUpWait(state, "a1", null, undefined)).toBe(true);
    expect(shouldArmFollowUpWait(state, "a1", null, "deny")).toBe(false);

    const ops = getOrCreateOps(state, "a1");
    ops.archived = true;
    expect(shouldArmFollowUpWait(state, "a1", "plan", "allow")).toBe(false);
  });

  it("turn classification ignores ended turns, supports id backfill, and allows post-seal new turns", () => {
    const raw = emptyState();
    raw.binding = {
      chatId: "c1",
      openId: "ou_1",
      agentId: "a1",
      bindingRevision: 1,
      pickerMessageId: null,
      pickerRevision: 1,
      pickerWorkspaceId: null,
    };
    raw.notified.push({ key: "a1:t-old", at: 1 });
    const state = createSessionState(raw, true);
    const bound = state.bound!;
    bound.lastEndedTurnId = "t-ended";

    expect(classifyTurnStart(state, bound, "t-old")).toBe("ignore");
    expect(classifyTurnStart(state, bound, "t-ended")).toBe("ignore");
    expect(classifySnapshotTurn(state, bound, "t-old", true, 5)).toBe("ignore_stale_turn");

    // 无 id 先建回合，后回填 id
    expect(classifyTurnStart(state, bound, null)).toBe("new_turn");
    bound.turn = {
      id: null,
      sealed: false,
      messageId: null,
      creationFailed: false,
      startedSeq: 2,
      startedAt: 1,
      view: { title: "A1", phase: "处理中", updatedAt: 1, text: "", incomplete: false },
      writingOpId: null,
      lastWriteAt: -Infinity,
      pendingView: null,
      finalizePending: null,
    };
    expect(classifyTurnStart(state, bound, null)).toBe("duplicate");
    expect(classifyTurnStart(state, bound, "t-2")).toBe("backfill_id");
    expect(classifySnapshotTurn(state, bound, "t-2", true, 3)).toBe("backfill_id");

    // 封口后，旧快照不重开，带新 id 或新快照允许开新回合
    bound.turn.id = "t-2";
    bound.turn.sealed = true;
    bound.lastTurnSealedSeq = 10;
    expect(classifyTurnStart(state, bound, null)).toBe("ignore");
    expect(classifyTurnStart(state, bound, "t-2")).toBe("ignore");
    expect(classifySnapshotTurn(state, bound, "t-2", true, 9)).toBe("ignore_stale_turn");
    expect(classifySnapshotTurn(state, bound, null, true, 10)).toBe("ignore_stale_turn");
    expect(classifySnapshotTurn(state, bound, null, true, 11)).toBe("new_turn");
    expect(classifyTurnStart(state, bound, "t-3")).toBe("new_turn");

    // 迟到旧快照（snapshotStartedSeq < bound.turn.startedSeq）不得把未封口活跃回合切回未标记结束的旧 turnId
    bound.turn = {
      id: "t-4",
      sealed: false,
      messageId: null,
      creationFailed: false,
      startedSeq: 20,
      startedAt: 20,
      view: { title: "A1", phase: "处理中", updatedAt: 20, text: "", incomplete: false },
      writingOpId: null,
      lastWriteAt: -Infinity,
      pendingView: null,
      finalizePending: null,
    };
    bound.lastEndedTurnId = "t-2";
    expect(classifySnapshotTurn(state, bound, "t-unseen-old", true, 19)).toBe("ignore_stale_turn");
    expect(classifySnapshotTurn(state, bound, null, false, 19)).toBe("ignore_stale_turn");
    expect(classifySnapshotTurn(state, bound, "t-4", true, 19)).toBe("keep_current");
  });

  it("canSwitchVerifyProceed compares archivedAtSeq strictly against verifyStartedSeq", () => {
    const state = createSessionState(emptyState(), true);
    const ops = getOrCreateOps(state, "a1");
    ops.archived = true;
    ops.archivedAtSeq = 5;
    // 在 seq=5 之前发起的校验命中并发归档 → 拦截
    expect(canSwitchVerifyProceed(ops, 4)).toBe(false);
    // 在归档之后、seq=6 重选发起的校验 → 放行（桌面已恢复）
    expect(canSwitchVerifyProceed(ops, 6)).toBe(true);
  });

  it("maybeCleanupRequest retains record while retiredCards still have in-flight card operations (A3)", () => {
    const state = createSessionState(emptyState(), true);
    const rec = requestRec({
      lifecycle: "settled",
      retiredCards: [{ messageId: "m-old", sendOpId: null, rotateOpId: "op-r", finalCard: {} }],
    });
    state.requests.set(rec.requestId, rec);
    expect(maybeCleanupRequest(state, rec)).toBe(false);
    expect(state.requests.has("r1")).toBe(true);

    rec.retiredCards.length = 0;
    expect(maybeCleanupRequest(state, rec)).toBe(true);
    expect(state.requests.has("r1")).toBe(false);
  });
});
