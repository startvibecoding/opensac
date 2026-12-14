// Public surface of src/skills (ported from internal/skills).

export { SKILLS_PLUGIN, SKILLS_PLUGIN_ID } from "./plugin.ts";
export { builtinFS, createBuiltinFS } from "./builtin.ts";
export { builtinFiles } from "./builtin_content.ts";
export {
  createManager,
  createProjectSkillsDir,
  expertCreaterSkillName,
  extractDescription,
  Manager,
  parseReferences,
  projectSkillDirs,
  type Skill,
  type SkillFS,
  type SkillFSEntry,
  type SkillReference,
} from "./skills.ts";
