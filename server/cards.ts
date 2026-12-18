import { randomUUID } from "node:crypto";
import { excerpt } from "./history.js";
import { questionCardMode, resolveDismissLabel } from "./permissions.js";
import type {
  AgentStatus,
  AgentSummary,
  CardBuilders,
  Destination,
  SendBehavior,
  FeishuCard,
  PendingShellCommand,
  QuestionItem,
} from "./contracts.js";

// 飞书 Card JSON Schema 2.0 卡片构造器。
// 只做展示（排序、分页、按钮 value 装配）；一切语义校验由 session 层完成。
// CardKit 真机渲染未验证，见最终报告。

const CARD = { schema: "2.0", config: { update_multi: true } };
const PAGE_SIZE = 5;
/** 总览里最多列几个空闲会话，其余交给选择卡。 */
const OVERVIEW_IDLE_LIMIT = 8;
/** 总览里的标题上限：一行同时要有状态、provider、目录和时间。 */
const OVERVIEW_TITLE_LIMIT = 28;

const STATUS_TEXT: Record<AgentStatus, string> = {
  running: "运行中",
  idle: "空闲",
  error: "异常",
  closed: "已关闭",
  initializing: "启动中",
  unknown: "未知",
};

/** 只有这两个阶段是在跑；其余阶段没有正文就是真的没有。 */
const IN_PROGRESS = new Set(["处理中", "正在使用工具"]);

/** 回复卡标题配色只表达「要不要你动手」，其余保持中性。 */
const PHASE_TEMPLATE: Record<string, string> = {
  "处理中": "blue",
  "正在使用工具": "blue",
  "等待授权": "orange",
  "等待回答": "orange",
  "等待回答（请回 Paseo）": "orange",
  "已完成": "green",
  "失败": "red",
  "已取消": "grey",
};

function md(content: string): Record<string, unknown> {
  return { tag: "markdown", content };
}

function button(
  content: string,
  value: Record<string, unknown>,
  type = "default",
): Record<string, unknown> {
  // SDK 只取 value 前 128 个字符去重，revision 必须在长 ID 前面。
  // Card JSON 2.0 回传按钮值的位置是 behaviors，不是 1.0 的顶层 value。
  // 顶层 value 不会出现在 card.action.trigger 里，按钮点了等于没带动作。
  return {
    tag: "button",
    text: { tag: "plain_text", content },
    type,
    width: "fill",
    behaviors: [{ type: "callback", value: { revision: randomUUID(), ...value } }],
  };
}

function submitButton(
  content: string,
  value: Record<string, unknown>,
  type = "primary",
  name = "submit_btn",
): Record<string, unknown> {
  return {
    tag: "button",
    name,
    text: { tag: "plain_text", content },
    type,
    width: "fill",
    form_action_type: "submit",
    behaviors: [{ type: "callback", value: { revision: randomUUID(), ...value } }],
  };
}

function truncateLabel(text: string, limit: number): string {
  const clean = oneLine(text);
  if (clean.length <= limit) return clean;
  return `${clean.slice(0, Math.max(1, limit - 1))}…`;
}

function formatQuestionBlock(q: QuestionItem, index?: number): string {
  const header = oneLine(q.header);
  const title = header ? `**${header}**` : "**提问**";
  const numbered = index !== undefined ? `${index + 1}. ${title}` : title;
  const prompt = q.question.trim();
  const lines = [numbered];
  if (prompt) lines.push(prompt);
  const withDesc = q.options.filter((o) => o.description && o.description.trim().length > 0);
  if (withDesc.length > 0) {
    for (const o of withDesc) {
      lines.push(`- **${oneLine(o.label)}**：${oneLine(o.description!)}`);
    }
  }
  return lines.join("\n");
}

function actionRows(buttons: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  const rows: Array<Record<string, unknown>> = [];
  for (let i = 0; i < buttons.length; i += 2) {
    rows.push({
      tag: "column_set",
      flex_mode: "none",
      columns: buttons.slice(i, i + 2).map(btn => ({
        tag: "column",
        width: "weighted",
        weight: 1,
        elements: [btn],
      })),
    });
  }
  return rows;
}

function link(label: string, destination: Destination, primary = false) {
  return button(label, { action: "navigate", destination }, primary ? "primary" : "default");
}

function behaviorMenu(current: SendBehavior) {
  const choice = (label: string, value: SendBehavior) =>
    button(label, { action: "set_behavior", value }, current === value ? "primary" : "default");
  return [
    md("会话忙时如何处理新消息？蓝色为当前方式。"),
    ...actionRows([
      choice("排队 · 结束后发送", "queue"),
      choice("插入 · 继续本轮", "steer"),
      choice("打断 · 停止本轮", "interrupt"),
      link("返回帮助", "help"),
    ]),
  ];
}

function navigation(current: Destination) {
  return actionRows([
    link("返回帮助", "help"),
    current === "sessions" ? link("当前状态", "status") :
      current === "status" || current === "overview" || current === "queue" || current === "jobs"
        ? link("刷新", current) : link("选择会话", "sessions"),
  ]);
}

function panel(title: string, content: string) {
  return {
    tag: "collapsible_panel", expanded: false,
    header: { title: { tag: "plain_text", content: title } },
    elements: [md(content)],
  };
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

/**
 * fork 出来的 agent 标题就是它的第一条用户消息，也就是整段 <chat-history-summary> 原文。
 * 那种标题不能直接当卡片标题：既不是给人看的，又长到占满一屏。
 */
const SYNTHETIC_TITLE = /<(chat-history-summary|system)[^>]*>/i;
const TITLE_LIMIT = 60;

export function displayTitle(raw: string | null | undefined, fallback: string, limit = TITLE_LIMIT): string {
  const text = oneLine(raw ?? "");
  if (!text) return fallback;
  if (SYNTHETIC_TITLE.test(text)) return fallback;
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

function formatTime(ts: number): string {
  if (ts <= 0) return "—";
  const d = new Date(ts);
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function formatBytes(bytes: number): string {
  if (bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / 1024 ** i;
  return `${value >= 10 || i === 0 ? Math.round(value) : value.toFixed(1)} ${units[i]}`;
}

function formatDuration(ms: number): string {
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec} 秒`;
  if (sec < 3600) return `${Math.floor(sec / 60)} 分钟`;
  if (sec < 86_400) return `${Math.floor(sec / 3600)} 小时`;
  return `${Math.floor(sec / 86_400)} 天`;
}

/** 活动时间读相对值：判断「新不新」时不需要换算日期。 */
function formatRelative(ts: number, now: number): string {
  if (ts <= 0) return "—";
  const diff = Math.max(0, now - ts);
  if (diff < 10_000) return "刚刚";
  if (diff < 60_000) return `${Math.floor(diff / 1_000)} 秒前`;
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return `${Math.floor(diff / 86_400_000)} 天前`;
}

/** 当前绑定置顶，其余按 lastActivityAt 倒序、相同时间按 id 排序。 */
function sortAgents(agents: AgentSummary[], currentAgentId: string | null): AgentSummary[] {
  return [...agents].sort((a, b) => {
    const ac = a.id === currentAgentId ? 0 : 1;
    const bc = b.id === currentAgentId ? 0 : 1;
    if (ac !== bc) return ac - bc;
    if (a.lastActivityAt !== b.lastActivityAt) return b.lastActivityAt - a.lastActivityAt;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

function agentLine(a: AgentSummary, now: number): string {
  const title = displayTitle(a.title, a.id.slice(0, 8));
  return `**${title}**\n${oneLine(a.provider)} · ${STATUS_TEXT[a.status]}\n目录：${oneLine(a.cwdLabel)}\n最近活动：${formatRelative(a.lastActivityAt, now)}`;
}

/** 选择卡的一行：标题加元数据。一行一条，免得每个会话占两屏。 */
function agentRow(a: AgentSummary, now: number): string {
  const meta = [oneLine(a.provider), STATUS_TEXT[a.status], oneLine(a.cwdLabel), formatRelative(a.lastActivityAt, now)];
  return `**${displayTitle(a.title, a.id.slice(0, 8))}**\n${meta.join(" · ")}`;
}

function splitRow(content: Record<string, unknown>, action: Record<string, unknown>): Record<string, unknown> {
  return {
    tag: "column_set",
    flex_mode: "none",
    columns: [
      { tag: "column", width: "weighted", weight: 4, elements: [content] },
      { tag: "column", width: "weighted", weight: 1, elements: [action] },
    ],
  };
}

export function createCardBuilders(now: () => number = Date.now): CardBuilders {
  return {
    reply(input) {
      const busy = IN_PROGRESS.has(input.phase);
      const empty = busy ? "等待公开进展…" : "暂无公开助手内容";
      return {
        ...CARD,
        header: {
          title: { tag: "plain_text", content: `Paseo · ${input.phase}` },
          template: PHASE_TEMPLATE[input.phase] ?? "grey",
        },
        body: {
          elements: [
            // 身份行在前、正文在后：手机上一眼就知道这是哪个会话的哪一轮。
            md(`**${displayTitle(input.title, "当前会话")}**`),
            ...(input.reason ? [md(`原因：${input.reason}`)] : []),
            ...(input.text.length > 1600
              ? [md(busy ? "…" + input.text.slice(-280) : input.text.slice(0, 280) + "…"), panel("展开回复 · " + input.text.length + " 字", input.text)]
              : [md(input.text || empty)]),
            ...(input.tools?.length ? [panel("近期工具 · " + input.tools.length, input.tools.join("\n"))] : []),
            ...(input.incomplete ? [md("进展不完整，请回 Paseo 核对完整内容。")] : []),
            // 时间放到末尾：它不决定用户下一步做什么，不该占第一屏。
            md(`最近事件：${formatRelative(input.updatedAt, now())}`),
          ],
        },
      };
    },
    help({ commands, queue, behavior, jobs }) {
      let title = "帮助";
      let elements;
      if (jobs !== undefined) {
        title = "Shell 任务";
        elements = [md(jobs), ...navigation("jobs")];
      } else if (behavior) {
        title = "忙时处理";
        elements = behaviorMenu(behavior);
      } else if (queue !== undefined) {
        title = "消息队列";
        elements = [md(queue), ...navigation("queue")];
      } else if (commands) {
        title = "命令说明";
        elements = [
          md([
            "`/help` 打开帮助",
            "`/sessions` 选择会话",
            "`/overview` 查看 paseo 与宿主机状态",
            "`/status` 查看当前会话",
            "`/behavior` 查看或切换忙时处置方式",
            "`/queue` 查看排队中的消息",
            "`/shell` 在宿主机上跑命令",
            "`/history` 最近历史",
            "`/history more` 更早历史",
          ].join("\n")),
          md("绑定后，普通文字会发送到当前会话。"),
          ...navigation("commands"),
        ];
      } else {
        elements = [
          md("**会话** · 绑定后，普通文字会发送到当前会话。"),
          ...actionRows([
            link("选择会话", "sessions", true), link("当前状态", "status"),
            link("最近历史", "history"), link("消息队列", "queue"),
          ]),
          md("**管理**"),
          ...actionRows([
            link("忙时处理", "behavior"), link("运行总览", "overview"),
            link("命令说明", "commands"), link("Shell 任务", "jobs"),
          ]),
        ];
      }
      return {
        ...CARD,
        header: { title: { tag: "plain_text", content: "Paseo · " + title }, template: "grey" },
        body: { elements },
      };
    },
    history({ agent, messages, hasOlder }) {
      const heading = excerpt(agentLine(agent, now()), 500);
      const elements = [md(heading)];
      for (const message of messages) {
        const label = `**${message.role === "user" ? "用户" : "助手"}** · ${formatTime(Date.parse(message.timestamp))}\n`;
        elements.push(md(label + message.text));
      }
      if (!messages.length) elements.push(md("本次扫描范围没有用户或助手消息。"));
      const value = { action: "history_page" };
      // 「更早」是主操作，放在第一个；没有更早时只留「回到最新」。
      elements.push(...actionRows([
        ...(hasOlder ? [button("更早", { latest: false, ...value }, "primary")] : []),
        button("回到最新", { latest: true, ...value }),
      ]));
      elements.push(...navigation("history"));
      return {
        ...CARD,
        header: { title: { tag: "plain_text", content: "Paseo · 会话历史（摘录）" }, template: "grey" },
        body: { elements },
      };
    },
    overview(input) {
      const { agents, currentAgentId, boundChatId, status } = input;
      const { daemon, daemonError, host, paseoConnected, pluginRssBytes } = status;
      const elements: Array<Record<string, unknown>> = [];

      // ── daemon ──
      elements.push(md("**Paseo daemon**"));
      if (daemon === null) {
        elements.push(md(`⚠️ 读不到状态：${oneLine(daemonError ?? "未知原因")}`));
      } else {
        const started = daemon.startedAt ? Date.parse(daemon.startedAt) : NaN;
        const up = Number.isNaN(started) ? "—" : formatDuration(now() - started);
        const down = daemon.providers.filter((p) => !p.available);
        elements.push(md([
          `${oneLine(daemon.version ?? "未知版本")} · pid ${daemon.pid} · 已运行 ${up}`,
          `监听：${oneLine(daemon.listen ?? "—")}`,
          daemon.relay?.enabled ? `中继：${oneLine(daemon.relay.endpoint)}` : "中继：未启用",
          down.length === 0
            ? `provider：${daemon.providers.length} 个全部可用`
            : `provider：⚠️ ${down.map((p) => oneLine(p.provider)).join("、")} 不可用`,
        ].join("\n")));
        // 只有不可用时才把错误原文摊开：正常时这些是噪音。
        for (const p of down) elements.push(md(`\`${oneLine(p.provider)}\`：${oneLine(p.error ?? "无详细信息")}`));
      }
      // 插件自己的连接状态和 daemon 存活是两件事：这个区别直接决定能不能发消息。
      elements.push(md(paseoConnected ? "插件连接：已连接" : "插件连接：⚠️ 未连接，消息发不出去"));

      // ── 宿主 ──
      elements.push(md("**宿主机**"));
      const memUsed = host.totalMemBytes - host.freeMemBytes;
      const memPct = host.totalMemBytes > 0 ? Math.round((memUsed / host.totalMemBytes) * 100) : 0;
      elements.push(md([
        `${oneLine(host.hostname)} · ${oneLine(host.platform)} · ${host.cpuCount} 核`,
        `负载：${host.loadAvg.map((v) => v.toFixed(2)).join(" / ")}（1/5/15 分钟）`,
        `内存：${formatBytes(memUsed)} / ${formatBytes(host.totalMemBytes)}（${memPct}%）`,
        `开机：${formatDuration(host.uptimeSec * 1000)}`,
        `插件内存：${formatBytes(pluginRssBytes)}`,
      ].join("\n")));

      // ── 会话 ──
      const live = agents.filter((a) => !a.archived);
      const waiting = live.filter((a) => a.pendingCount > 0);
      const running = live.filter((a) => a.pendingCount === 0 && a.status === "running");
      const idle = live.filter((a) => a.pendingCount === 0 && a.status !== "running");
      elements.push(md("**会话**"));
      const summary = [
        `${live.length} 个`,
        waiting.length > 0 ? `**${waiting.length} 个待你处理**` : null,
        running.length > 0 ? `${running.length} 个运行中` : null,
        idle.length > 0 ? `${idle.length} 个空闲` : null,
      ].filter(Boolean).join(" · ");
      elements.push(md(summary));

      const line = (a: AgentSummary): string => {
        const marks: string[] = [];
        if (a.id === currentAgentId) marks.push("**当前**");
        if (a.pendingCount > 0) marks.push(`⚠️ 待处理 ${a.pendingCount}`);
        else marks.push(STATUS_TEXT[a.status]);
        marks.push(oneLine(a.provider), oneLine(a.cwdLabel), formatRelative(a.lastActivityAt, now()));
        // 总览一行要塞下标题加四项元数据，标题必须比别处更短。
        return `**${displayTitle(a.title, a.id.slice(0, 8), OVERVIEW_TITLE_LIMIT)}** · ${marks.join(" · ")}`;
      };
      // 需要你动手的必须全部列出；空闲的只取最近的几个，其余交给选择卡。
      for (const a of waiting) elements.push(md(line(a)));
      for (const a of [...running, ...idle].slice(0, OVERVIEW_IDLE_LIMIT)) elements.push(md(line(a)));
      const restCount = running.length + idle.length - Math.min(running.length + idle.length, OVERVIEW_IDLE_LIMIT);
      if (restCount > 0) elements.push(md(`另有 ${restCount} 个未展开，用「选择会话」查看。`));
      if (live.length === 0) elements.push(md("目前没有会话。请先在 Paseo 创建会话。"));
      if (boundChatId === null) elements.push(md("尚未绑定会话；选择会话后才能发消息。"));

      elements.push(...actionRows([
        button("刷新", { action: "navigate", destination: "overview" }, "primary"),
        button("选择会话", { action: "navigate", destination: "sessions" }),
      ]));
      elements.push(...navigation("overview"));
      // 有问题才用醒目色：待处理、daemon 读不到、provider 挂了都算。
      const degraded = daemon === null || !paseoConnected || (daemon?.providers ?? []).some((p) => !p.available);
      return {
        ...CARD,
        header: {
          title: { tag: "plain_text", content: "Paseo · 状态" },
          template: waiting.length > 0 || degraded ? "orange" : "grey",
        },
        body: { elements },
      };
    },
    shellResult(input) {
      const { job, output } = input;
      const running = job.endedAt === null;
      const failed = job.exitCode !== null && job.exitCode !== 0;
      // 配色只回答「成没成」：跑着是蓝，成功绿，非零退出红，没退出码是橙。
      const template = running ? "blue" : failed ? "red" : job.exitCode === null ? "orange" : "green";
      const state = running
        ? "运行中"
        : job.exitCode === null
          ? "已结束（没有退出码，可能被信号终止）"
          : `退出码 ${job.exitCode}`;
      const duration = formatDuration((job.endedAt ?? now()) - job.startedAt);
      const code = (text: string) => "```\n" + text + "\n```";
      const body = output.trim() === "" ? "（没有输出）" : output;
      return {
        ...CARD,
        header: { title: { tag: "plain_text", content: `Paseo · shell #${job.id}` }, template },
        body: { elements: [
          md(`**${state}** · ${duration} · \`${oneLine(job.cwd)}\``),
          md(`\`\`\`\n${job.command}\n\`\`\``),
          ...(body.length > 800
            ? [md("输出末尾\n" + code(body.slice(-400))), panel("展开输出摘录", code(body))]
            : [md(code(body))]),
          ...(running ? [] : [md(`完整日志：\`${job.logPath}\``)]),
        ] },
      };
    },

    shellConfirm(input) {
      const { pending, connected } = input;
      return {
        ...CARD,
        header: { title: { tag: "plain_text", content: "Paseo · 确认执行" }, template: "orange" },
        body: { elements: [
          md(`**${pending.risk}**\n命令不可恢复或影响面较大，确认后才会执行。`),
          md(`\`\`\`\n${pending.command}\n\`\`\``),
          md(`工作目录：\`${oneLine(pending.cwd)}\``),
          ...actionRows([
            button("执行", { action: "shell_confirm", id: pending.id }, "primary"),
            button("取消", { action: "shell_cancel", id: pending.id }),
          ]),
          ...(connected ? [] : [md("⚠️ Paseo 未连接；shell 命令不经过 Paseo，仍可执行。")]),
        ] },
      };
    },

    workspacePicker(input) {
      const { workspaces, page, pickerRevision, currentAgentId, connected } = input;
      const totalPages = Math.max(1, Math.ceil(workspaces.length / PAGE_SIZE));
      const safePage = Math.min(Math.max(0, page), totalPages - 1);
      const items = workspaces.slice(safePage * PAGE_SIZE, safePage * PAGE_SIZE + PAGE_SIZE);

      const elements: Array<Record<string, unknown>> = [];
      if (!connected) elements.push(md("⚠️ Paseo 未连接，操作不可用"));
      else if (workspaces.length === 0) elements.push(md("目前没有 workspace。请先在 Paseo 创建。"));

      for (const w of items) {
        const total = w.agents.length;
        const pending = w.agents.reduce((n, a) => n + a.pendingCount, 0);
        const running = w.agents.filter((a) => a.status === "running").length;
        const holdsCurrent = currentAgentId !== null && w.agents.some((a) => a.id === currentAgentId);
        const meta = [
          w.projectName || null,
          `${total} 个会话`,
          running > 0 ? `${running} 运行中` : null,
          pending > 0 ? `⚠️ ${pending} 待处理` : null,
          holdsCurrent ? "**当前**" : null,
        ].filter(Boolean).join(" · ");
        elements.push(splitRow(
          md(`**${oneLine(w.name)}**\n${meta}`),
          button("展开", { action: "select_workspace", workspaceId: w.id, pickerRevision }, "primary"),
        ));
      }

      const pager: Array<Record<string, unknown>> = [];
      if (safePage > 0) pager.push(button("上一页", { action: "page_agents", page: safePage - 1, pickerRevision }));
      if (safePage < totalPages - 1) pager.push(button("下一页", { action: "page_agents", page: safePage + 1, pickerRevision }));
      pager.push(button("刷新", { action: "refresh_agents", pickerRevision, page: safePage }));
      if (totalPages > 1) elements.push(md(`第 ${safePage + 1}/${totalPages} 页`));
      if (pager.length > 0) elements.push(...actionRows(pager));
      elements.push(...navigation("sessions"));

      return {
        ...CARD,
        header: {
          title: { tag: "plain_text", content: "Paseo · 选择 workspace" },
          template: connected ? "grey" : "orange",
        },
        body: { elements },
      };
    },

    sessionPicker(input) {
      const { workspace, workspaces, pickerRevision, currentAgentId, connected } = input;
      const elements: Array<Record<string, unknown>> = [
        md(`**${oneLine(workspace.name)}**${workspace.projectName ? ` · ${oneLine(workspace.projectName)}` : ""}\n${workspace.agents.length} 个会话`),
      ];
      if (workspace.agents.length === 0) {
        elements.push(md("这个 workspace 下还没有会话。"));
      }
      for (const a of workspace.agents) {
        const isCurrent = a.id === currentAgentId;
        const state = a.pendingCount > 0 ? `⚠️ 待处理 ${a.pendingCount}` : STATUS_TEXT[a.status];
        const marks = [oneLine(a.provider), state, oneLine(a.cwdLabel), formatRelative(a.lastActivityAt, now())];
        elements.push(splitRow(
          md(`**${displayTitle(a.title, a.id.slice(0, 8), OVERVIEW_TITLE_LIMIT)}**\n${marks.join(" · ")}`),
          isCurrent ? md("当前") : button("切换", { action: "select_agent", agentId: a.id, pickerRevision }, "primary"),
        ));
      }
      elements.push(...actionRows([
        button("返回 workspace", { action: "back_workspaces", pickerRevision, page: Math.max(0, Math.floor(workspaces.indexOf(workspace) / PAGE_SIZE)) }),
        button("刷新", { action: "refresh_agents", pickerRevision }),
      ]));
      elements.push(...navigation("sessions"));
      return {
        ...CARD,
        header: {
          title: { tag: "plain_text", content: "Paseo · 选择会话" },
          template: connected ? "grey" : "orange",
        },
        body: { elements },
      };
    },

    current(input) {
      const { agent } = input;
      return {
        ...CARD,
        header: {
          title: { tag: "plain_text", content: "Paseo · 当前会话" },
          template: "grey",
        },
        body: {
          elements: [
            md(agentLine(agent, now())),
            md("后续消息将发送到此会话。"),
            ...actionRows([link("选择会话", "sessions"), link("最近历史", "history")]),
            ...navigation("status"),
          ],
        },
      };
    },

    permission(input) {
      const { permission, agentTitle, actions } = input;
      const shortId =
        permission.requestId.length > 12
          ? `…${permission.requestId.slice(-8)}`
          : permission.requestId;
      const headerTitle =
        permission.kind === "plan"
          ? "Paseo · 计划审阅"
          : permission.kind === "mode"
            ? "Paseo · 模式切换"
            : "Paseo · 审批请求";

      const actionButtons: Array<Record<string, unknown>> = [];
      const hasExplicitPrimaryAllow = actions.some(
        (a) => a.action.behavior === "allow" && a.action.variant === "primary",
      );
      const firstAllowIndex = actions.findIndex((a) => a.action.behavior === "allow");
      actions.forEach((item, index) => {
        // 拒绝是安全退出，不用红色 danger 或主按钮强调；强调留给执行动作。
        const isPrimary =
          item.action.behavior === "allow" &&
          (hasExplicitPrimaryAllow
            ? item.action.variant === "primary"
            : index === firstAllowIndex);
        // t 放最前面：确保短 token 落在 @larksuite/channel 128 字符去重键前缀内。
        actionButtons.push(
          button(
            truncateLabel(item.action.label, 40),
            { t: item.token, action: "permission_action" },
            isPrimary ? "primary" : "default",
          ),
        );
      });

      const elements: Array<Record<string, unknown>> = [
        md(`**${displayTitle(agentTitle, "当前会话")}**`),
        md(permission.summary),
      ];
      if (permission.kind === "plan" && permission.planText) {
        elements.push(md(permission.planText));
      }
      elements.push(...actionRows(actionButtons));
      elements.push(md(`请求 ${shortId}`));

      return {
        ...CARD,
        header: {
          title: { tag: "plain_text", content: headerTitle },
          template: "orange",
        },
        body: { elements },
      };
    },

    question(input) {
      const { permission, agentTitle, optionTokens = [], submitToken, dismissToken, validationError } = input;
      const questions = permission.questions ?? [];
      const mode = questionCardMode(questions);
      const shortId =
        permission.requestId.length > 12
          ? `…${permission.requestId.slice(-8)}`
          : permission.requestId;

      const elements: Array<Record<string, unknown>> = [
        md(`**${displayTitle(agentTitle, "当前会话")}**`),
        ...(validationError ? [md(`⚠️ ${validationError}`)] : []),
      ];

      if (mode === "buttons" || mode === "buttons_with_other") {
        const q = questions[0]!;
        elements.push(md(formatQuestionBlock(q)));
        const optBtns = q.options.map((opt, idx) =>
          button(truncateLabel(opt.label, 40), {
            t: optionTokens[idx] ?? "",
            action: "question_option",
          }),
        );
        elements.push(...actionRows(optBtns));
        if (mode === "buttons_with_other") {
          // form 必须置于 body.elements 顶层，不能嵌套在 column_set 内。
          elements.push({
            tag: "form",
            name: "question_other_form",
            elements: [
              {
                tag: "input",
                name: "q0_txt",
                placeholder: {
                  tag: "plain_text",
                  content: truncateLabel(q.placeholder || "其他（自定义回答）", 60),
                },
                width: "fill",
                required: true,
              },
              submitButton(
                "提交自定义回答",
                { t: submitToken ?? "", action: "question_submit" },
                "default",
              ),
            ],
          });
        }
      } else {
        const formElements: Array<Record<string, unknown>> = [];
        questions.forEach((q, idx) => {
          formElements.push(md(formatQuestionBlock(q, questions.length > 1 ? idx : undefined)));
          if (q.options.length > 0) {
            formElements.push({
              tag: q.multiSelect ? "multi_select_static" : "select_static",
              name: `q${idx}_sel`,
              placeholder: {
                tag: "plain_text",
                content: q.multiSelect ? "请选择（可多选）…" : "请选择…",
              },
              width: "fill",
              required: !q.allowOther,
              options: q.options.map((opt, optIdx) => ({
                text: { tag: "plain_text", content: truncateLabel(opt.label, 60) },
                value: String(optIdx),
              })),
            });
          }
          if (q.options.length === 0 || q.allowOther) {
            formElements.push({
              tag: "input",
              name: `q${idx}_txt`,
              placeholder: {
                tag: "plain_text",
                content: truncateLabel(
                  q.placeholder || (q.options.length > 0 ? "其他（自定义回答，选填）" : "请输入回答…"),
                  60,
                ),
              },
              width: "fill",
              required: q.options.length === 0 && !q.allowEmpty,
            });
          }
        });
        formElements.push(
          submitButton("提交回答", { t: submitToken ?? "", action: "question_submit" }, "primary"),
        );
        elements.push({
          tag: "form",
          name: "question_form",
          elements: formElements,
        });
      }

      // 跳过/取消按钮放在 form 外：点击取消不得被表单必填项拦截。
      elements.push(
        ...actionRows([
          button(truncateLabel(resolveDismissLabel(questions), 30), {
            t: dismissToken,
            action: "question_dismiss",
          }),
        ]),
      );
      elements.push(md(`请求 ${shortId}`));

      return {
        ...CARD,
        header: {
          title: { tag: "plain_text", content: "Paseo · 提问" },
          template: "orange",
        },
        body: { elements },
      };
    },

    permissionResolved(input) {
      const outcomeText =
        input.outcome === "allow"
          ? input.detail
            ? `已允许：${input.detail}`
            : "已允许"
          : input.outcome === "deny"
            ? input.detail
              ? `已拒绝：${input.detail}`
              : "已拒绝"
            : input.outcome === "answered"
              ? input.detail
                ? `已回答：${input.detail}`
                : "已回答"
              : input.outcome === "expired"
                ? input.detail ?? "卡片已过期"
                : "已在 Paseo 处理";
      return {
        ...CARD,
        header: {
          title: {
            tag: "plain_text",
            content: input.outcome === "expired" ? "Paseo · 请求已过期" : "Paseo · 已处理",
          },
          template: "grey",
        },
        body: {
          elements: [md(`**${displayTitle(input.agentTitle, "当前会话")}**\n${outcomeText}`)],
        },
      };
    },

    notice(input) {
      return {
        ...CARD,
        header: {
          title: { tag: "plain_text", content: input.title },
          template: "blue",
        },
        body: { elements: [md(input.text)] },
      };
    },
  };
}
