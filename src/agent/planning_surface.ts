// Read-only planning surface shared by the Agent loop and the Runtime planning
// resolver. A planning turn exposes only inspection tools and instructs the
// model to stop before implementation.

/** Reports whether a tool is part of the read-only planning surface. */
export function planningTool(name: string): boolean {
  switch (name) {
    case "read":
    case "ls":
    case "find":
    case "grep":
    case "plan":
    case "question":
      return true;
    default:
      return false;
  }
}

/** Filters tool definitions down to the read-only planning surface. */
export function planningSurface<T extends { name: string; kind?: string }>(
  definitions: readonly T[],
): T[] {
  return definitions.filter(
    (definition) =>
      definition.kind !== "hosted" && planningTool(definition.name),
  );
}

/** Prompt fragment appended for one read-only planning turn. */
export const planningPrompt =
  "\n\nThis request is read-only planning. Inspect only with available read tools. Present a plan, risks and verification steps. Stop before implementation and wait for a new user request.";
