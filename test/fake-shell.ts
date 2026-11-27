import type { ShellJob, ShellKillResult, ShellPort, ShellStartingProbe } from "../server/contracts.js";

export interface FakeShell extends ShellPort {
  started: Array<{ id: string; command: string; cwd: string; chatId: string }>;
  /** 让下一条命令在 poll 时被判定为结束。 */
  exit: { code: number | null; output: string } | null;
  polled: string[];
  killed: string[];
  recoveredPids: Map<string, number>;
  logExists: Set<string>;
  probeBehavior?: (job: ShellJob) => Promise<ShellStartingProbe>;
  killBehavior?: (job: ShellJob) => Promise<ShellKillResult>;
}

/**
 * 测试用的 shell 端口：不真开进程，只记录调用。
 * 真实进程行为由 test/shell.test.ts 直接验 createShellPort。
 */
export function fakeShell(now: () => number = Date.now): FakeShell {
  const jobs = new Map<string, ShellJob>();
  const port: FakeShell = {
    started: [],
    exit: null,
    polled: [],
    killed: [],
    recoveredPids: new Map(),
    logExists: new Set(),
    logPath: (id) => `/tmp/${id}.log`,
    async start({ id, command, cwd, chatId }) {
      const job: ShellJob = {
        id,
        command,
        cwd,
        chatId,
        startedAt: now(),
        endedAt: null,
        exitCode: null,
        pid: 4242,
        logPath: `/tmp/${id}.log`,
        notified: false,
        status: "running",
      };
      jobs.set(id, job);
      port.started.push({ id, command, cwd, chatId });
      return job;
    },
    async probeStarting(job) {
      if (port.probeBehavior) return port.probeBehavior(job);
      const polled = await port.poll(job);
      if (polled.endedAt !== null || polled.pid !== null) {
        return { kind: "recovered", job: polled };
      }
      if (port.logExists.has(job.id)) {
        return { kind: "log_only", job: { ...polled, status: "running" } };
      }
      const { status: _drop, ...rest } = polled;
      return { kind: "missing", job: { ...rest, endedAt: now(), exitCode: null, notified: true } };
    },
    async poll(job) {
      port.polled.push(job.id);
      if (job.endedAt !== null) return job;
      const pid = job.pid ?? port.recoveredPids.get(job.id) ?? null;
      if (!port.exit) return pid !== null ? { ...job, pid, status: "running" } : job;
      const { status: _drop, ...rest } = job;
      return { ...rest, pid, endedAt: now(), exitCode: port.exit.code };
    },
    async readTail() {
      return port.exit?.output ?? "";
    },
    async kill(job) {
      if (port.killBehavior) {
        const res = await port.killBehavior(job);
        if (res.ok) port.killed.push(job.id);
        return res;
      }
      if (job.pid === null) return { ok: false, reason: "no_pid" };
      port.killed.push(job.id);
      return { ok: true };
    },
  };
  return port;
}
