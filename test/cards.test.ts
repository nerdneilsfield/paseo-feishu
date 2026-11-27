import { describe, expect, test } from "vitest";
import type { AgentSummary, PendingPermission, StatusSnapshot, WorkspaceSummary } from "../server/contracts.js";
import { excerpt } from "../server/history.js";
import { createCardBuilders, displayTitle } from "../server/cards.js";

const builders = createCardBuilders();

function agent(over: Partial<AgentSummary> & { id: string }): AgentSummary {
  return {
    title: "测试会话",
    provider: "codex",
    cwdLabel: "proj",
    status: "idle",
    archived: false,
    lastActivityAt: 1000,
    pendingCount: 0,
    workspaceId: null,
    ...over,
  };
}

function workspace(id: string, name: string, agents: AgentSummary[], projectName = "proj"): WorkspaceSummary {
  return { id, name, projectName, agents, directory: `/tmp/${id}` };
}

function collectButtons(card: Record<string, unknown>): Array<Record<string, unknown>> {
  const body = card["body"] as { elements: Array<Record<string, unknown>> };
  const out: Array<Record<string, unknown>> = [];
  const walk = (nodes: Array<Record<string, unknown>>): void => {
    for (const el of nodes) {
      if (el["tag"] === "button") out.push(el);
      else if (el["tag"] === "column_set") {
        for (const col of el["columns"] as Array<Record<string, unknown>>) {
          walk(col["elements"] as Array<Record<string, unknown>>);
        }
      } else if (el["tag"] === "form") {
        walk(el["elements"] as Array<Record<string, unknown>>);
      }
    }
  };
  walk(body.elements);
  return out;
}

/** 飞书 2.0 回调值在 behaviors 里；按钮顶层 value 不会回到 card.action.trigger。 */
function callbackValue(button: Record<string, unknown>): unknown {
  const behaviors = button["behaviors"] as Array<Record<string, unknown>>;
  const callback = behaviors.find((b) => b["type"] === "callback");
  return callback?.["value"];
}

/** picker 把每条会话放进 column_set 的左侧列，form 里也有 markdown，这里一并按文档顺序收集。 */
function collectMarkdown(card: Record<string, unknown>): string {
  const body = card["body"] as { elements: Array<Record<string, unknown>> };
  const out: string[] = [];
  const walk = (nodes: Array<Record<string, unknown>>): void => {
    for (const node of nodes) {
      if (node["tag"] === "markdown") out.push(node["content"] as string);
      else if (node["tag"] === "column_set") {
        for (const col of node["columns"] as Array<Record<string, unknown>>) {
          walk(col["elements"] as Array<Record<string, unknown>>);
        }
      } else if (node["tag"] === "form") {
        walk(node["elements"] as Array<Record<string, unknown>>);
      }
    }
  };
  walk(body.elements);
  return out.join("\n");
}

function collectNestedForms(nodes: Array<Record<string, unknown>>, depth = 0): number {
  let nested = 0;
  for (const node of nodes) {
    if (node["tag"] === "form") {
      if (depth > 0) nested += 1;
      nested += collectNestedForms(node["elements"] as Array<Record<string, unknown>>, depth + 1);
    } else if (node["tag"] === "column_set") {
      for (const col of node["columns"] as Array<Record<string, unknown>>) {
        nested += collectNestedForms(col["elements"] as Array<Record<string, unknown>>, depth + 1);
      }
    }
  }
  return nested;
}

describe("schema 2.0", () => {
  test("全部卡片顶层 schema 为 2.0", () => {
    const picker = builders.workspacePicker({
      workspaces: [workspace("w1", "W", [agent({ id: "a1" })])],
      page: 0,
      pickerRevision: 1,
      currentAgentId: null,
      connected: true,
    });
    expect(picker["schema"]).toBe("2.0");
    const sessions = builders.sessionPicker({
      workspace: workspace("w1", "W", [agent({ id: "a1" })]),
      workspaces: [], pickerRevision: 1, currentAgentId: null, connected: true,
    });
    expect(sessions["schema"]).toBe("2.0");

    const current = builders.current({ agent: agent({ id: "a1" }) });
    expect(current["schema"]).toBe("2.0");

    const perm = builders.permission({
      permission: {
        requestId: "r1",
        agentId: "a1",
        kind: "tool",
        title: "t",
        summary: "s",
        actions: [
          { id: "allow", label: "允许", behavior: "allow", variant: "primary" },
          { id: "deny", label: "拒绝", behavior: "deny" },
        ],
        mappable: true,
      },
      agentTitle: "会话",
      actions: [
        { action: { id: "allow", label: "允许", behavior: "allow", variant: "primary" }, token: "0000000000000001" },
        { action: { id: "deny", label: "拒绝", behavior: "deny" }, token: "0000000000000002" },
      ],
    });
    expect(perm["schema"]).toBe("2.0");

    const questionCard = builders.question({
      permission: {
        requestId: "q1",
        agentId: "a1",
        kind: "question",
        title: "q",
        summary: "q",
        questions: [{ question: "Pick?", header: "Pick", options: [{ label: "A" }], multiSelect: false, allowOther: false, allowEmpty: false }],
        mappable: true,
      },
      agentTitle: "会话",
      optionTokens: ["0000000000000003"],
      dismissToken: "0000000000000004",
    });
    expect(questionCard["schema"]).toBe("2.0");

    const resolved = builders.permissionResolved({ agentTitle: "会话", outcome: "allow" });
    expect(resolved["schema"]).toBe("2.0");

    const notice = builders.notice({ title: "提示", text: "内容" });
    expect(notice["schema"]).toBe("2.0");
  });
});

describe("workspace picker", () => {
  const ws = (id: string, name: string, agents: AgentSummary[], projectName = "proj"): WorkspaceSummary =>
    workspace(id, name, agents, projectName);

  test("one row per workspace, aggregated counts, current marked", () => {
    const card = builders.workspacePicker({
      workspaces: [
        ws("w1", "修复登录", [
          agent({ id: "a1", status: "running" }),
          agent({ id: "a2", pendingCount: 2 }),
        ]),
        ws("w2", "文档", [agent({ id: "a3" })]),
      ],
      page: 0,
      pickerRevision: 1,
      currentAgentId: "a1",
      connected: true,
    });
    const text = collectMarkdown(card);
    expect(text).toContain("**修复登录**");
    expect(text).toContain("2 个会话");
    expect(text).toContain("1 运行中");
    expect(text).toContain("⚠️ 2 待处理");
    expect(text).toContain("**当前**");
    expect(text).toContain("**文档**");
  });

  test("expanding a workspace carries its id and the picker revision", () => {
    const card = builders.workspacePicker({
      workspaces: [ws("w1", "W", [agent({ id: "a1" })])],
      page: 0, pickerRevision: 7, currentAgentId: null, connected: true,
    });
    const selects = collectButtons(card).filter(
      (b) => (callbackValue(b) as { action: string }).action === "select_workspace",
    );
    expect(selects).toHaveLength(1);
    expect(callbackValue(selects[0]!)).toMatchObject({ action: "select_workspace", workspaceId: "w1", pickerRevision: 7 });
  });

  test("paginates at five per page and only shows the buttons that exist", () => {
    const workspaces = Array.from({ length: 7 }, (_, i) => ws(`w${i}`, `W${i}`, [agent({ id: `a${i}` })]));
    const p0 = builders.workspacePicker({ workspaces, page: 0, pickerRevision: 1, currentAgentId: null, connected: true });
    const labels0 = collectButtons(p0).map((b) => (b["text"] as { content: string }).content);
    expect(labels0.filter((l) => l === "展开")).toHaveLength(5);
    expect(labels0).toContain("下一页");
    expect(labels0).not.toContain("上一页");

    const p1 = builders.workspacePicker({ workspaces, page: 1, pickerRevision: 1, currentAgentId: null, connected: true });
    const labels1 = collectButtons(p1).map((b) => (b["text"] as { content: string }).content);
    expect(labels1.filter((l) => l === "展开")).toHaveLength(2);
    expect(labels1).toContain("上一页");
    expect(labels1).not.toContain("下一页");
  });

  test("offline and empty states are stated, not implied", () => {
    const offline = builders.workspacePicker({ workspaces: [], page: 0, pickerRevision: 1, currentAgentId: null, connected: false });
    expect(collectMarkdown(offline)).toContain("未连接");
    expect((offline as { header: { template: string } }).header.template).toBe("orange");
    const empty = builders.workspacePicker({ workspaces: [], page: 0, pickerRevision: 1, currentAgentId: null, connected: true });
    expect(collectMarkdown(empty)).toContain("没有 workspace");
  });

  test("buttons use 2.0 behaviors callback, not a 1.0 action container", () => {
    const card = builders.workspacePicker({
      workspaces: [ws("w1", "W", [agent({ id: "a1" })])],
      page: 0, pickerRevision: 1, currentAgentId: null, connected: true,
    });
    const body = card["body"] as { elements: Array<Record<string, unknown>> };
    expect(body.elements.some((el) => el["tag"] === "action")).toBe(false);
    const btn = collectButtons(card)[0]!;
    expect(btn["tag"]).toBe("button");
    expect(btn["value"]).toBeUndefined();
  });
});

describe("session picker", () => {
  const ws = (agents: AgentSummary[]): WorkspaceSummary => workspace("w1", "修复登录", agents, "paseo-feishu");

  test("lists only this workspace's sessions and marks the bound one without a button", () => {
    const card = builders.sessionPicker({
      workspace: ws([agent({ id: "a1", title: "甲" }), agent({ id: "a2", title: "乙" })]),
      workspaces: [], pickerRevision: 1, currentAgentId: "a1", connected: true,
    });
    const text = collectMarkdown(card);
    expect(text).toContain("修复登录");
    expect(text).toContain("甲");
    expect(text).toContain("乙");
    expect(text).toContain("当前");
    const selects = collectButtons(card).filter(
      (b) => (callbackValue(b) as { action: string }).action === "select_agent",
    );
    // 只有未绑定的那条有「选择」按钮
    expect(selects).toHaveLength(1);
    expect(callbackValue(selects[0]!)).toMatchObject({ agentId: "a2" });
  });

  test("offers a way back to the workspace list", () => {
    const card = builders.sessionPicker({
      workspace: ws([agent({ id: "a1" })]),
      workspaces: [], pickerRevision: 3, currentAgentId: null, connected: true,
    });
    const back = collectButtons(card).find(
      (b) => (callbackValue(b) as { action: string }).action === "back_workspaces",
    );
    expect(callbackValue(back!)).toMatchObject({ action: "back_workspaces", pickerRevision: 3 });
  });

  test("an empty workspace says so instead of showing an empty card", () => {
    const card = builders.sessionPicker({
      workspace: ws([]), workspaces: [], pickerRevision: 1, currentAgentId: null, connected: true,
    });
    expect(collectMarkdown(card)).toContain("还没有会话");
  });
});

describe("审批卡", () => {
  const perm: PendingPermission = {
    requestId: "req-abc-123-xyz-000",
    agentId: "agent-1",
    kind: "tool",
    title: "运行命令",
    summary: "仅展示这段摘要",
    actions: [
      { id: "allow", label: "允许本次", behavior: "allow", variant: "primary" },
      { id: "deny", label: "拒绝", behavior: "deny" },
    ],
    mappable: true,
  };

  test("short token t 落在 value 序列化后前 128 字符内，且不同 token 生成不同 value", () => {
    const c1 = builders.permission({
      permission: perm,
      agentTitle: "我的会话",
      actions: [
        { action: perm.actions![0]!, token: "0000000000000001" },
        { action: perm.actions![1]!, token: "0000000000000002" },
      ],
    });
    const c2 = builders.permission({
      permission: perm,
      agentTitle: "我的会话",
      actions: [
        { action: perm.actions![0]!, token: "0000000000000003" },
        { action: perm.actions![1]!, token: "0000000000000004" },
      ],
    });
    const btns1 = collectButtons(c1);
    expect(btns1).toHaveLength(2);
    for (const btn of btns1) {
      const serialized = JSON.stringify(callbackValue(btn));
      expect(serialized.slice(0, 32)).toContain('"t":');
      expect(serialized).toContain("permission_action");
    }
    expect(JSON.stringify(callbackValue(btns1[0]!))).not.toBe(
      JSON.stringify(callbackValue(collectButtons(c2)[0]!)),
    );
  });

  test("支持 3+ 动作、plan 正文展示、mode 标题与摘要展示", () => {
    const multi = builders.permission({
      permission: {
        ...perm,
        actions: [
          { id: "once", label: "允许本次", behavior: "allow" },
          { id: "always", label: "总是允许", behavior: "allow" },
          { id: "deny", label: "拒绝", behavior: "deny", variant: "danger" },
        ],
      },
      agentTitle: "我的会话",
      actions: [
        { action: { id: "once", label: "允许本次", behavior: "allow" }, token: "a100000000000001" },
        { action: { id: "always", label: "总是允许", behavior: "allow" }, token: "a100000000000002" },
        { action: { id: "deny", label: "拒绝", behavior: "deny", variant: "danger" }, token: "a100000000000003" },
      ],
    });
    const multiBtns = collectButtons(multi);
    expect(multiBtns).toHaveLength(3);
    expect((multiBtns[0]!["type"] as string)).toBe("primary");
    expect((multiBtns[2]!["type"] as string)).toBe("default");

    const planCard = builders.permission({
      permission: {
        requestId: "req-plan",
        agentId: "agent-1",
        kind: "plan",
        title: "审批计划",
        summary: "实施方案",
        planText: "1. 更新卡片\n2. 补测试",
        actions: [
          { id: "implement", label: "开始实施", behavior: "allow", variant: "primary" },
          { id: "implement_resume", label: "实施并恢复", behavior: "allow" },
          { id: "reject", label: "拒绝", behavior: "deny" },
        ],
        mappable: true,
      },
      agentTitle: "计划会话",
      actions: [
        { action: { id: "implement", label: "开始实施", behavior: "allow", variant: "primary" }, token: "b100000000000001" },
        { action: { id: "implement_resume", label: "实施并恢复", behavior: "allow" }, token: "b100000000000002" },
        { action: { id: "reject", label: "拒绝", behavior: "deny" }, token: "b100000000000003" },
      ],
    });
    expect((planCard["header"] as { title: { content: string } }).title.content).toContain("计划审阅");
    expect(collectMarkdown(planCard)).toContain("1. 更新卡片");

    const modeCard = builders.permission({
      permission: { requestId: "req-mode", agentId: "a1", kind: "mode", title: "切换模式", summary: "切到 code", mappable: true },
      agentTitle: "模式会话",
      actions: [
        { action: { id: "code", label: "切换", behavior: "allow" }, token: "c100000000000001" },
        { action: { id: "reject", label: "取消", behavior: "deny" }, token: "c100000000000002" },
      ],
    });
    expect((modeCard["header"] as { title: { content: string } }).title.content).toContain("模式切换");
  });

  test("已处理卡区分 allow/deny/answered/resolved_elsewhere/unconfirmed/expired", () => {
    const a = builders.permissionResolved({ agentTitle: "T", outcome: "allow", detail: "允许本次" });
    const d = builders.permissionResolved({ agentTitle: "T", outcome: "deny", detail: "拒绝" });
    const ans = builders.permissionResolved({ agentTitle: "T", outcome: "answered", detail: "Target: Prod" });
    const e = builders.permissionResolved({ agentTitle: "T", outcome: "resolved_elsewhere" });
    const unc = builders.permissionResolved({ agentTitle: "T", outcome: "unconfirmed" });
    const exp = builders.permissionResolved({ agentTitle: "T", outcome: "expired", detail: "会话已归档" });
    expect(collectMarkdown(a)).toContain("已允许：允许本次");
    expect(collectMarkdown(d)).toContain("已拒绝：拒绝");
    expect(collectMarkdown(ans)).toContain("已回答：Target: Prod");
    expect(collectMarkdown(e)).toContain("已在 Paseo 处理");
    expect(collectMarkdown(unc)).toContain("请求已处理，结果待核对");
    expect(collectMarkdown(exp)).toContain("会话已归档");
    expect((exp["header"] as { title: { content: string } }).title.content).toContain("已过期");
  });
});

describe("提问卡（buttons / buttons_with_other / Card 2.0 form）", () => {
  test("单题单选无 allowOther：直接选项按钮 + 跳过/取消按钮，不含 form", () => {
    const card = builders.question({
      permission: {
        requestId: "req-q1",
        agentId: "a1",
        kind: "question",
        title: "提问",
        summary: "选择数据库",
        questions: [
          {
            question: "Which DB?",
            header: "Database",
            options: [
              { label: "Postgres", description: "ACID relational" },
              { label: "SQLite" },
            ],
            multiSelect: false,
            allowOther: false,
            allowEmpty: false,
          },
        ],
        mappable: true,
      },
      agentTitle: "我的会话",
      optionTokens: ["0000000000000010", "0000000000000011"],
      dismissToken: "0000000000000019",
    });
    const body = card["body"] as { elements: Array<Record<string, unknown>> };
    expect(body.elements.some((el) => el["tag"] === "form")).toBe(false);
    const btns = collectButtons(card);
    expect(btns.map(callbackValue)).toEqual([
      { t: "0000000000000010", action: "question_option" },
      { t: "0000000000000011", action: "question_option" },
      { t: "0000000000000019", action: "question_dismiss" },
    ]);
    expect(collectMarkdown(card)).toContain("ACID relational");
  });

  test("单题单选含 allowOther：选项按钮 + 顶层内嵌自定义 form + form 外取消按钮", () => {
    const card = builders.question({
      permission: {
        requestId: "req-q2",
        agentId: "a1",
        kind: "question",
        title: "提问",
        summary: "选择框架",
        questions: [
          {
            question: "Which framework?",
            header: "Framework",
            options: [{ label: "Vitest" }, { label: "Jest" }],
            multiSelect: false,
            allowOther: true,
            allowEmpty: false,
            placeholder: "输入其他框架",
          },
        ],
        mappable: true,
      },
      agentTitle: "我的会话",
      optionTokens: ["0000000000000020", "0000000000000021"],
      submitToken: "0000000000000022",
      dismissToken: "0000000000000029",
      validationError: "请输入自定义回答",
    });
    const body = card["body"] as { elements: Array<Record<string, unknown>> };
    expect(collectNestedForms(body.elements)).toBe(0);
    const forms = body.elements.filter((el) => el["tag"] === "form");
    expect(forms).toHaveLength(1);
    const formElements = forms[0]!["elements"] as Array<Record<string, unknown>>;
    expect(formElements.some((el) => el["tag"] === "input" && el["name"] === "q0_txt")).toBe(true);
    const submitBtn = formElements.find((el) => el["tag"] === "button")!;
    expect(submitBtn["form_action_type"]).toBe("submit");
    expect(callbackValue(submitBtn)).toEqual({ t: "0000000000000022", action: "question_submit" });
    // dismiss 按钮必须在 form 外（位于 column_set 中，不阻塞必填校验）
    expect(formElements.some((el) => JSON.stringify(el).includes("question_dismiss"))).toBe(false);
    expect(collectMarkdown(card)).toContain("请输入自定义回答");
  });

  test("多选、自由文本与多题使用 Card 2.0 顶层 form 容器与 select/multi_select/input 控件", () => {
    const card = builders.question({
      permission: {
        requestId: "req-q3",
        agentId: "a1",
        kind: "question",
        title: "配置",
        summary: "填写配置",
        questions: [
          {
            question: "Modules?",
            header: "Modules",
            options: [{ label: "Auth" }, { label: "Billing" }],
            multiSelect: true,
            allowOther: true,
            allowEmpty: false,
          },
          {
            question: "Region?",
            header: "Region",
            options: [{ label: "CN" }, { label: "US" }],
            multiSelect: false,
            allowOther: false,
            allowEmpty: false,
          },
          {
            question: "Comment?",
            header: "Comment",
            options: [],
            multiSelect: false,
            allowOther: false,
            allowEmpty: true,
          },
        ],
        mappable: true,
      },
      agentTitle: "多题会话",
      submitToken: "0000000000000030",
      dismissToken: "0000000000000031",
    });
    const body = card["body"] as { elements: Array<Record<string, unknown>> };
    expect(collectNestedForms(body.elements)).toBe(0);
    const form = body.elements.find((el) => el["tag"] === "form")!;
    const formEls = form["elements"] as Array<Record<string, unknown>>;
    const multi = formEls.find((el) => el["name"] === "q0_sel")!;
    expect(multi["tag"]).toBe("multi_select_static");
    expect((multi["options"] as Array<{ value: string }>).map((o) => o.value)).toEqual(["0", "1"]);
    expect(formEls.some((el) => el["tag"] === "input" && el["name"] === "q0_txt")).toBe(true);
    const single = formEls.find((el) => el["name"] === "q1_sel")!;
    expect(single["tag"]).toBe("select_static");
    expect(single["required"]).toBe(true);
    const free = formEls.find((el) => el["name"] === "q2_txt")!;
    expect(free["tag"]).toBe("input");
    expect(free["required"]).toBe(false);
    // dismiss 按钮在 form 外
    expect(formEls.some((el) => JSON.stringify(el).includes("question_dismiss"))).toBe(false);
    expect(collectButtons(card).some((b) => JSON.stringify(callbackValue(b)).includes("question_dismiss"))).toBe(true);
  });

  test("marks select_static / multi_select_static as required when allowOther is false even if allowEmpty is true", () => {
    const card = builders.question({
      permission: {
        requestId: "req-q-allow-empty",
        agentId: "a1",
        kind: "question",
        title: "选择",
        summary: "选择",
        questions: [
          {
            question: "Env?",
            header: "Env",
            options: [{ label: "Staging" }, { label: "Prod" }],
            multiSelect: false,
            allowOther: false,
            allowEmpty: true,
          },
          {
            question: "Tags?",
            header: "Tags",
            options: [{ label: "A" }, { label: "B" }],
            multiSelect: true,
            allowOther: false,
            allowEmpty: true,
          },
        ],
        mappable: true,
      },
      agentTitle: "会话",
      submitToken: "0000000000000040",
      dismissToken: "0000000000000041",
    });
    const body = card["body"] as { elements: Array<Record<string, unknown>> };
    const form = body.elements.find((el) => el["tag"] === "form")!;
    const formEls = form["elements"] as Array<Record<string, unknown>>;
    const single = formEls.find((el) => el["name"] === "q0_sel")!;
    const multi = formEls.find((el) => el["name"] === "q1_sel")!;
    expect(single["required"]).toBe(true);
    expect(multi["required"]).toBe(true);
  });
});


describe("local navigation cards", () => {
  test("help lists the local navigation buttons and commands explain forwarding", () => {
    const help = builders.help({ commands: false });
    expect(collectButtons(help).map(callbackValue)).toEqual([
      { action: "navigate", destination: "sessions" },
      { action: "navigate", destination: "overview" },
      { action: "navigate", destination: "status" },
      { action: "navigate", destination: "history" },
      { action: "navigate", destination: "commands" },
    ]);
    const commands = collectMarkdown(builders.help({ commands: true }));
    for (const command of ["/help", "/sessions", "/overview", "/status", "/history", "/history more"]) expect(commands).toContain(command);
    expect(commands).toContain("普通文字");
  });

  test("current binding and picker use neutral hierarchy and real state", () => {
    const current = builders.current({ agent: agent({ id: "a1", title: "Relay", cwdLabel: "work/relay", status: "running" }) });
    expect(collectMarkdown(current)).toContain("Relay");
    expect(collectMarkdown(current)).toContain("work/relay");
    expect(collectMarkdown(current)).toContain("运行中");
    expect(collectMarkdown(current)).toContain("后续消息将发送到此会话");
    expect(JSON.stringify(current)).not.toContain("bindingRevision");
    expect(current.header).toMatchObject({ template: "grey" });
    const picker = builders.sessionPicker({ workspace: workspace("w1", "W", [agent({ id: "a1" })]), workspaces: [], pickerRevision: 1, currentAgentId: "a1", connected: true });
    expect(collectButtons(picker).every((b) => b.type === "default")).toBe(true);
  });

  test("history retains all ten excerpts within the card text budget with explicit truncation", () => {
    const card = builders.history({ agent: agent({ id: "a1" }), hasOlder: true, messages: Array.from({ length: 10 }, (_, i) => ({ role: i % 2 ? "assistant" as const : "user" as const, timestamp: "2026-10-19T10:00:00Z", text: excerpt("长".repeat(1400), 1000) })) });
    const md = collectMarkdown(card);
    expect(md.length).toBeLessThanOrEqual(12000);
    expect(md.match(/摘录已截断/g)).toHaveLength(10);
    expect(md.match(/10-19 \d{2}:\d{2}/g)).toHaveLength(10);
    expect(md).toContain("Paseo 查看完整内容");
    expect(collectButtons(card).map(callbackValue)).toEqual(expect.arrayContaining([
      { action: "history_page", latest: false },
      { action: "history_page", latest: true },
    ]));
  });
});

describe("reading hierarchy", () => {
  const NOW = Date.parse("2026-10-24T00:53:00Z");
  const at = createCardBuilders(() => NOW);
  const ago = (ms: number) => NOW - ms;

  test("reply puts identity and body before the timestamp", () => {
    const card = at.reply({
      title: "修复登录回调丢失",
      phase: "正在使用工具",
      updatedAt: ago(125_000),
      text: "已定位到登录回调。",
      incomplete: false,
    });
    const blocks = (card["body"] as { elements: Array<{ content: string }> }).elements.map((e) => e.content);
    expect(blocks[0]).toBe("**修复登录回调丢失**");
    expect(blocks[1]).toBe("已定位到登录回调。");
    expect(blocks.at(-1)).toBe("最近事件：2 分钟前");
  });

  test("reply header colour only flags states that need the user", () => {
    const template = (phase: string): unknown =>
      (at.reply({ title: "T", phase, updatedAt: NOW, text: "x", incomplete: false }) as {
        header: { template: string };
      }).header.template;
    expect(template("处理中")).toBe("blue");
    expect(template("等待授权")).toBe("orange");
    expect(template("等待回答（请回 Paseo）")).toBe("orange");
    expect(template("已完成")).toBe("green");
    expect(template("失败")).toBe("red");
    expect(template("没见过的阶段")).toBe("grey");
  });

  test("reply distinguishes waiting for first output from a genuinely empty result", () => {
    const blocks = (phase: string, text: string): string =>
      JSON.stringify(
        at.reply({ title: "T", phase, updatedAt: NOW, text, incomplete: false }),
      );
    expect(blocks("处理中", "")).toContain("等待公开进展");
    expect(blocks("已完成", "")).toContain("暂无公开助手内容");
  });

  test("picker shows one compact line per agent and only the current one lacks a switch button", () => {
    const card = at.sessionPicker({
      workspace: workspace("w1", "W", [
        agent({ id: "a1", title: "甲", status: "running", cwdLabel: "a/b", lastActivityAt: ago(125_000) }),
        agent({ id: "a2", title: "乙", cwdLabel: "c/d", lastActivityAt: ago(60_000) }),
      ]),
      workspaces: [],
      pickerRevision: 1,
      currentAgentId: "a1",
      connected: true,
    });
    const text = collectMarkdown(card);
    expect(text).toContain("codex · 运行中 · a/b · 2 分钟前");
    expect(text).toContain("codex · 空闲 · c/d · 1 分钟前");
    const selects = collectButtons(card).filter(
      (b) => (callbackValue(b) as { action: string }).action === "select_agent",
    );
    expect(selects).toHaveLength(1);
    expect(callbackValue(selects[0]!)).toMatchObject({ agentId: "a2" });
    expect((selects[0]!["text"] as { content: string }).content).toBe("切换");
  });

  test("person rows keep their button in the same column as the description", () => {
    const card = at.sessionPicker({
      workspace: workspace("w1", "W", [agent({ id: "a1" }), agent({ id: "a2", lastActivityAt: 5 })]),
      workspaces: [],
      pickerRevision: 1,
      currentAgentId: null,
      connected: true,
    });
    const body = card["body"] as { elements: Array<Record<string, unknown>> };
    // 会话行是「左列 markdown + 右列一个元素」，无论那个元素是按钮还是「当前」标记。
    const rows = body.elements.filter((el) => {
      if (el["tag"] !== "column_set") return false;
      const cols = el["columns"] as Array<{ elements: Array<Record<string, unknown>> }>;
      return cols.length === 2 && cols[0]?.elements[0]?.["tag"] === "markdown";
    });
    // 两个会话各一行，每行是「描述 + 按钮」，不是「描述」「按钮」两行。
    expect(rows).toHaveLength(2);
  });

  test("deny is not styled as a destructive action", () => {
    const actions = [
      { id: "a", label: "允许本次", behavior: "allow" as const, variant: "primary" as const },
      { id: "d", label: "拒绝", behavior: "deny" as const, variant: "danger" as const },
    ];
    const card = at.permission({
      permission: { requestId: "r1", agentId: "a1", kind: "tool", title: "t", summary: "s", actions, mappable: true },
      agentTitle: "会话",
      actions: [
        { action: actions[0]!, token: "00000000000000aa" },
        { action: actions[1]!, token: "00000000000000bb" },
      ],
    });
    const deny = collectButtons(card).find(
      (b) => (callbackValue(b) as { t?: string }).t === "00000000000000bb",
    );
    expect(deny!["type"]).not.toBe("danger");
    const approve = collectButtons(card).find(
      (b) => (callbackValue(b) as { t?: string }).t === "00000000000000aa",
    );
    expect((approve!["text"] as { content: string }).content).toBe("允许本次");
  });

  test("command reference stays one block so list lines do not gain paragraph spacing", () => {
    const card = at.help({ commands: true });
    const blocks = (card["body"] as { elements: Array<{ content: string }> }).elements.filter(
      (e) => typeof e.content === "string" && e.content.includes("/history more"),
    );
    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.content.split("\n")).toHaveLength(9);
  });
});

describe("synthetic titles", () => {
  const FORKED = "<chat-history-summary> Chat history from a previous Paseo agent. Source agent: 你来接着搞";

  test("a forked agent's chat-history title is not shown as the session name", () => {
    const card = buildWithForkedTitle();
    const text = collectMarkdown(card);
    expect(text).not.toContain("chat-history-summary");
    expect(text).toContain("a1b2c3d4");
  });

  test("normal titles survive and long ones are shortened", () => {
    expect(displayTitle("修复登录回调丢失", "fb")).toBe("修复登录回调丢失");
    expect(displayTitle("", "fb")).toBe("fb");
    expect(displayTitle(null, "fb")).toBe("fb");
    expect(displayTitle("长".repeat(200), "fb")).toHaveLength(61);
  });

  function buildWithForkedTitle(): Record<string, unknown> {
    return createCardBuilders(() => 0).current({
      agent: {
        id: "a1b2c3d4-0000",
        title: FORKED,
        provider: "pi",
        cwdLabel: "oto/cpp",
        status: "idle",
        archived: false,
        lastActivityAt: 0,
        pendingCount: 0,
        workspaceId: null,
      },
    });
  }
});

describe("status overview", () => {
  const NOW = Date.parse("2026-10-24T12:00:00Z");
  const at = createCardBuilders(() => NOW);
  const status = (over: Partial<StatusSnapshot> = {}): StatusSnapshot => ({
    daemon: {
      version: "0.13.0", serverId: "srv_1", pid: 42, startedAt: "2026-10-20T12:00:00Z",
      listen: "127.0.0.1:6767", relay: { enabled: true, endpoint: "relay.paseo.sh:443" },
      providers: [{ provider: "codex", available: true, error: null }],
    },
    daemonError: null,
    host: {
      hostname: "voyager", platform: "linux 6.8", cpuCount: 12, loadAvg: [0.5, 0.4, 0.3],
      totalMemBytes: 16 * 1024 ** 3, freeMemBytes: 8 * 1024 ** 3, uptimeSec: 3 * 86_400,
    },
    paseoConnected: true,
    pluginRssBytes: 200 * 1024 ** 2,
    ...over,
  });

  test("shows daemon, host and sessions in one card", () => {
    const card = at.overview({
      agents: [agent({ id: "a1", title: "修复登录", status: "running" })],
      currentAgentId: "a1", boundChatId: "c", status: status(),
    });
    const text = collectMarkdown(card);
    expect(text).toContain("Paseo daemon");
    expect(text).toContain("0.13.0");
    expect(text).toContain("pid 42");
    expect(text).toContain("已运行 4 天");
    expect(text).toContain("127.0.0.1:6767");
    expect(text).toContain("宿主机");
    expect(text).toContain("voyager");
    expect(text).toContain("12 核");
    expect(text).toContain("0.50 / 0.40 / 0.30");
    expect(text).toContain("内存：8.0 GB / 16 GB（50%）");
    expect(text).toContain("会话");
    expect(text).toContain("修复登录");
  });

  test("an unreachable daemon is reported, not hidden, and turns the header orange", () => {
    const card = at.overview({
      agents: [], currentAgentId: null, boundChatId: null,
      status: status({ daemon: null, daemonError: "connection refused", paseoConnected: false }),
    });
    const text = collectMarkdown(card);
    expect(text).toContain("读不到状态");
    expect(text).toContain("connection refused");
    expect(text).toContain("插件连接：⚠️ 未连接");
    expect((card as { header: { template: string } }).header.template).toBe("orange");
  });

  test("unavailable providers are named with their error, healthy ones are not listed", () => {
    const card = at.overview({
      agents: [], currentAgentId: null, boundChatId: null,
      status: status({
        daemon: {
          ...status().daemon!,
          providers: [
            { provider: "codex", available: true, error: null },
            { provider: "kimi", available: false, error: "binary not found" },
          ],
        },
      }),
    });
    const text = collectMarkdown(card);
    expect(text).toContain("kimi 不可用");
    expect(text).toContain("binary not found");
    // 可用的 provider 不该逐个列出：正常状态是噪音
    expect(text).not.toContain("codex：");
  });

  test("sessions waiting for the user come first and are always listed", () => {
    const agents = [
      ...Array.from({ length: 10 }, (_, i) => agent({ id: `idle${i}`, title: `空闲${i}`, lastActivityAt: NOW - i * 1000 })),
      agent({ id: "wait", title: "等我审批", pendingCount: 2, lastActivityAt: NOW - 99_000 }),
    ];
    const card = at.overview({ agents, currentAgentId: null, boundChatId: null, status: status() });
    const text = collectMarkdown(card);
    expect(text).toContain("1 个待你处理");
    expect(text).toContain("等我审批");
    expect(text).toContain("⚠️ 待处理 2");
    // 空闲会话有上限，但待处理的永远不会被截掉
    expect(text.indexOf("等我审批")).toBeGreaterThan(text.indexOf("会话"));
    const idleShown = agents.filter((a) => a.pendingCount === 0 && text.includes(a.title)).length;
    expect(idleShown).toBeLessThanOrEqual(8);
  });

  test("no binding is stated instead of implied", () => {
    const text = collectMarkdown(at.overview({ agents: [], currentAgentId: null, boundChatId: null, status: status() }));
    expect(text).toContain("尚未绑定会话");
  });
});
