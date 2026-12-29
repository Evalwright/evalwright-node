import type { PreparedTemplate } from "./contracts.js";

export type TemplateRenderResult =
  | { ok: true; text: string }
  | { ok: false; message: string };

const listed = (noun: string, names: readonly string[]): string =>
  `${noun}${names.length === 1 ? "" : "s"}: ${names.join(", ")}`;

// Detect value delimiters even when whitespace or invisible characters separate their parts.
const SKIPPED = "[\\s\\p{Cf}]*";
const VALUE_BLOCK_DELIMITER = new RegExp(`<(?=${SKIPPED}(?:/${SKIPPED})?value${SKIPPED}(?:[\\s/>]|$))`, "giu");

export const escapeValue = (value: string): string => value.replace(VALUE_BLOCK_DELIMITER, "&lt;");

export const renderTemplate = (
  template: PreparedTemplate,
  vars: Readonly<Record<string, string>>,
): TemplateRenderResult => {
  if (!Array.isArray(template)) return { ok: false, message: template.error };

  // Capture each own value once so rendering uses exactly what was validated.
  const values = new Map<string, string>();
  const missing: string[] = [];
  const notText: string[] = [];
  for (const part of template) {
    if (typeof part === "string" || values.has(part.name)) continue;
    const { name } = part;
    const value = Object.hasOwn(vars, name) ? vars[name] : undefined;
    if (value === undefined) missing.push(name);
    else if (typeof value !== "string") notText.push(name);
    values.set(name, value ?? "");
  }
  if (missing.length) return { ok: false, message: listed("Missing required variable", missing) };
  if (notText.length) {
    const rule = notText.length === 1 ? "Variable must be a string" : "Variables must be strings";
    return { ok: false, message: `${rule}: ${notText.join(", ")}` };
  }

  const text = template.map(part => {
    if (typeof part === "string") return part;
    const value = values.get(part.name)!;
    return part.escape === "value" ? escapeValue(value) : value;
  }).join("");
  return { ok: true, text };
};
