// Public surface of src/contextfiles (ported from internal/contextfiles).

export {
  buildContextContributions,
  type ContextContribution,
} from "./contribution.ts";
export {
  CONTEXT_FILES_CONTRIBUTION,
  CONTEXT_FILES_PLUGIN,
  CONTEXT_FILES_PLUGIN_ID,
} from "./plugin.ts";
export {
  buildContextString,
  defaultRuleContent,
  ensureRuleFile,
  type FileContent,
  loadContextFiles,
  type LoadResult,
  loadRuleFile,
  ruleFile,
  ruleFilePath,
  safeContextFilePath,
  wellKnownFiles,
} from "./contextfiles.ts";
