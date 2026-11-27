import { promises as fs } from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import { emptyState, RECORD_LIMIT, SHELL_JOB_LIMIT, StoreCorruptError } from "./contracts.js";
import type { PersistedState, Store } from "./contracts.js";

const bindingSchema = z.object({
  chatId: z.string(),
  openId: z.string(),
  agentId: z.string().nullable(),
  bindingRevision: z.number().int().nonnegative(),
  pickerMessageId: z.string().nullable(),
  pickerRevision: z.number().int().nonnegative(),
  pickerWorkspaceId: z.string().nullable().optional(),
});

const deliverySchema = z.object({
  state: z.enum(["claimed", "accepted", "rejected", "unknown"]),
  at: z.number(),
});

const queuedSchema = z.object({
  id: z.string(),
  text: z.string(),
  behavior: z.enum(["steer", "interrupt"]),
  at: z.number(),
});

const inFlightSchema = queuedSchema.extend({
  clientMessageId: z.string().optional(),
  origin: z.enum(["queue", "direct_immediate"]).optional(),
});

const shellJobSchema = z.object({
  id: z.string(),
  command: z.string(),
  cwd: z.string(),
  chatId: z.string(),
  startedAt: z.number(),
  endedAt: z.number().nullable(),
  exitCode: z.number().nullable(),
  pid: z.number().nullable(),
  logPath: z.string(),
  notified: z.boolean(),
  status: z.enum(["starting", "running"]).optional(),
});

const pendingShellSchema = z.object({
  id: z.string(),
  command: z.string(),
  cwd: z.string(),
  chatId: z.string(),
  risk: z.string(),
  at: z.number(),
});

const stateSchema = z.object({
  version: z.literal(1),
  binding: bindingSchema.nullable(),
  queue: z.record(z.string(), z.array(queuedSchema)).optional(),
  inFlight: z.record(z.string(), inFlightSchema).optional(),
  sendBehavior: z.enum(["steer", "interrupt", "queue"]).optional(),
  shellJobs: z.array(shellJobSchema).optional(),
  shellPending: pendingShellSchema.nullable().optional(),
  deliveries: z.record(z.string(), deliverySchema),
  notified: z.array(z.object({ key: z.string(), at: z.number() })),
  decidedPermissions: z.record(
    z.string(),
    z.object({
      decision: z.enum(["allow", "deny", "answered", "resolved_elsewhere", "unconfirmed"]),
      at: z.number(),
    }),
  ),
});

function takeNewestRecord<T>(
  rec: Record<string, T>,
): Record<string, T> {
  return Object.fromEntries(Object.entries(rec).slice(-RECORD_LIMIT));
}

function trimState(state: PersistedState): PersistedState {
  return {
    version: 1,
    binding: state.binding ? { ...state.binding, pickerWorkspaceId: state.binding.pickerWorkspaceId ?? null } : null,
    queue: state.queue,
    inFlight: state.inFlight,
    sendBehavior: state.sendBehavior,
    shellJobs: state.shellJobs.slice(-SHELL_JOB_LIMIT),
    shellPending: state.shellPending,
    deliveries: takeNewestRecord(state.deliveries),
    notified: state.notified.slice(-RECORD_LIMIT),
    decidedPermissions: takeNewestRecord(state.decidedPermissions),
  };
}

let tmpSeq = 0;

export function createFileStore(filePath: string): Store {
  return {
    async load(): Promise<PersistedState> {
      let raw: string;
      try {
        raw = await fs.readFile(filePath, "utf8");
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return emptyState();
        throw err;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        throw new StoreCorruptError(filePath, err);
      }
      const checked = stateSchema.safeParse(parsed);
      if (!checked.success) throw new StoreCorruptError(filePath, checked.error);
      // 旧状态文件没有 queue / inFlight 字段：补成空容器，不要让升级后第一次启动失败。
      return {
        ...checked.data,
        queue: checked.data.queue ?? {},
        inFlight: checked.data.inFlight ?? {},
        sendBehavior: checked.data.sendBehavior ?? "queue",
        shellJobs: checked.data.shellJobs ?? [],
        shellPending: checked.data.shellPending ?? null,
        binding: checked.data.binding
          ? { ...checked.data.binding, pickerWorkspaceId: checked.data.binding.pickerWorkspaceId ?? null }
          : null,
      };
    },

    async save(state: PersistedState): Promise<void> {
      const data = JSON.stringify(trimState(state));
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      const tmp = `${filePath}.${process.pid}.${tmpSeq++}.tmp`;
      try {
        const fh = await fs.open(tmp, "w", 0o600);
        try {
          await fh.writeFile(data, "utf8");
          await fh.sync();
        } finally {
          await fh.close();
        }
        await fs.rename(tmp, filePath);
      } catch (err) {
        await fs.unlink(tmp).catch(() => {});
        throw err;
      }
    },
  };
}
