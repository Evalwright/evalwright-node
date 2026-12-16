import {
  applyTemplateSubstitution,
  resolveTemplateVariables,
  substituteReferences,
  type SubstitutionVarSource,
} from "./variable-template.js";

export const BRAID_FLOWCHART_HEADER_PATTERN = /^\s*(flowchart|graph)\s+TD\s*;?\s*$/m;

// Benchmarks reject delimiters before a run. The SDK escapes them to preserve user input.
export type DelimiterInValue = "refuse" | "escape";

export const composeSolverPrompt = (
  content: string,
  vars: Record<string, string>,
  declared: readonly SubstitutionVarSource[],
  delimiterInValue: DelimiterInValue,
): string => {
  if (!BRAID_FLOWCHART_HEADER_PATTERN.test(content)) return applyTemplateSubstitution(content, vars, declared);
  const formatValue = delimiterInValue === "escape" ? escapeValue : checkedValue;
  const blocks = resolveTemplateVariables(content, vars, declared)
    .map(({ name, value }) => valueBlock(name, formatValue(value, name)));
  return frameGraph(content, blocks);
};

export const composeEscapedSolverPrompt = (content: string, values: ReadonlyMap<string, string>): string => {
  if (!BRAID_FLOWCHART_HEADER_PATTERN.test(content)) {
    return substituteReferences(content, name => values.get(name)!);
  }
  const blocks = Array.from(values, ([name, value]) => valueBlock(name, escapeValue(value)));
  return frameGraph(content, blocks);
};

const valueBlock = (name: string, value: string): string => `<value name="${name}">\n${value}\n</value>`;

const frameGraph = (content: string, blocks: string[]): string => {
  if (!blocks.length) return `${BRAID_SOLVER_FRAME}\n\n${content}`;
  return `${BRAID_SOLVER_FRAME}\n\n${VALUES_PREAMBLE}\n${blocks.join("\n")}\n\n${content}`;
};

// Tell the solver to execute the graph so it returns only the final response.
export const BRAID_SOLVER_FRAME =
  "The flowchart below is the procedure to follow. Work through it, then write only the response its Compose step produces — not the flowchart, its node labels or your reasoning.";

const VALUES_PREAMBLE =
  "Below are this task's variable values. Wherever the flowchart shows {{name}}, use the value given for that name, exactly as written.";

// Detect value delimiters even when whitespace or invisible characters separate their parts.
const SKIPPED = "[\\s\\p{Cf}]*";
const VALUE_BLOCK_DELIMITER = new RegExp(`<(?=${SKIPPED}(?:/${SKIPPED})?value${SKIPPED}(?:[\\s/>]|$))`, "giu");

// Check the same value boundaries at preflight and during rendering.
export const isBlockSafeValue = (value: string): boolean => value.search(VALUE_BLOCK_DELIMITER) === -1;

const escapeValue = (value: string): string => value.replace(VALUE_BLOCK_DELIMITER, "&lt;");

const checkedValue = (value: string, name: string): string => {
  if (!isBlockSafeValue(value)) throw new UnsafeVariableValueError(name);
  return value;
};

export class UnsafeVariableValueError extends Error {
  constructor(readonly variable: string) {
    super(
      `Variable {{${variable}}} contains a value block delimiter — "<value" or "</value", however spaced — and cannot be passed with a BRAID version. Remove it from the value.`,
    );
    this.name = "UnsafeVariableValueError";
  }
}
