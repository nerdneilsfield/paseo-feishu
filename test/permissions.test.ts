import { describe, expect, it } from "vitest";
import {
  buildActionResponse,
  buildQuestionAnswerResponse,
  buildQuestionDismissResponse,
  buildQuestionSubmitAnswers,
  buildSingleOptionAnswer,
  formatAnswerSummary,
  parseQuestionFormQuestions,
  questionCardMode,
  questionShowsTextInput,
  resolveDismissLabel,
  shouldSubmitEmptyOnDismiss,
} from "../server/permissions.js";

describe("parseQuestionFormQuestions", () => {
  it("parses valid single and multi questions and maps isOther -> allowOther", () => {
    const parsed = parseQuestionFormQuestions({
      extra: "keep-only-in-rawInput",
      questions: [
        {
          question: "Which DB?",
          header: "Database",
          options: [
            { label: "Postgres", description: "Relational", preview: "pg" },
            { label: "SQLite" },
          ],
          multiSelect: false,
          isOther: true,
          allowEmpty: false,
          placeholder: "Custom DB",
          dismissLabel: "Skip",
        },
        {
          question: "Anything else?",
          header: "Notes",
          options: [],
          multiSelect: false,
          allowEmpty: true,
        },
      ],
    });
    expect(parsed).toEqual([
      {
        question: "Which DB?",
        header: "Database",
        options: [
          { label: "Postgres", description: "Relational", preview: "pg" },
          { label: "SQLite", description: undefined, preview: undefined },
        ],
        multiSelect: false,
        allowOther: true,
        allowEmpty: false,
        placeholder: "Custom DB",
        dismissLabel: "Skip",
      },
      {
        question: "Anything else?",
        header: "Notes",
        options: [],
        multiSelect: false,
        allowOther: false,
        allowEmpty: true,
        placeholder: undefined,
        dismissLabel: undefined,
      },
    ]);
  });

  it("preserves exact header and option labels without truncating", () => {
    const longHeader = `Header-${"H".repeat(120)}`;
    const longLabel = `Option-${"L".repeat(120)}`;
    const parsed = parseQuestionFormQuestions({
      questions: [
        {
          question: "Pick one",
          header: longHeader,
          options: [{ label: longLabel }],
        },
      ],
    });
    expect(parsed?.[0]?.header).toBe(longHeader);
    expect(parsed?.[0]?.options[0]?.label).toBe(longLabel);
  });

  it("parses OpenCode v2 question forms when non-select fields omit options", () => {
    const parsed = parseQuestionFormQuestions({
      questions: [
        { header: "color", question: "color", options: [{ label: "Blue", value: "blue-id" }], multiSelect: false, allowOther: false },
        { header: "features", question: "features", options: [{ label: "Search", value: "search-id" }], multiSelect: true, allowOther: false },
        { header: "count", question: "count", options: undefined, multiSelect: false, allowOther: false },
        { header: "enabled", question: "enabled", multiSelect: false, allowOther: false },
      ],
    });
    expect(parsed).toEqual([
      {
        header: "color",
        question: "color",
        options: [{ label: "Blue", description: undefined, preview: undefined }],
        multiSelect: false,
        allowOther: false,
        allowEmpty: false,
        placeholder: undefined,
        dismissLabel: undefined,
      },
      {
        header: "features",
        question: "features",
        options: [{ label: "Search", description: undefined, preview: undefined }],
        multiSelect: true,
        allowOther: false,
        allowEmpty: false,
        placeholder: undefined,
        dismissLabel: undefined,
      },
      {
        header: "count",
        question: "count",
        options: [],
        multiSelect: false,
        allowOther: false,
        allowEmpty: false,
        placeholder: undefined,
        dismissLabel: undefined,
      },
      {
        header: "enabled",
        question: "enabled",
        options: [],
        multiSelect: false,
        allowOther: false,
        allowEmpty: false,
        placeholder: undefined,
        dismissLabel: undefined,
      },
    ]);
  });

  it("returns null for missing or malformed questions payloads", () => {
    expect(parseQuestionFormQuestions(null)).toBeNull();
    expect(parseQuestionFormQuestions({})).toBeNull();
    expect(parseQuestionFormQuestions({ questions: [] })).toBeNull();
    expect(parseQuestionFormQuestions({ questions: [{ question: "Q", options: [] }] })).toBeNull();
    expect(
      parseQuestionFormQuestions({ questions: [{ question: "Q", header: "H", options: "bad" }] }),
    ).toBeNull();
    expect(
      parseQuestionFormQuestions({
        questions: [{ question: "Q", header: "H", options: [{ description: "no label" }] }],
      }),
    ).toBeNull();
  });
});

describe("questionCardMode & helpers", () => {
  it("chooses buttons vs buttons_with_other vs form accurately", () => {
    const single = parseQuestionFormQuestions({
      questions: [{ question: "Q", header: "H", options: [{ label: "A" }] }],
    })!;
    expect(questionCardMode(single)).toBe("buttons");

    const singleWithOther = parseQuestionFormQuestions({
      questions: [{ question: "Q", header: "H", options: [{ label: "A" }], allowOther: true }],
    })!;
    expect(questionCardMode(singleWithOther)).toBe("buttons_with_other");

    const multiSelect = parseQuestionFormQuestions({
      questions: [{ question: "Q", header: "H", options: [{ label: "A" }], multiSelect: true }],
    })!;
    expect(questionCardMode(multiSelect)).toBe("form");

    const freeText = parseQuestionFormQuestions({
      questions: [{ question: "Q", header: "H", options: [] }],
    })!;
    expect(questionCardMode(freeText)).toBe("form");
    expect(questionShowsTextInput(freeText[0]!)).toBe(true);

    const multiQuestion = parseQuestionFormQuestions({
      questions: [
        { question: "Q1", header: "H1", options: [{ label: "A" }] },
        { question: "Q2", header: "H2", options: [{ label: "B" }] },
      ],
    })!;
    expect(questionCardMode(multiQuestion)).toBe("form");
  });

  it("detects empty-submit dismiss and resolves dismiss label", () => {
    const optionalFree = parseQuestionFormQuestions({
      questions: [{ question: "Q", header: "H", options: [], allowEmpty: true }],
    })!;
    expect(shouldSubmitEmptyOnDismiss(optionalFree)).toBe(true);
    expect(resolveDismissLabel(optionalFree)).toBe("跳过");

    const required = parseQuestionFormQuestions({
      questions: [{ question: "Q", header: "H", options: [{ label: "A" }], dismissLabel: "Later" }],
    })!;
    expect(shouldSubmitEmptyOnDismiss(required)).toBe(false);
    expect(resolveDismissLabel(required)).toBe("Later");
  });
});

describe("answer & action response builders", () => {
  it("builds action responses with or without selectedActionId when synthetic", () => {
    expect(
      buildActionResponse({ id: "always", label: "Allow always", behavior: "allow" }),
    ).toEqual({ behavior: "allow", selectedActionId: "always" });
    expect(
      buildActionResponse({ id: "accept", label: "允许本次", behavior: "allow", synthetic: true }),
    ).toEqual({ behavior: "allow" });
    expect(
      buildActionResponse({ id: "reject", label: "拒绝", behavior: "deny", synthetic: true }),
    ).toEqual({ behavior: "deny", message: "Denied by user" });
    expect(
      buildActionResponse({ id: "deny-acp", label: "Reject", behavior: "deny" }),
    ).toEqual({ behavior: "deny", selectedActionId: "deny-acp", message: "Denied by user" });
  });

  it("builds single option answer keyed by exact header", () => {
    const [q] = parseQuestionFormQuestions({
      questions: [{ question: "Pick", header: "Framework", options: [{ label: "Vitest" }, { label: "Jest" }] }],
    })!;
    expect(buildSingleOptionAnswer(q!, 1)).toEqual({
      answers: { Framework: "Jest" },
      summary: "Framework: Jest",
    });
    expect(buildSingleOptionAnswer(q!, 2)).toBeNull();
    expect(buildSingleOptionAnswer(q!, -1)).toBeNull();
  });

  it("handles buttons_with_other custom text validation and submission", () => {
    const questions = parseQuestionFormQuestions({
      questions: [{ question: "Pick", header: "Mode", options: [{ label: "Fast" }], allowOther: true }],
    })!;
    expect(buildQuestionSubmitAnswers(questions, { q0_txt: "   " }, "buttons_with_other")).toEqual({
      ok: false,
      error: "请输入自定义回答，或直接点击上方选项按钮。",
    });
    const ok = buildQuestionSubmitAnswers(questions, { q0_txt: " Balanced " }, "buttons_with_other");
    expect(ok).toEqual({
      ok: true,
      answers: { Mode: "Balanced" },
      summary: "Mode: Balanced",
    });
  });

  it("handles multi-select, custom override, free-text, multi-question, and allowEmpty in form mode", () => {
    const questions = parseQuestionFormQuestions({
      questions: [
        {
          question: "Features?",
          header: "Features",
          options: [{ label: "Auth" }, { label: "Billing" }, { label: "Logs" }],
          multiSelect: true,
          allowOther: true,
        },
        {
          question: "Target env?",
          header: "Env",
          options: [{ label: "Staging" }, { label: "Prod" }],
          allowOther: true,
        },
        {
          question: "Summary?",
          header: "Summary",
          options: [],
          allowEmpty: false,
        },
        {
          question: "Extra?",
          header: "Extra",
          options: [],
          allowEmpty: true,
        },
      ],
    })!;

    // Missing required Summary -> validation error naming missing headers
    expect(
      buildQuestionSubmitAnswers(
        questions,
        { q0_sel: ["0"], q1_sel: "0", q2_txt: "  ", q3_txt: "" },
        "form",
      ),
    ).toEqual({
      ok: false,
      error: "请完成必答题：Summary",
    });

    // Multi-select keeps selected options + ", " + otherText; single-select otherText replaces option; allowEmpty emits ""
    const valid = buildQuestionSubmitAnswers(
      questions,
      {
        q0_sel: ["0", "2", "0"],
        q0_txt: "Metrics",
        q1_sel: "0",
        q1_txt: "Dev",
        q2_txt: "Ship it",
        q3_txt: "",
      },
      "form",
    );
    expect(valid).toEqual({
      ok: true,
      answers: {
        Features: "Auth, Logs, Metrics",
        Env: "Dev",
        Summary: "Ship it",
        Extra: "",
      },
      summary: expect.stringContaining("Features: Auth, Logs, Metrics"),
    });
  });

  it("wraps rawInput with answers and handles empty-dismiss vs deny-dismiss", () => {
    const optionalFree = parseQuestionFormQuestions({
      questions: [{ question: "Notes?", header: "Notes", options: [], allowEmpty: true }],
    })!;
    expect(buildQuestionAnswerResponse({ Notes: "ok" }, { questions: [], trace: 1 })).toEqual({
      behavior: "allow",
      updatedInput: { questions: [], trace: 1, answers: { Notes: "ok" } },
    });
    expect(buildQuestionDismissResponse(optionalFree, { trace: 2 })).toEqual({
      behavior: "allow",
      updatedInput: { trace: 2, answers: { Notes: "" } },
    });

    const normal = parseQuestionFormQuestions({
      questions: [{ question: "Pick", header: "Choice", options: [{ label: "A" }] }],
    })!;
    expect(buildQuestionDismissResponse(normal, { trace: 3 })).toEqual({
      behavior: "deny",
      message: "Dismissed by user",
    });
    expect(formatAnswerSummary({ A: "x".repeat(300) }, 50).length).toBeLessThanOrEqual(50);
  });
});
