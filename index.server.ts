import "./server/shim";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createCardBuilders } from "./server/cards";
import { createFeishuChannel } from "./server/channel";
import type { PluginConfig, SessionController } from "./server/contracts";
import { registerNotifications } from "./server/notifications";
import { createPaseoPort } from "./server/paseo";
import { createSession } from "./server/session";
import { createShellPort, defaultShell } from "./server/shell";
import { createFileStore } from "./server/store";
import { idHint, logError, logInfo } from "./server/log";

const LARK_DOMAIN = "https://open.larksuite.com";
const DEFAULT_PASEO_URL = "ws://127.0.0.1:6767/ws";

/** 空或 "feishu" 用 SDK 默认（国内）；"lark" 为国际版；其余当作完整 URL（私有部署）。 */
function resolveDomain(value: string | undefined): string | undefined {
  const v = value?.trim();
  if (!v || v.toLowerCase() === "feishu") return undefined;
  return v.toLowerCase() === "lark" ? LARK_DOMAIN : v;
}

const LEGACY_ENV_RENAMES = [
  ["FEISHU_APP_ID", "PASEO_FEISHU_APP_ID"],
  ["FEISHU_APP_SECRET", "PASEO_FEISHU_APP_SECRET"],
  ["FEISHU_OWNER_OPEN_ID", "PASEO_FEISHU_OWNER_OPEN_ID"],
] as const;

const REQUIRED_ENV = [
  "PASEO_FEISHU_APP_ID",
  "PASEO_FEISHU_APP_SECRET",
  "PASEO_FEISHU_OWNER_OPEN_ID",
] as const;

/** 缺任何必需项或仍沿用已废弃旧名时都明确报错，不退化为无鉴权或空运行。 */
export function readConfig(env: NodeJS.ProcessEnv): PluginConfig {
  const legacy = LEGACY_ENV_RENAMES.filter(
    ([oldKey, newKey]) => Boolean(env[oldKey]?.trim()) && !env[newKey]?.trim(),
  );
  if (legacy.length > 0) {
    throw new Error(
      `paseo-feishu: legacy env var(s) are no longer supported; rename: ${legacy.map(([o, n]) => `${o} -> ${n}`).join(", ")}`,
    );
  }
  const missing = REQUIRED_ENV.filter((k) => !env[k]?.trim());
  if (missing.length > 0) {
    throw new Error(`paseo-feishu: missing required env: ${missing.join(", ")}`);
  }
  const feishuDomain = resolveDomain(env.FEISHU_DOMAIN);
  const home = env.PASEO_HOME ?? join(homedir(), ".paseo");
  return {
    feishuAppId: env.PASEO_FEISHU_APP_ID!.trim(),
    feishuAppSecret: env.PASEO_FEISHU_APP_SECRET!.trim(),
    ...(feishuDomain ? { feishuDomain } : {}),
    ownerOpenId: env.PASEO_FEISHU_OWNER_OPEN_ID!.trim(),
    paseoUrl: env.PASEO_URL || DEFAULT_PASEO_URL,
    paseoPassword: env.PASEO_PASSWORD || undefined,
    stateFile: env.STATE_FILE || join(home, "plugins-data", "paseo-feishu", "state.json"),
  };
}

// contribute 同步返回清理回调（类型为 PluginCleanup），Paseo 宿主在停机时等待其返回的 Promise（plugin-process.ts:534 / runtime.ts:1693）。
export default function contribute(server: PluginServerContext): () => Promise<void> {
  let config: PluginConfig;
  try {
    config = readConfig(process.env);
  } catch (err) {
    logError("config", err);
    return async () => {};
  }

  logInfo("startup.config.loaded", {
    appId: idHint(config.feishuAppId),
    ownerId: idHint(config.ownerOpenId),
    domain: config.feishuDomain ?? "https://open.feishu.cn",
    paseoPasswordSet: Boolean(config.paseoPassword),
    stateFile: config.stateFile,
  });

  const cards = createCardBuilders();
  const paseo = createPaseoPort(config);
  const channel = createFeishuChannel(config);
  const store = createFileStore(config.stateFile);

  let session: SessionController | null = null;
  let stopped = false;
  let cleanupPromise: Promise<void> | null = null;

  const shell = createShellPort({
    shell: defaultShell(process.env),
    jobsDir: join(dirname(config.stateFile), "jobs"),
  });

  registerNotifications(server, { session: () => session });

  const sessionReady: Promise<SessionController | null> = (async () => {
    // 非阻塞启动 Paseo 连接（由 paseo.onConnectionState 自动驱动观测），再载入 session 并启动飞书通道。
    void paseo.connect();
    logInfo("startup.session.loading", { stateFile: config.stateFile });
    const created = await createSession({
      ownerOpenId: config.ownerOpenId,
      store,
      paseo,
      feishu: channel.port,
      cards,
      shell,
      defaultCwd: process.cwd(),
    });
    if (stopped) {
      return created;
    }
    session = created;
    logInfo("startup.session.ready", { agentId: idHint(created.currentScope()?.agentId) });
    await channel.start(created);
    if (stopped) {
      await channel.stop().catch((err) => logError("shutdown.channel", err));
      return created;
    }
    logInfo("startup.ready", { paseoConnected: paseo.isReady() });
    return created;
  })().catch((err) => {
    logError("startup.failed", err);
    return null;
  });

  return () => {
    if (cleanupPromise) return cleanupPromise;
    stopped = true;
    logInfo("shutdown.started");
    cleanupPromise = Promise.allSettled([
      channel.stop(),
      (async () => {
        const activeSession = session ?? (await sessionReady);
        await activeSession?.close();
        await paseo.close();
      })(),
    ]).then(() => undefined);
    return cleanupPromise;
  };
}
