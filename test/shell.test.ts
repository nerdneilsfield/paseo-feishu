import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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
});

describe("start failures", () => {
  it("reports a missing working directory instead of recording a job that never ends", async () => {
    const port = createShellPort({ shell: "/bin/sh", jobsDir: await jobsDir() });
    await expect(
      port.start({ id: "bad", command: "echo hi", cwd: "/nope/definitely/not/here", chatId: "c" }),
    ).rejects.toThrow();
  });
});
