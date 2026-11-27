import { describe, expect, it, vi } from "vitest";
import { createExecutor, type EffectDone } from "../server/executor.js";

interface TestEvent {
  type: "a" | "b";
  value?: number;
}
interface TestLabel {
  tag: string;
}

describe("executor", () => {
  it("processes events strictly in FIFO order, one step at a time", async () => {
    const seen: number[] = [];
    const exec = createExecutor<TestEvent, TestLabel>({
      save: async () => {},
      log: () => {},
      step: (e) => {
        if (e.type === "a") seen.push(e.value!);
      },
    });
    exec.post({ type: "a", value: 1 });
    exec.post({ type: "a", value: 2 });
    exec.post({ type: "a", value: 3 });
    await exec.idle();
    // 队列再次闲置后再次调用 idle() 必须立即兑现，不挂起。
    await exec.idle();
    expect(seen).toEqual([1, 2, 3]);
    await exec.close();
  });

  it("isolates step exceptions, logs them, dispatches registered effects, and continues", async () => {
    const log = vi.fn();
    const done: string[] = [];
    const exec = createExecutor<TestEvent, TestLabel>({
      save: async () => {},
      log,
      step: (e, ctx) => {
        if (e.type === "effectDone") {
          done.push(e.label.tag);
          return;
        }
        if (e.value === 2) {
          ctx.effect({
            opId: ctx.nextOpId(),
            label: { tag: "from-throwing-step" },
            run: async () => "x",
          });
          throw new Error("boom");
        }
        done.push(`event-${e.value}`);
      },
    });
    exec.post({ type: "a", value: 1 });
    exec.post({ type: "a", value: 2 });
    exec.post({ type: "a", value: 3 });
    await exec.idle();
    expect(log).toHaveBeenCalledWith("executor.step.failed", expect.any(Error), { type: "a" });
    expect(done).toContain("event-1");
    expect(done).toContain("event-3");
    expect(done).toContain("from-throwing-step");
    await exec.close();
  });

  it("dispatches effects only after the step finishes", async () => {
    let started = false;
    const exec = createExecutor<TestEvent, TestLabel>({
      save: async () => {},
      log: () => {},
      step: (e, ctx) => {
        if (e.type !== "a") return;
        ctx.effect({
          opId: ctx.nextOpId(),
          label: { tag: "io" },
          run: async () => {
            started = true;
            return "ok";
          },
        });
        expect(started).toBe(false);
      },
    });
    exec.post({ type: "a" });
    await exec.idle();
    expect(started).toBe(true);
    await exec.close();
  });

  it("always reports effectDone for resolved, rejected, and synchronously throwing effects", async () => {
    const outcomes: Array<{ tag: string; outcome: EffectDone<TestLabel>["outcome"] }> = [];
    const exec = createExecutor<TestEvent, TestLabel>({
      save: async () => {},
      log: () => {},
      step: (e, ctx) => {
        if (e.type === "effectDone") {
          outcomes.push({ tag: e.label.tag, outcome: e.outcome });
          return;
        }
        if (e.type !== "a") return;
        ctx.effect({ opId: ctx.nextOpId(), label: { tag: "ok" }, run: async () => 42 });
        ctx.effect({
          opId: ctx.nextOpId(),
          label: { tag: "reject" },
          run: async () => {
            throw new Error("nope");
          },
        });
        ctx.effect({
          opId: ctx.nextOpId(),
          label: { tag: "sync-throw" },
          run: (() => {
            throw new Error("sync");
          }) as unknown as () => Promise<unknown>,
        });
      },
    });
    exec.post({ type: "a" });
    await exec.idle();
    expect(outcomes.map((o) => o.tag).sort()).toEqual(["ok", "reject", "sync-throw"]);
    expect(outcomes.find((o) => o.tag === "ok")!.outcome).toEqual({ ok: true, value: 42 });
    expect((outcomes.find((o) => o.tag === "reject")!.outcome as { error: Error }).error.message).toBe("nope");
    expect((outcomes.find((o) => o.tag === "sync-throw")!.outcome as { error: Error }).error.message).toBe("sync");
    await exec.close();
  });

  it("save() returns false on persistence error without throwing into step", async () => {
    let failNext = true;
    const dispatched: string[] = [];
    const log = vi.fn();
    const exec = createExecutor<TestEvent, TestLabel>({
      save: async () => {
        if (failNext) {
          failNext = false;
          throw new Error("disk full");
        }
      },
      log,
      step: async (e, ctx) => {
        if (e.type === "effectDone") {
          dispatched.push(e.label.tag);
          return;
        }
        if (await ctx.save()) {
          ctx.effect({ opId: ctx.nextOpId(), label: { tag: "send" }, run: async () => "sent" });
        }
      },
    });
    exec.post({ type: "a", value: 1 });
    await exec.idle();
    expect(dispatched).toEqual([]);
    expect(log).toHaveBeenCalledWith("executor.save.failed", expect.any(Error));
    exec.post({ type: "a", value: 2 });
    await exec.idle();
    expect(dispatched).toEqual(["send"]);
    await exec.close();
  });

  it("generates strictly monotonic unique opIds", async () => {
    const ids: string[] = [];
    const exec = createExecutor<TestEvent, TestLabel>({
      save: async () => {},
      log: () => {},
      step: (e, ctx) => {
        if (e.type !== "a") return;
        ids.push(ctx.nextOpId(), ctx.nextOpId());
      },
    });
    exec.post({ type: "a" });
    exec.post({ type: "a" });
    await exec.idle();
    expect(ids).toEqual(["op-1", "op-2", "op-3", "op-4"]);
    await exec.close();
  });

  it("close() awaits the in-flight step including save(), drops queued/subsequent events, and resolves idle()", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const saved: number[] = [];
    const log = vi.fn();
    const exec = createExecutor<TestEvent, TestLabel>({
      save: async () => {
        saved.push(1);
      },
      log,
      step: async (e, ctx) => {
        if (e.type === "a" && e.value === 1) {
          await gate;
          await ctx.save();
        }
      },
    });
    exec.post({ type: "a", value: 1 });
    exec.post({ type: "a", value: 9 });
    const closing = exec.close();
    release();
    await closing;
    expect(saved).toEqual([1]);
    exec.post({ type: "b" });
    await exec.idle();
    expect(log).toHaveBeenCalledWith("executor.close.dropped", expect.any(Error), { count: 1 });
    expect(log).toHaveBeenCalledWith("executor.dropped", expect.any(Error), { type: "b" });
  });

  it("drops effects registered by an in-flight step once close() begins and runs optional finalEvent", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const startedEffects: string[] = [];
    const seenOrder: string[] = [];
    let closedInsideStepAfterAwait = false;
    const log = vi.fn();
    const exec = createExecutor<TestEvent, TestLabel>({
      save: async () => {},
      log,
      step: async (e, ctx) => {
        if (e.type === "a" && e.value === 1) {
          seenOrder.push("step-a-start");
          await gate;
          closedInsideStepAfterAwait = ctx.isClosed();
          seenOrder.push("step-a-end");
          ctx.effect({
            opId: ctx.nextOpId(),
            label: { tag: "should-not-run" },
            run: async () => {
              startedEffects.push("ran");
              return "ok";
            },
          });
          return;
        }
        if (e.type === "b") {
          seenOrder.push("final-b");
        }
      },
    });
    exec.post({ type: "a", value: 1 });
    const closing = exec.close({ type: "b" });
    expect(exec.isClosing()).toBe(true);
    release();
    await closing;
    expect(closedInsideStepAfterAwait).toBe(true);
    expect(startedEffects).toEqual([]);
    expect(seenOrder).toEqual(["step-a-start", "step-a-end", "final-b"]);
    expect(log).toHaveBeenCalledWith("executor.effects.dropped", expect.any(Error), {
      type: "a",
      count: 1,
    });
  });
});
