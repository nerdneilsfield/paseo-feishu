import { spawn, type ChildProcess } from "node:child_process";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import type { ShellConfig, ShellJob, ShellPort, ShellStartingProbe } from "./contracts.js";

/**
 * 危险模式清单：命中就问一次，不命中直接跑。
 *
 * 这是「确认」清单，不是「禁止」清单。它挡不住有心绕过的人——`sudo` 一句就能
 * 换个说法做同一件事——但它也不需要挡住：唯一的发送者已经被鉴权。它要解决的是
 * 手滑，所以宁可多问一次，也不要漏掉一类不可恢复的操作。
 */
const DANGEROUS: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /\brm\b/, label: "删除文件" },
  { pattern: /\b(mkfs|fdisk|parted|dd)\b/, label: "改分区或磁盘" },
  { pattern: /\b(shutdown|reboot|halt|poweroff)\b/, label: "关机或重启" },
  { pattern: /\b(systemctl|service)\s+(stop|restart|reload|disable|mask)\b/, label: "停止或重启服务" },
  { pattern: /\b(kill|pkill|killall)\b/, label: "杀进程" },
  { pattern: /\b(apt|apt-get|dnf|yum|pacman|brew|nix)\b[^|;]*\b(upgrade|dist-upgrade|full-upgrade|install|remove|purge|uninstall)\b/, label: "装或卸系统包" },
  { pattern: /\b(npm|pnpm|yarn|bun)\b[^|;]*\b(i|install|add|remove|uninstall|update|upgrade|link)\b\s*(-g|--global)?/, label: "装或卸依赖" },
  { pattern: /\bpaseo\b[^|;]*\b(restart|reload|stop|update|upgrade|install)\b/, label: "动 Paseo 自己" },
  { pattern: /\bgit\b[^|;]*\b(reset\s+--hard|clean\s+-[a-z]*f|push\s+.*--force|push\s+-f)\b/, label: "丢弃 git 历史或改动" },
  { pattern: /\b(chmod|chown)\b[^|;]*\s-R\b/, label: "递归改权限或属主" },
  { pattern: /\bsudo\b/, label: "提权执行" },
  { pattern: />\s*\/(etc|usr|boot|var\/lib)\b/, label: "覆盖系统文件" },
];

/** 命中则返回风险标签，否则 null。只用于决定要不要问一次。 */
export function describeRisk(command: string): string | null {
  for (const { pattern, label } of DANGEROUS) {
    if (pattern.test(command)) return label;
  }
  return null;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** daemon 环境里的 $SHELL；拿不到就退回 /bin/sh。 */
export function defaultShell(env: NodeJS.ProcessEnv): string {
  const shell = env.SHELL?.trim();
  return shell && shell.startsWith("/") ? shell : "/bin/sh";
}

export function createShellPort(config: ShellConfig): ShellPort {
  const logPathFor = (id: string): string => path.join(config.jobsDir, `${id}.log`);
  const pidPath = (id: string): string => path.join(config.jobsDir, `${id}.pid`);
  const exitPath = (id: string): string => path.join(config.jobsDir, `${id}.exit`);

  const readPidFile = async (id: string): Promise<number | null> => {
    const raw = await fs.readFile(pidPath(id), "utf8").catch(() => null);
    if (raw === null || raw.trim() === "") return null;
    const pid = Number.parseInt(raw.trim(), 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  };

  const writePidFileAtomic = async (pidFile: string, suffix: string, pid: number): Promise<void> => {
    const tmp = `${pidFile}.${suffix}.tmp`;
    await fs.writeFile(tmp, String(pid), { encoding: "utf8", mode: 0o600 });
    await fs.rename(tmp, pidFile);
  };

  const withoutStatus = (job: ShellJob): ShellJob => {
    const { status: _drop, ...rest } = job;
    return rest;
  };

  const pollImpl = async (job: ShellJob): Promise<ShellJob> => {
    if (job.endedAt !== null) return job;
    const pid = job.pid ?? (await readPidFile(job.id));
    const raw = await fs.readFile(exitPath(job.id), "utf8").catch(() => null);
    if (raw !== null && raw.trim() !== "") {
      const code = Number.parseInt(raw.trim(), 10);
      return { ...withoutStatus(job), pid, endedAt: Date.now(), exitCode: Number.isNaN(code) ? null : code };
    }
    // 没有退出码文件但进程没了：被信号杀死，或者 shell 自己启动失败。
    if (pid !== null && !alive(pid)) {
      return { ...withoutStatus(job), pid, endedAt: Date.now(), exitCode: null };
    }
    if (pid !== null) {
      return { ...job, pid, status: "running" };
    }
    return { ...job, pid };
  };

  return {
    logPath: logPathFor,

    async start({ id, command, cwd, chatId }): Promise<ShellJob> {
      await fs.mkdir(config.jobsDir, { recursive: true });
      const logPath = logPathFor(id);
      const pidFile = pidPath(id);
      const exit = exitPath(id);
      // 首行原子写出 .pid（配合下面宿主侧原子补写），将插件崩溃/写盘失败时的 PID 失联窗口收窄到 OS exec→首行之间。
      // 退出码由 shell 自己写进文件：插件可能先死，退出码不能只活在内存里。
      // 命令放在子 shell 里，否则命令自带的 exit 会在这里就把 shell 结束掉，
      // 退出码根本没机会写出来。子 shell 也让每条命令各自独立，互不污染环境。
      // 首尾的换行很重要：命令没有以换行结尾时不能和括号粘在一起。
      const script =
        `printf '%s' $$ > "$PASEO_FEISHU_PID.tmp" && mv -f "$PASEO_FEISHU_PID.tmp" "$PASEO_FEISHU_PID"\n` +
        `(\n${command}\n)\nprintf '%s' $? > "$PASEO_FEISHU_EXIT"\n`;
      const handle = await fs.open(logPath, "a", 0o600);
      let child: ChildProcess;
      try {
        child = spawn(config.shell, ["-c", script], {
          cwd,
          detached: true,
          // stdin 给 /dev/null：需要输入的命令（sudo 要密码、编辑器）立刻拿到 EOF
          // 失败退出，而不是挂在那里等一个永远不会来的输入。
          stdio: ["ignore", handle.fd, handle.fd],
          env: { ...process.env, PASEO_FEISHU_EXIT: exit, PASEO_FEISHU_PID: pidFile },
        });
        // spawn 失败（cwd 不存在、shell 没有执行权限）是异步的 error 事件；
        // 不接住它就是一个未处理的 error，会把 daemon 整个带下去。
        const failure = await new Promise<Error | null>((resolve) => {
          child.once("error", resolve);
          child.once("spawn", () => resolve(null));
        });
        if (failure) throw failure;
      } catch (err) {
        await fs.unlink(logPath).catch(() => undefined);
        await fs.unlink(pidFile).catch(() => undefined);
        await fs.unlink(`${pidFile}.tmp`).catch(() => undefined);
        await fs.unlink(`${pidFile}.host.tmp`).catch(() => undefined);
        throw err;
      } finally {
        await handle.close();
      }
      child.unref();
      if (typeof child.pid === "number" && child.pid > 0) {
        await writePidFileAtomic(pidFile, "host", child.pid).catch(() => undefined);
      }
      return {
        id,
        command,
        cwd,
        chatId,
        startedAt: Date.now(),
        endedAt: null,
        exitCode: null,
        pid: child.pid ?? null,
        logPath,
        notified: false,
        status: "running",
      };
    },

    async probeStarting(job: ShellJob): Promise<ShellStartingProbe> {
      const polled = await pollImpl(job);
      if (polled.endedAt !== null) {
        return { kind: "recovered", job: polled };
      }
      if (polled.pid !== null) {
        return { kind: "recovered", job: { ...polled, status: "running" } };
      }
      const hasLog = await fs.stat(job.logPath).then(
        () => true,
        () => false,
      );
      if (hasLog) {
        return { kind: "log_only", job: { ...polled, status: "running" } };
      }
      return {
        kind: "missing",
        job: { ...withoutStatus(polled), endedAt: Date.now(), exitCode: null, notified: true },
      };
    },

    poll: pollImpl,

    async readTail(job, maxChars): Promise<string> {
      const text = await fs.readFile(job.logPath, "utf8").catch(() => "");
      if (text.length <= maxChars) return text;
      // 从尾部截断：长任务的结论在最后，开头那几百行通常没人看。
      return `…（前 ${text.length - maxChars} 字符已省略，完整日志：${job.logPath}）\n${text.slice(-maxChars)}`;
    },

    async kill(job): Promise<void> {
      if (job.pid === null) return;
      try {
        // 负数 = 整个进程组。detached 启动的 shell 自成一个组，
        // 只杀 shell 会把它拉起来的子进程留下。
        process.kill(-job.pid, "SIGTERM");
      } catch {
        /* 已经没了。 */
      }
    },
  };
}
