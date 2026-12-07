import type { ShellJob, ShellPort } from "../server/contracts.js";

export interface FakeShell extends ShellPort {
  started: Array<{ id: string; command: string; cwd: string; chatId: string }>;
  /** 让下一条命令在 poll 时被判定为结束。 */
  exit: { code: number | null; output: string } | null;
  polled: string[];
  killed: string[];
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
      };
      jobs.set(id, job);
      port.started.push({ id, command, cwd, chatId });
      return job;
    },
    async poll(job) {
      port.polled.push(job.id);
      if (job.endedAt !== null) return job;
      if (!port.exit) return job;
      return { ...job, endedAt: now(), exitCode: port.exit.code };
    },
    async readTail() {
      return port.exit?.output ?? "";
    },
    async kill(job) {
      port.killed.push(job.id);
    },
  };
  return port;
}
