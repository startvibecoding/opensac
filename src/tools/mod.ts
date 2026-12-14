// Public surface of src/tools (ported from internal/tools).

export { BashTool, createBashTool, isValidShell } from "./bash.ts";
export { EditTool } from "./edit.ts";
export {
  createFileLockManager,
  defaultFileLockManager,
  FileLockManager,
} from "./file_lock.ts";
export {
  CORE_TOOLS_PLUGIN,
  CORE_TOOLS_PLUGIN_ID,
} from "./core_tools_plugin.ts";
export { FindTool } from "./find.ts";
export {
  createGlob,
  type Glob,
  globMatch,
  GlobSet,
  globToRegex,
} from "./globset.ts";
export { GrepTool } from "./grep.ts";
export {
  createImageGenerationContribution,
  IMAGE_GENERATION_PLUGIN,
  IMAGE_GENERATION_PLUGIN_ID,
  ImageGenerationTool,
} from "./image_generation.ts";
export { type IgnoreLevel, IgnoreStack, parseIgnoreFile } from "./ignore.ts";
export { InsertTool } from "./insert.ts";
export {
  buildFileDiff,
  type FileDiff,
  formatFileDiffSummary,
  formatWriteDiffSummary,
  writeFileAtomic,
  writeFileAtomicWithMode,
} from "./io_helpers.ts";
export {
  BackgroundJob,
  createJobManager,
  formatGoDuration,
  JobManager,
} from "./jobmanager.ts";
export { JobsTool } from "./jobstool.ts";
export { KillTool } from "./killtool.ts";
export { LsTool } from "./ls.ts";
export {
  PLAN_PLUGIN,
  PLAN_PLUGIN_ID,
  PLAN_TOOL_CONTRIBUTION,
  PlanTool,
} from "./plan.ts";
export { type QuestionAsker, QuestionTool } from "./question.ts";
export { ReadTool } from "./read.ts";
export { createSkillRefContribution, SkillRefTool } from "./skill_ref.ts";
export {
  contextWithOperationID,
  contextWithQuestionAsker,
  createDiffToolResult,
  createImageToolResult,
  createInsertToolResult,
  createPlanToolResult,
  createRegistry,
  createRegistryWithConfig,
  createTextToolResult,
  type ExecutionTimeoutProvider,
  type InsertResult,
  operationIDFromContext,
  type PlanStep,
  questionAskerFromContext,
  Registry,
  type RegistryConfig,
  type TaskPlan,
  type Tool,
  type ToolContext,
  toolDefinition,
  type ToolResult,
} from "./tool.ts";
export { WriteTool } from "./write.ts";
