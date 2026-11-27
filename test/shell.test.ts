import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createShellPort, defaultShell, describeRisk } from "../server/shell.js";
import type { ShellJob, ShellPort } from "../server/contracts.js";

describe("describeRisk", () => {
  it("flags the irreversible operations the user named", () => {
    expect(describeRisk("rm -rf build")).toBeTruthy();
    expect(describeRisk("sudo systemctl restart paseo")).toBeTruthy();
    expect(describeRisk("reboot")).toBeTruthy();
    expect(describeRisk("apt upgrade -y")).toBeTruthy();
    expect(describeRisk("paseo plugin update paseo-feishu")).toBeTruthy();
    expect(describeRisk("git push --force origin main")).toBeTruthy();
  });

  it("lets ordinary commands through", () => {
    expect(describeRisk("ls -la")).toBeNull();
    expect(describeRisk("git status")).toBeNull();
    expect(describeRisk("npm test")).toBeNull();
    expect(describeRisk("cat README.md")).toBeNull();
    expect(describeRisk("systemctl status paseo")).toBeNull();
    expect(describeRisk("df -h")).toBeNull();
  });
});

describe("defaultShell", () => {
  it("uses the daemon's inherited shell and falls back to /bin/sh", () => {
    expect(defaultShell({ SHELL: "/usr/bin/zsh" })).toBe("/usr/bin/zsh");
    expect(defaultShell({ SHELL: "zsh" })).toBe("/bin/sh");
    expect(defaultShell({})).toBe("/bin/sh");
  });
});

const dirs: string[] = [];
async function jobsDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-shell-"));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

async function waitForExit(port: ShellPort, job: ShellJob, timeoutMs = 5000): Promise<ShellJob> {
  const deadline = Date.now() + timeoutMs;
  let current = job;
  while (current.endedAt === null && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
    current = await port.poll(current);
  }
  return current;
}

describe("createShellPort", () => {
  it("runs a command detached and reports its exit code and output", async () => {
    const port = createShellPort({ shell: "/bin/sh", jobsDir: await jobsDir() });
    const job = await port.start({ id: "j1", command: "echo hello; echo oops >&2", cwd: "/tmp", chatId: "c" });
    const done = await waitForExit(port, job);
    expect(done.endedAt).not.toBeNull();
    expect(done.exitCode).toBe(0);
    const tail = await port.readTail(done, 3000);
    expect(tail).toContain("hello");
    expect(tail).toContain("oops");
  });

  it("records a non-zero exit code instead of treating it as a failure to run", async () => {
    const port = createShellPort({ shell: "/bin/sh", jobsDir: await jobsDir() });
    const job = await port.start({ id: "j2", command: "echo before; exit 3", cwd: "/tmp", chatId: "c" });
    const done = await waitForExit(port, job);
    expect(done.exitCode).toBe(3);
    expect(await port.readTail(done, 3000)).toContain("before");
  });

  it("keeps the tail of a long log and names the full file", async () => {
    const port = createShellPort({ shell: "/bin/sh", jobsDir: await jobsDir() });
    const job = await port.start({ id: "j3", command: "seq 1 500", cwd: "/tmp", chatId: "c" });
    const done = await waitForExit(port, job);
    const tail = await port.readTail(done, 200);
    expect(tail.length).toBeLessThan(400);
    expect(tail).toContain("已省略");
    expect(tail).toContain(done.logPath);
    // 尾部而不是开头：结论在最后。
    expect(tail).toContain("500");
  });

  it("gives an interactive command EOF instead of hanging forever", async () => {
    const port = createShellPort({ shell: "/bin/sh", jobsDir: await jobsDir() });
    const job = await port.start({ id: "j4", command: "read line; echo \"got:$line\"", cwd: "/tmp", chatId: "c" });
    const done = await waitForExit(port, job);
    expect(done.endedAt).not.toBeNull();
    expect(await port.readTail(done, 3000)).toContain("got:");
  });

  it("reports a job as finished when the exit file exists, even if the plugin never saw the process", async () => {
    // 模拟插件重启：只有文件，没有内存里的 child。
    const dir = await jobsDir();
    const port = createShellPort({ shell: "/bin/sh", jobsDir: dir });
    const job = await port.start({ id: "j5", command: "true", cwd: "/tmp", chatId: "c" });
    await waitForExit(port, job);
    const revived = createShellPort({ shell: "/bin/sh", jobsDir: dir });
    const adopted = await revived.poll({ ...job, endedAt: null, exitCode: null });
    expect(adopted.endedAt).not.toBeNull();
    expect(adopted.exitCode).toBe(0);
  });

  it("exposes logPath(id) and recovers running, finished, log_only, or missing starting jobs after restart", async () => {
    const dir = await jobsDir();
    const port = createShellPort({ shell: "/bin/sh", jobsDir: dir });
    expect(port.logPath("j-run")).toBe(path.join(dir, "j-run.log"));

    const started = await port.start({
      id: "j-run",
      command: "echo booted; sleep 30",
      cwd: "/tmp",
      chatId: "c",
    });
    expect(started.status).toBe("running");

    const revived = createShellPort({ shell: "/bin/sh", jobsDir: dir });
    try {
      const probe = await revived.probeStarting({
        id: "j-run",
        command: "echo booted; sleep 30",
        cwd: "/tmp",
        chatId: "c",
        startedAt: 100,
        endedAt: null,
        exitCode: null,
        pid: null,
        logPath: revived.logPath("j-run"),
        notified: false,
        status: "starting",
      });
      expect(probe.kind).toBe("recovered");
      expect(probe.job.pid).toEqual(started.pid);
      expect(probe.job.status).toBe("running");
      await vi.waitFor(async () => expect(await revived.readTail(probe.job, 3000)).toContain("booted"));

      expect(await revived.kill(probe.job)).toEqual({ ok: true });
      const exited = await waitForExit(revived, probe.job);
      expect(exited.endedAt).not.toBeNull();
    } finally {
      await port.kill(started);
    }

    // Already exited -> probeStarting returns recovered with endedAt & exitCode
    const doneJob = await port.start({ id: "j-exit", command: "true", cwd: "/tmp", chatId: "c" });
    await waitForExit(port, doneJob);
    const probeExited = await revived.probeStarting({
      ...doneJob,
      endedAt: null,
      exitCode: null,
      pid: null,
      status: "starting",
    });
    expect(probeExited.kind).toBe("recovered");
    expect(probeExited.job.endedAt).not.toBeNull();
    expect(probeExited.job.exitCode).toBe(0);

    // Log file exists without .pid/.exit -> log_only
    const logOnlyPath = revived.logPath("j-logonly");
    await fs.writeFile(logOnlyPath, "early stdout\n", "utf8");
    const probeLogOnly = await revived.probeStarting({
      id: "j-logonly",
      command: "echo hi",
      cwd: "/tmp",
      chatId: "c",
      startedAt: 100,
      endedAt: null,
      exitCode: null,
      pid: null,
      logPath: logOnlyPath,
      notified: false,
      status: "starting",
    });
    expect(probeLogOnly.kind).toBe("log_only");
    expect(await revived.readTail(probeLogOnly.job, 3000)).toContain("early stdout");

    // Neither .exit, .pid, nor .log exists -> missing
    const probeMissing = await revived.probeStarting({
      id: "j-missing",
      command: "echo nope",
      cwd: "/tmp",
      chatId: "c",
      startedAt: 100,
      endedAt: null,
      exitCode: null,
      pid: null,
      logPath: revived.logPath("j-missing"),
      notified: false,
      status: "starting",
    });
    expect(probeMissing.kind).toBe("missing");
    expect(probeMissing.job.endedAt).not.toBeNull();
    expect(probeMissing.job.notified).toBe(true);
  });

  it("refuses kill and marks ended on real PID reuse or prefix collision on Linux", async () => {
    const dir = await jobsDir();
    const revived = createShellPort({ shell: "/bin/sh", jobsDir: dir, platform: "linux", procDir: "/proc" });

    // Real unrelated detached process (no PASEO_FEISHU_JOB=j-reused)
    const unrelated = spawn("/bin/sh", ["-c", "sleep 30"], { detached: true, stdio: "ignore" });
    await new Promise<void>((resolve, reject) => {
      unrelated.once("spawn", () => resolve());
      unrelated.once("error", reject);
    });
    unrelated.unref();
    const unrelatedPid = unrelated.pid!;
    try {
      await fs.writeFile(path.join(dir, "j-reused.pid"), String(unrelatedPid), "utf8");
      await fs.writeFile(revived.logPath("j-reused"), "", "utf8");
      const reusedJob: ShellJob = {
        id: "j-reused",
        command: "sleep 30",
        cwd: "/tmp",
        chatId: "c",
        startedAt: 100,
        endedAt: null,
        exitCode: null,
        pid: null,
        logPath: revived.logPath("j-reused"),
        notified: false,
        status: "starting",
      };

      expect(await revived.kill(reusedJob)).toEqual({ ok: false, reason: "mismatch" });
      expect(() => process.kill(unrelatedPid, 0)).not.toThrow();

      const polled = await revived.poll(reusedJob);
      expect(polled.endedAt).not.toBeNull();
      expect(polled.exitCode).toBeNull();

      const probed = await revived.probeStarting(reusedJob);
      expect(probed.kind).toBe("recovered");
      expect(probed.job.endedAt).not.toBeNull();
      expect(probed.job.exitCode).toBeNull();
    } finally {
      try {
        process.kill(-unrelatedPid, "SIGKILL");
      } catch {}
    }

    // Prefix collision: real job j-pref-10 must not match PASEO_FEISHU_JOB=j-pref-1
    const port = createShellPort({ shell: "/bin/sh", jobsDir: dir, platform: "linux", procDir: "/proc" });
    const prefJob10 = await port.start({ id: "j-pref-10", command: "sleep 30", cwd: "/tmp", chatId: "c" });
    try {
      const wrongPrefix: ShellJob = { ...prefJob10, id: "j-pref-1" };
      expect(await revived.kill(wrongPrefix)).toEqual({ ok: false, reason: "mismatch" });
      expect(() => process.kill(prefJob10.pid!, 0)).not.toThrow();
    } finally {
      await port.kill(prefJob10);
      await waitForExit(port, prefJob10);
    }
  });

  it("refuses kill for recovered jobs on non-Linux or unreadable /proc while keeping same-process kill working", async () => {
    const dir = await jobsDir();
    const darwinPort = createShellPort({
      shell: "/bin/sh",
      jobsDir: dir,
      platform: "darwin",
      procDir: "/nonexistent-proc-dir",
    });
    const liveJob = await darwinPort.start({ id: "j-darwin", command: "sleep 30", cwd: "/tmp", chatId: "c" });
    try {
      const revivedDarwin = createShellPort({
        shell: "/bin/sh",
        jobsDir: dir,
        platform: "darwin",
      });
      expect(await revivedDarwin.kill(liveJob)).toEqual({ ok: false, reason: "unverified" });
      const darwinProbe = await revivedDarwin.probeStarting({ ...liveJob, pid: null, status: "starting" });
      expect(darwinProbe.kind).toBe("log_only");

      const revivedBadProc = createShellPort({
        shell: "/bin/sh",
        jobsDir: dir,
        platform: "linux",
        procDir: path.join(dir, "missing-proc"),
      });
      expect(await revivedBadProc.kill(liveJob)).toEqual({ ok: false, reason: "unverified" });

      // Same-process live child still succeeds on non-Linux via liveChildren
      expect(await darwinPort.kill(liveJob)).toEqual({ ok: true });
      const ended = await waitForExit(darwinPort, liveJob);
      expect(ended.endedAt).not.toBeNull();
    } finally {
      await darwinPort.kill(liveJob);
    }
  });

  it("does not trust liveChildren when child exits during start() awaits before PID reuse", async () => {
    const dir = await jobsDir();
    const fakeProcDir = path.join(dir, "fake-proc");
    await fs.mkdir(fakeProcDir, { recursive: true });
    const realProcessKill = process.kill.bind(process);
    const origOpen = fs.open.bind(fs);
    const sigtermTargets: number[] = [];

    const openSpy = vi.spyOn(fs, "open").mockImplementation(async (filePath, flags, mode) => {
      const handle = await origOpen(filePath, flags, mode);
      const pathStr = String(filePath);
      if (pathStr.endsWith(".log")) {
        const jobId = path.basename(pathStr, ".log");
        const pidFile = path.join(path.dirname(pathStr), `${jobId}.pid`);
        const origClose = handle.close.bind(handle);
        handle.close = async () => {
          const deadline = Date.now() + 5000;
          let recordedPid: number | null = null;
          while (Date.now() < deadline) {
            const raw = await fs.readFile(pidFile, "utf8").catch(() => null);
            if (raw && raw.trim() !== "") {
              const parsed = Number.parseInt(raw.trim(), 10);
              if (Number.isInteger(parsed) && parsed > 0) recordedPid = parsed;
            }
            if (recordedPid !== null) {
              let stillAlive = true;
              try {
                realProcessKill(recordedPid, 0);
              } catch {
                stillAlive = false;
              }
              if (!stillAlive) break;
            }
            await new Promise((r) => setTimeout(r, 10));
          }
          // Let Node deliver ChildProcess exit/close before handle.close() resolves
          await new Promise((r) => setTimeout(r, 25));
          return origClose();
        };
      }
      return handle;
    });

    try {
      const linuxPort = createShellPort({
        shell: "/bin/sh",
        jobsDir: dir,
        platform: "linux",
        procDir: fakeProcDir,
      });
      const linuxJob = await linuxPort.start({
        id: "j-early-exit-linux",
        command: "kill -KILL $$",
        cwd: "/tmp",
        chatId: "c",
      });
      expect(linuxJob.pid).not.toBeNull();
      const linuxPid = linuxJob.pid!;
      await fs.mkdir(path.join(fakeProcDir, String(linuxPid)), { recursive: true });
      await fs.writeFile(path.join(fakeProcDir, String(linuxPid), "environ"), "UNRELATED=1\0", "utf8");

      const darwinDir = await jobsDir();
      const darwinPort = createShellPort({
        shell: "/bin/sh",
        jobsDir: darwinDir,
        platform: "darwin",
      });
      const darwinJob = await darwinPort.start({
        id: "j-early-exit-darwin",
        command: "kill -KILL $$",
        cwd: "/tmp",
        chatId: "c",
      });
      expect(darwinJob.pid).not.toBeNull();
      const darwinPid = darwinJob.pid!;

      openSpy.mockRestore();

      vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: NodeJS.Signals | number) => {
        if (signal === 0 && (pid === linuxPid || pid === darwinPid)) return true;
        if (signal === "SIGTERM" && (pid === -linuxPid || pid === -darwinPid)) {
          sigtermTargets.push(pid);
          return true;
        }
        return realProcessKill(pid, signal);
      }) as typeof process.kill);

      expect(await linuxPort.kill(linuxJob)).toEqual({ ok: false, reason: "mismatch" });
      expect(await darwinPort.kill(darwinJob)).toEqual({ ok: false, reason: "unverified" });
      expect(sigtermTargets).toHaveLength(0);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe("start failures", () => {
  it("reports a missing working directory instead of recording a job that never ends", async () => {
    const port = createShellPort({ shell: "/bin/sh", jobsDir: await jobsDir() });
    await expect(
      port.start({ id: "bad", command: "echo hi", cwd: "/nope/definitely/not/here", chatId: "c" }),
    ).rejects.toThrow();
  });
});
