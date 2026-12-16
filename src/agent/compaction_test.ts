// Focused tests for the compaction settings bridge (port of compaction.go).

import { assertEquals } from "../compat/assert.ts";
import { compactionSettingsFromConfig } from "./compaction.ts";
import { test } from "#testing";

test("compactionSettingsFromConfig copies every field", () => {
  assertEquals(
    compactionSettingsFromConfig({
      enabled: true,
      reserveTokens: 1000,
      keepRecentTokens: 2000,
      threshold: 0.7,
      targetRatio: 0.4,
      tokenizer: "deepseek",
      tokenizerModel: "deepseek-v3",
      template: "summary",
    }),
    {
      enabled: true,
      reserveTokens: 1000,
      keepRecentTokens: 2000,
      threshold: 0.7,
      targetRatio: 0.4,
      tokenizer: "deepseek",
      tokenizerModel: "deepseek-v3",
      template: "summary",
    },
  );
});

test("compactionSettingsFromConfig keeps zero limits for later normalization", () => {
  assertEquals(
    compactionSettingsFromConfig({
      enabled: false,
      reserveTokens: 0,
      keepRecentTokens: 0,
    }),
    {
      enabled: false,
      reserveTokens: 0,
      keepRecentTokens: 0,
      threshold: undefined,
      targetRatio: undefined,
      tokenizer: undefined,
      tokenizerModel: undefined,
      template: undefined,
    },
  );
});
