// Presentation helpers for tool-call transcript rows.

import type { TranscriptRow } from "./transcript.ts";

/** The AI-provided `desc` argument: what a bash command is doing. */
export function bashDesc(args: Record<string, unknown> | undefined): string {
  const d = args?.["desc"];
  return typeof d === "string" ? d.replace(/\s+/g, " ").trim() : "";
}

/** The one-line tool summary shown while collapsed. */
export function toolSummary(row: TranscriptRow): string {
  const tool = (row.toolName ?? "").toLowerCase();
  const args = row.toolArgs ?? {};
  if (tool === "bash") {
    const desc = bashDesc(row.toolArgs);
    if (desc !== "") {
      const command = row.toolArgs?.["command"];
      if (
        typeof command === "string" &&
        command.trim() !== "" &&
        command !== desc
      ) {
        return firstLine(`${desc} — ${command.trim()}`);
      }
      return firstLine(desc);
    }
  }
  if (
    (tool === "read" ||
      tool === "write" ||
      tool === "edit" ||
      tool === "insert" ||
      tool === "ls") &&
    typeof args["path"] === "string" &&
    args["path"].trim() !== ""
  ) {
    return firstLine(args["path"].trim());
  }
  if (tool === "grep") {
    const pattern =
      typeof args["pattern"] === "string" ? args["pattern"].trim() : "";
    const searchPath =
      typeof args["path"] === "string" ? args["path"].trim() : "";
    if (pattern !== "") {
      return firstLine(
        searchPath !== "" ? `${pattern} — ${searchPath}` : pattern,
      );
    }
  }
  if (tool === "find") {
    const pattern =
      typeof args["pattern"] === "string" ? args["pattern"].trim() : "";
    if (pattern !== "") return firstLine(pattern);
  }
  if (row.text !== "") return firstLine(row.text);
  if (row.toolArgs !== undefined) {
    const value = Object.values(row.toolArgs)[0];
    if (typeof value === "string") return firstLine(value);
  }
  return "";
}

function firstLine(text: string): string {
  const newline = text.indexOf("\n");
  return newline === -1 ? text : text.slice(0, newline);
}
