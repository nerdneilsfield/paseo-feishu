import type { AgentPermissionResponse } from "@getpaseo/protocol/agent-types";
import type { PermissionAction, QuestionItem, QuestionOption } from "./contracts.js";

function readOptionalString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

/**
 * 与 Paseo 桌面端 question-form-card-core.ts 对齐的提问白名单解析。
 * 注意：绝不在此处截断 header 或 option.label，否则 provider 按精确键匹配时会失败。
 */
export function parseQuestionFormQuestions(input: unknown): QuestionItem[] | null {
  if (
    typeof input !== "object" ||
    input === null ||
    !("questions" in input) ||
    !Array.isArray((input as Record<string, unknown>).questions)
  ) {
    return null;
  }
  const raw = (input as Record<string, unknown>).questions as unknown[];
  const questions: QuestionItem[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) return null;
    const q = item as Record<string, unknown>;
    if (typeof q.question !== "string" || typeof q.header !== "string") return null;
    if (q.options !== undefined && !Array.isArray(q.options)) return null;
    const rawOptions = q.options ?? [];
    const options: QuestionOption[] = [];
    for (const opt of rawOptions as unknown[]) {
      if (typeof opt !== "object" || opt === null) return null;
      const o = opt as Record<string, unknown>;
      if (typeof o.label !== "string") return null;
      options.push({
        label: o.label,
        description: typeof o.description === "string" ? o.description : undefined,
        preview: readOptionalString(o, "preview"),
      });
    }
    questions.push({
      question: q.question,
      header: q.header,
      options,
      multiSelect: q.multiSelect === true,
      allowOther: q.allowOther === true || q.isOther === true,
      allowEmpty: q.allowEmpty === true,
      placeholder: readOptionalString(q, "placeholder"),
      dismissLabel: readOptionalString(q, "dismissLabel"),
    });
  }
  return questions.length > 0 ? questions : null;
}

export function questionShowsTextInput(question: QuestionItem): boolean {
  return question.options.length === 0 || question.allowOther;
}

export function shouldSubmitEmptyOnDismiss(questions: readonly QuestionItem[]): boolean {
  return (
    questions.length > 0 &&
    questions.every((question) => question.allowEmpty && question.options.length === 0)
  );
}

export function resolveDismissLabel(questions: readonly QuestionItem[], fallback?: string): string {
  const custom = questions.find((q) => q.dismissLabel && q.dismissLabel.trim().length > 0)?.dismissLabel;
  if (custom) return custom;
  if (fallback) return fallback;
  return shouldSubmitEmptyOnDismiss(questions) ? "跳过" : "取消";
}

export type QuestionCardMode = "buttons" | "buttons_with_other" | "form";

export function questionCardMode(questions: readonly QuestionItem[]): QuestionCardMode {
  if (questions.length === 1) {
    const q = questions[0]!;
    if (!q.multiSelect && q.options.length > 0) {
      return q.allowOther ? "buttons_with_other" : "buttons";
    }
  }
  return "form";
}

export function buildActionResponse(action: PermissionAction): AgentPermissionResponse {
  if (action.behavior === "allow") {
    return action.synthetic
      ? { behavior: "allow" }
      : { behavior: "allow", selectedActionId: action.id };
  }
  return action.synthetic
    ? { behavior: "deny", message: "Denied by user" }
    : { behavior: "deny", selectedActionId: action.id, message: "Denied by user" };
}

export function formatAnswerSummary(answers: Record<string, string>, maxLen = 200): string {
  const entries = Object.entries(answers);
  if (entries.length === 0) return "（空）";
  const text = entries
    .map(([header, val]) => `${header}: ${val === "" ? "（空）" : val}`)
    .join("；");
  if (maxLen <= 1) return text.slice(0, maxLen);
  return text.length > maxLen ? `${text.slice(0, maxLen - 1)}…` : text;
}

export function buildSingleOptionAnswer(
  question: QuestionItem,
  optionIndex: number,
): { answers: Record<string, string>; summary: string } | null {
  if (!Number.isInteger(optionIndex) || optionIndex < 0 || optionIndex >= question.options.length) {
    return null;
  }
  const label = question.options[optionIndex]!.label;
  const answers = { [question.header]: label };
  return { answers, summary: formatAnswerSummary(answers) };
}

function parseOptionIndex(raw: unknown, max: number): number | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  const index = Number(trimmed);
  if (!Number.isInteger(index) || index < 0 || index >= max) return null;
  return index;
}

function collectSelectedLabels(question: QuestionItem, rawSel: unknown): string[] {
  const rawValues = question.multiSelect
    ? (Array.isArray(rawSel) ? rawSel : typeof rawSel === "string" ? [rawSel] : [])
    : (typeof rawSel === "string" ? [rawSel] : []);
  const seen = new Set<number>();
  const labels: string[] = [];
  for (const val of rawValues) {
    const idx = parseOptionIndex(val, question.options.length);
    if (idx === null || seen.has(idx)) continue;
    seen.add(idx);
    labels.push(question.options[idx]!.label);
  }
  return labels;
}

export function buildQuestionSubmitAnswers(
  questions: readonly QuestionItem[],
  formValue: Record<string, unknown> | undefined,
  mode: "buttons_with_other" | "form",
): { ok: true; answers: Record<string, string>; summary: string } | { ok: false; error: string } {
  if (questions.length === 0) {
    return { ok: false, error: "问题列表为空" };
  }
  if (mode === "buttons_with_other") {
    const q0 = questions[0]!;
    const raw = formValue?.["q0_txt"];
    const text = typeof raw === "string" ? raw.trim() : "";
    if (!text) {
      return { ok: false, error: "请输入自定义回答，或直接点击上方选项按钮。" };
    }
    const answers = { [q0.header]: text };
    return { ok: true, answers, summary: formatAnswerSummary(answers) };
  }

  const answers: Record<string, string> = {};
  const missing: string[] = [];
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i]!;
    const selectedLabels = q.options.length > 0 ? collectSelectedLabels(q, formValue?.[`q${i}_sel`]) : [];
    const rawText = formValue?.[`q${i}_txt`];
    const otherText = typeof rawText === "string" ? rawText.trim() : "";

    if (questionShowsTextInput(q)) {
      if (otherText.length > 0) {
        // 多选保留已选项并追加自定义文本；单选时自定义文本替代下拉选项，与 Paseo 桌面端一致。
        answers[q.header] = q.multiSelect ? [...selectedLabels, otherText].join(", ") : otherText;
        continue;
      }
      if (selectedLabels.length > 0) {
        answers[q.header] = selectedLabels.join(", ");
        continue;
      }
      if (q.allowEmpty) {
        if (q.options.length === 0) answers[q.header] = "";
        continue;
      }
      missing.push(q.header || `第 ${i + 1} 题`);
      continue;
    }

    if (selectedLabels.length > 0) {
      answers[q.header] = selectedLabels.join(", ");
    } else {
      missing.push(q.header || `第 ${i + 1} 题`);
    }
  }
  if (missing.length > 0) {
    return { ok: false, error: `请完成必答题：${missing.join("、")}` };
  }
  return { ok: true, answers, summary: formatAnswerSummary(answers) };
}

export function buildQuestionAnswerResponse(
  answers: Record<string, string>,
  rawInput?: Record<string, unknown>,
): AgentPermissionResponse {
  return {
    behavior: "allow",
    updatedInput: { ...(rawInput ?? {}), answers },
  };
}

export function buildQuestionDismissResponse(
  questions: readonly QuestionItem[],
  rawInput?: Record<string, unknown>,
): AgentPermissionResponse {
  if (shouldSubmitEmptyOnDismiss(questions)) {
    const answers = Object.fromEntries(questions.map((q) => [q.header, ""]));
    return {
      behavior: "allow",
      updatedInput: { ...(rawInput ?? {}), answers },
    };
  }
  return { behavior: "deny", message: "Dismissed by user" };
}
