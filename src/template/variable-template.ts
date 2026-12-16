// Use one grammar across the editor, SDK and server so they agree on required variables.

export const VARIABLE_NAME_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

export const VARIABLE_NAME_PATTERN_SOURCE = "[a-zA-Z_][a-zA-Z0-9_]*";

// Whitespace inside braces is invalid and escaped openings stay literal.
export const VARIABLE_PLACEHOLDER_PATTERN = new RegExp(
  `(?<!\\\\)\\{\\{(${VARIABLE_NAME_PATTERN_SOURCE})\\}\\}`,
  "g",
);

// Match escaped openings first so a literal placeholder survives substitution.
export const VARIABLE_SUBSTITUTION_PATTERN = new RegExp(
  `\\\\\\{\\{|(?<!\\\\)\\{\\{(${VARIABLE_NAME_PATTERN_SOURCE})\\}\\}`,
  "g",
);

export const isValidVariableName = (name: string): boolean =>
  VARIABLE_NAME_PATTERN.test(name.trim());

// Preserve first occurrence order when listing variable names.
export const extractVariableReferences = (body: string): string[] => {
  const seen = new Set<string>();
  const order: string[] = [];
  // Use matchAll to avoid sharing a mutable regex cursor between calls.
  for (const match of body.matchAll(VARIABLE_PLACEHOLDER_PATTERN)) {
    const name = match[1];
    if (name === undefined || seen.has(name)) continue;
    seen.add(name);
    order.push(name);
  }
  return order;
};

// Loose matching catches invalid placeholders the strict substitution pattern would skip.
const MALFORMED_PLACEHOLDER_PATTERN = new RegExp(
  `(?<!\\\\)\\{\\{([^{}]*)\\}\\}`,
  "g",
);

export const extractMalformedPlaceholders = (body: string): string[] => {
  const seen = new Set<string>();
  const order: string[] = [];
  for (const match of body.matchAll(MALFORMED_PLACEHOLDER_PATTERN)) {
    const inner = match[1];
    if (inner === undefined || VARIABLE_NAME_PATTERN.test(inner)) continue;
    const token = match[0];
    if (seen.has(token)) continue;
    seen.add(token);
    order.push(token);
  }
  return order;
};

// An empty string is valid only for optional variables.
export interface SubstitutionVarSource {
  name: string;
  defaultValue: string | null;
  required: boolean;
}

// Use the same fallback order during preflight and rendering to avoid inconsistent case validation.
export const resolveVariableValue = (
  vars: Readonly<Record<string, string>>,
  name: string,
  declaration: Pick<SubstitutionVarSource, "defaultValue"> | undefined,
): string => (Object.hasOwn(vars, name) ? vars[name] : undefined) ?? declaration?.defaultValue ?? "";

const resolveReference = (
  refName: string,
  vars: Record<string, string>,
  byName: ReadonlyMap<string, SubstitutionVarSource>,
): string => {
  const decl = byName.get(refName);
  if (!decl) {
    throw new Error(`Template references undeclared variable {{${refName}}}`);
  }
  const resolved = resolveVariableValue(vars, refName, decl);
  if (decl.required && resolved.trim() === "") {
    throw new Error(`Required variable {{${refName}}} resolved to an empty value`);
  }
  return resolved;
};

// Substitute once so placeholder syntax in a supplied value stays literal.
export const substituteReferences = (text: string, valueFor: (name: string) => string): string =>
  text.replace(VARIABLE_SUBSTITUTION_PATTERN, (_full: string, name?: string) =>
    name === undefined ? "{{" : valueFor(name),
  );

export const applyTemplateSubstitution = (
  text: string,
  vars: Record<string, string>,
  declared: readonly SubstitutionVarSource[],
): string => {
  const byName = new Map(declared.map((d) => [d.name, d] as const));
  return substituteReferences(text, name => resolveReference(name, vars, byName));
};

// Keep values outside graph labels so they cannot change the graph structure.
export const resolveTemplateVariables = (
  text: string,
  vars: Record<string, string>,
  declared: readonly SubstitutionVarSource[],
): Array<{ name: string; value: string }> => {
  const byName = new Map(declared.map((d) => [d.name, d] as const));
  return extractVariableReferences(text).map(name => ({ name, value: resolveReference(name, vars, byName) }));
};
