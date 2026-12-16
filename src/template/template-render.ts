import { composeEscapedSolverPrompt } from "./solver-prompt.js";
import {
  extractMalformedPlaceholders,
  VARIABLE_PLACEHOLDER_PATTERN,
} from "./variable-template.js";

export type TemplateRenderResult =
  | { ok: true; text: string }
  | { ok: false; message: string };

const listed = (noun: string, names: readonly string[]): string =>
  `${noun}${names.length === 1 ? "" : "s"}: ${names.join(", ")}`;

export const renderTemplate = (
  template: string,
  vars: Readonly<Record<string, string>>,
): TemplateRenderResult => {
  // Reject malformed placeholders so a misspelled reference cannot silently reach the model.
  const malformed = extractMalformedPlaceholders(template);
  if (malformed.length > 0) {
    return {
      ok: false,
      message:
        `${listed("Malformed template placeholder", malformed)}. ` +
        `Use exactly {{name}} — an identifier of letters, digits and underscores, ` +
        `no spaces or dots — or escape a literal as \\{{...}}.`,
    };
  }

  // Capture each own value once so rendering uses exactly what was validated.
  const values = new Map<string, string>();
  const missing: string[] = [];
  const notText: string[] = [];
  for (const match of template.matchAll(VARIABLE_PLACEHOLDER_PATTERN)) {
    const name = match[1];
    if (name === undefined || values.has(name)) continue;
    const value = Object.hasOwn(vars, name) ? vars[name] : undefined;
    if (value === undefined) missing.push(name);
    else if (typeof value !== "string") notText.push(name);
    values.set(name, value ?? "");
  }
  if (missing.length) return { ok: false, message: listed("Missing required variable", missing) };
  if (notText.length) return { ok: false, message: listed("Value that is not a string, for variable", notText) };
  return { ok: true, text: composeEscapedSolverPrompt(template, values) };
};
