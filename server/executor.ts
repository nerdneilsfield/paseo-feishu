/**
 * 通用串行执行器（docs/plans/2026-11-26-session-executor.md 第 3 节）。
 *
 * 状态只在执行器步骤内读写；步骤外的一切外部 I/O（Paseo RPC、飞书 API、
 * /shell 进程等）全部登记为带 opId 与 label 的效果，步骤结束后派发并以
 * effectDone 回到执行器。单个步骤抛错时隔离记日志并照常派发已登记效果。
 */

/** 登记一个效果：操作 id 与标签随结果事件回到执行器步骤。 */
export interface EffectDescriptor<L> {
  opId: string;
  label: L;
  run(): Promise<unknown>;
}

/** 效果的结果事件：完成、抛错或超时后投递回执行器队列。 */
export interface EffectDone<L> {
  type: "effectDone";
  opId: string;
  label: L;
  outcome: { ok: true; value: unknown } | { ok: false; error: unknown };
}

/** 步骤内唯一允许使用的控制与写盘上下文。 */
export interface StepContext<L> {
  /** 进程内唯一、单调递增的操作 id。 */
  nextOpId(): string;
  /** 顺序原子写盘。true = 成功；false = 失败（执行器已记日志）。 */
  save(): Promise<boolean>;
  /** 登记副作用效果；步骤结束后才派发，绝不阻塞当前步骤。 */
  effect(effect: EffectDescriptor<L>): void;
  /** 关闭信号已发出（await save 醒来后据此放弃副作用与定时器）。 */
  isClosed(): boolean;
}

export interface ExecutorDeps<E, L> {
  step(event: E | EffectDone<L>, ctx: StepContext<L>): void | Promise<void>;
  save(): Promise<void>;
  log(scope: string, err: unknown, detail?: Record<string, unknown>): void;
}

export interface Executor<E, L> {
  /** 投递事件（同步入队即返回）。关闭中/关闭后丢弃并记日志。 */
  post(event: E): void;
  /** 是否已发起关闭。 */
  isClosing(): boolean;
  /** 当队列排空、无步骤运行且无在途效果时兑现（已关闭时亦会兑现）。 */
  idle(): Promise<void>;
  /** 停止接收新事件、清空未运行队列并记日志，可选执行一次收尾事件后停机。 */
  close(finalEvent?: E): Promise<void>;
}

export function createExecutor<E extends { type: string }, L>(
  deps: ExecutorDeps<E, L>,
): Executor<E, L> {
  const queue: Array<E | EffectDone<L>> = [];
  const idleWaiters = new Set<() => void>();
  const closeWaiters = new Set<() => void>();
  let running = false;
  let stepping = false;
  let closing = false;
  let stopped = false;
  let parked: (() => void) | null = null;
  let inFlightEffects = 0;
  let counter = 0;

  const isIdle = (): boolean =>
    stopped ? true : !closing && !stepping && queue.length === 0 && inFlightEffects === 0;

  function notifyIdle(): void {
    for (const w of idleWaiters) w();
    idleWaiters.clear();
  }

  function enqueue(event: E | EffectDone<L>): void {
    if (closing || stopped) {
      deps.log("executor.dropped", new Error("event after close"), { type: event.type });
      return;
    }
    queue.push(event);
    if (!running) {
      void loop();
    } else if (parked !== null) {
      const wake = parked;
      parked = null;
      wake();
    }
  }

  async function loop(): Promise<void> {
    running = true;
    try {
      for (;;) {
        const event = queue.shift();
        if (event === undefined) {
          if (closing) {
            stopped = true;
            return;
          }
          if (isIdle()) notifyIdle();
          await new Promise<void>((resolve) => {
            parked = resolve;
          });
          continue;
        }
        stepping = true;
        try {
          await runStep(event);
        } finally {
          stepping = false;
        }
        if (closing && queue.length === 0) {
          stopped = true;
          return;
        }
      }
    } finally {
      if (closing) stopped = true;
      running = false;
      stepping = false;
      parked = null;
      notifyIdle();
      for (const w of closeWaiters) w();
      closeWaiters.clear();
    }
  }

  async function runStep(event: E | EffectDone<L>): Promise<void> {
    const effects: Array<EffectDescriptor<L>> = [];
    const ctx: StepContext<L> = {
      nextOpId: () => `op-${(counter += 1)}`,
      save: async () => {
        try {
          await deps.save();
          return true;
        } catch (err) {
          deps.log("executor.save.failed", err);
          return false;
        }
      },
      effect: (e) => effects.push(e),
      isClosed: () => closing || stopped,
    };
    try {
      await deps.step(event, ctx);
    } catch (err) {
      // 单步异常隔离：记录日志，仅在未进入关闭时照常派发已登记效果，避免占位槽永久泄漏。
      deps.log("executor.step.failed", err, { type: event.type });
    }
    if (closing || stopped) {
      if (effects.length > 0) {
        deps.log("executor.effects.dropped", new Error("effects after close"), {
          type: event.type,
          count: effects.length,
        });
      }
      return;
    }
    for (const e of effects) dispatch(e);
  }

  function dispatch(e: EffectDescriptor<L>): void {
    inFlightEffects += 1;
    void (async () => {
      let outcome: EffectDone<L>["outcome"];
      try {
        outcome = { ok: true, value: await e.run() };
      } catch (error) {
        outcome = { ok: false, error };
      }
      inFlightEffects -= 1;
      if (closing || stopped) {
        if (isIdle()) notifyIdle();
        return;
      }
      enqueue({ type: "effectDone", opId: e.opId, label: e.label, outcome });
    })();
  }

  return {
    post(event: E): void {
      enqueue(event);
    },

    isClosing(): boolean {
      return closing || stopped;
    },

    idle(): Promise<void> {
      if (isIdle()) return Promise.resolve();
      return new Promise<void>((resolve) => {
        idleWaiters.add(resolve);
      });
    },

    async close(finalEvent?: E): Promise<void> {
      if (closing) {
        if (stopped && !running) return;
        await new Promise<void>((resolve) => {
          closeWaiters.add(resolve);
        });
        return;
      }
      closing = true;
      if (queue.length > 0) {
        deps.log("executor.close.dropped", new Error("pending events dropped"), { count: queue.length });
      }
      queue.length = 0;
      if (finalEvent !== undefined) {
        queue.push(finalEvent);
      }
      if (!running) {
        if (finalEvent === undefined) {
          stopped = true;
          notifyIdle();
          return;
        }
        void loop();
      } else if (parked !== null) {
        const wake = parked;
        parked = null;
        wake();
      }
      await new Promise<void>((resolve) => {
        closeWaiters.add(resolve);
      });
    },
  };
}
