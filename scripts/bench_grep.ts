// Reproducible GrepTool benchmark. This measures the production tool, including
// directory traversal, worker startup, file reads, matching, and result formatting.
// It does not shell out to grep/ripgrep.
//
// Run: npm run bench:grep -- --iterations 9 --warmup 2 --json /tmp/grep-bench.json

import { runtime } from "../src/platform/runtime.ts";
import { cpus, platform, release } from "node:os";
import { performance } from "node:perf_hooks";
import { writeFileSync } from "node:fs";
import * as path from "../src/compat/path.ts";
import {
  createRegistry,
  GrepTool,
  type ToolContext,
} from "../src/tools/mod.ts";

interface Options {
  iterations: number;
  warmup: number;
  json: string | null;
}

interface Scenario {
  name: string;
  build: (dir: string) => Promise<{ files: number; bytes: number }>;
  params: Record<string, unknown>;
  /** At least one match is expected unless this is false. */
  expectMatches?: boolean;
  /** Optional result note that must be present (for example a fallback). */
  expectedNote?: string;
}

interface Sample {
  ms: number;
  matches: number;
  outputChars: number;
}

const ctx: ToolContext = {};

function parseOptions(): Options {
  const options: Options = { iterations: 7, warmup: 2, json: null };
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--iterations")
      options.iterations = positiveInt(args[++i], arg);
    else if (arg === "--warmup")
      options.warmup = nonNegativeInt(args[++i], arg);
    else if (arg === "--json") options.json = args[++i] ?? null;
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (options.json === null) throw new Error("--json requires an output path");
  return options;
}

function positiveInt(value: string | undefined, flag: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1)
    throw new Error(`${flag} requires a positive integer`);
  return parsed;
}

function nonNegativeInt(value: string | undefined, flag: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0)
    throw new Error(`${flag} requires a non-negative integer`);
  return parsed;
}

function write(dir: string, name: string, text: string): void {
  const file = path.join(dir, name);
  runtime.mkdirSync(path.dirname(file), { recursive: true });
  runtime.writeTextFileSync(file, text);
}

async function populate(
  dir: string,
  files: number,
  content: (index: number) => string,
): Promise<{ files: number; bytes: number }> {
  let bytes = 0;
  for (let i = 0; i < files; i++) {
    const text = content(i);
    bytes += Buffer.byteLength(text);
    write(dir, `src/file-${String(i).padStart(4, "0")}.txt`, text);
  }
  return { files, bytes };
}

const scenarios: Scenario[] = [
  {
    name: "tiny-single-file",
    build: (dir) => populate(dir, 1, () => "needle\nother\n"),
    params: { pattern: "needle", path: "." },
  },
  {
    name: "small-1000-files",
    build: (dir) =>
      populate(
        dir,
        1000,
        (i) => `line ${i}\n`.repeat(20) + (i % 10 === 0 ? "needle\n" : ""),
      ),
    params: { pattern: "needle", path: "." },
  },
  {
    name: "small-1000-files-include",
    build: (dir) =>
      populate(dir, 1000, (i) => `line ${i}\n`.repeat(20) + "needle\n"),
    params: { pattern: "needle", path: ".", include: "*.txt" },
  },
  {
    name: "large-file-sparse",
    build: async (dir) => {
      const lines = Array.from(
        { length: 80_000 },
        (_, i) => `ordinary source line ${i} with some text`,
      );
      lines[40_000] = "needle in a large file";
      const text = lines.join("\n") + "\n";
      write(dir, "large.txt", text);
      return { files: 1, bytes: Buffer.byteLength(text) };
    },
    params: { pattern: "needle", path: ".", maxResults: 1000 },
  },
  {
    name: "large-file-no-match",
    build: async (dir) => {
      const text = "ordinary source line with some text\n".repeat(190_000);
      write(dir, "large.txt", text);
      return { files: 1, bytes: Buffer.byteLength(text) };
    },
    params: { pattern: "ABSENT_PATTERN_9f42c87d", path: ".", maxResults: 1000 },
    expectMatches: false,
  },
  {
    name: "large-file-dense-limit-100",
    build: async (dir) => {
      const text = "needle dense match\n".repeat(220_000);
      write(dir, "large.txt", text);
      return { files: 1, bytes: Buffer.byteLength(text) };
    },
    params: { pattern: "needle", path: ".", maxResults: 100 },
  },
  {
    name: "small-1000-files-limit-1",
    build: (dir) => populate(dir, 1000, () => "needle\n".repeat(20)),
    params: { pattern: "needle", path: ".", maxResults: 1 },
  },
  {
    name: "invalid-regex-literal-fallback",
    build: (dir) => populate(dir, 100, (i) => `line ${i}\nneedle[literal]\n`),
    params: { pattern: "needle[", path: "." },
    expectedNote: "invalid regex; fell back to literal search",
  },
  {
    name: "regex-timeout-literal-rescan",
    build: (dir) =>
      populate(dir, 100, () => "a".repeat(40) + "!\nneedle[(a|a)+$]\n"),
    params: { pattern: "(a|a)+$", path: "." },
    expectedNote: "regex matching timed out; fell back to literal search",
  },
];

function percentile(sorted: number[], fraction: number): number {
  if (sorted.length === 1) return sorted[0];
  const index = (sorted.length - 1) * fraction;
  const lower = Math.floor(index);
  return (
    sorted[lower] + (sorted[Math.ceil(index)] - sorted[lower]) * (index - lower)
  );
}

function round(value: number, digits = 3): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

async function runScenario(
  scenario: Scenario,
  options: Options,
): Promise<Record<string, unknown>> {
  const dir = runtime.makeTempDirSync();
  const workload = await scenario.build(dir);
  const tool = new GrepTool(createRegistry(dir, undefined), {
    matchTimeoutMs: 50,
  });
  const samples: Sample[] = [];

  for (let i = 0; i < options.warmup + options.iterations; i++) {
    const started = performance.now();
    const result = await tool.execute(ctx, scenario.params);
    const ms = performance.now() - started;
    const matches = result.text
      .split("\n")
      .filter((line) => /:\d+:/.test(line)).length;
    if (
      scenario.expectedNote !== undefined &&
      !result.text.includes(scenario.expectedNote)
    ) {
      throw new Error(
        `${scenario.name}: missing result note ${scenario.expectedNote}`,
      );
    }
    if (i >= options.warmup)
      samples.push({ ms, matches, outputChars: result.text.length });
    else if (scenario.expectMatches !== false && matches === 0)
      throw new Error(`${scenario.name}: warmup found no matches`);
  }

  if (
    scenario.expectMatches !== false &&
    samples.every((sample) => sample.matches === 0)
  ) {
    throw new Error(`${scenario.name}: no matches found`);
  }
  const times = samples.map((sample) => sample.ms).sort((a, b) => a - b);
  const mib = workload.bytes / (1024 * 1024);
  const medianMs = percentile(times, 0.5);
  return {
    scenario: scenario.name,
    files: workload.files,
    inputMiB: round(mib),
    iterations: samples.length,
    matches: samples[0]?.matches ?? 0,
    outputChars: samples[0]?.outputChars ?? 0,
    minMs: round(times[0]),
    medianMs: round(medianMs),
    p95Ms: round(percentile(times, 0.95)),
    maxMs: round(times[times.length - 1]),
    medianMiBPerSec: round(medianMs > 0 ? mib / (medianMs / 1000) : 0, 2),
    samplesMs: samples.map((sample) => round(sample.ms)),
  };
}

const options = parseOptions();
const cpu = cpus()[0];
const report = {
  tool: "src/tools/grep.ts GrepTool.execute",
  node: process.version,
  platform: platform(),
  release: release(),
  cpu: cpu ? { model: cpu.model, logicalCpus: cpus().length } : null,
  iterations: options.iterations,
  warmup: options.warmup,
  note: "Wall-clock includes traversal, worker startup, reads, matching, and formatting. Warmups are excluded. Input MiB is fixture size, not actual bytes read when a result limit stops the scan early.",
  results: [] as Record<string, unknown>[],
};

for (const scenario of scenarios) {
  const result = await runScenario(scenario, options);
  report.results.push(result);
  console.error(
    `${scenario.name}: median=${result.medianMs}ms p95=${result.p95Ms}ms ${result.medianMiBPerSec}MiB/s matches=${result.matches}`,
  );
}

if (options.json !== null)
  writeFileSync(options.json, JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify(report, null, 2));
