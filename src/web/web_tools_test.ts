// Tests for the built-in web capability: provider resolution, HTTP fetch,
// DeepSeek native search mapping, and the model-facing tool contributions.

import { assert, assertEquals } from "../compat/assert.ts";
import {
  defaultSettings,
  marshalSettings,
  parseSettings,
} from "../config/settings.ts";
import { createRegistry } from "../tools/tool.ts";
import {
  classifyContentType,
  htmlToMarkdown,
  validateFetchUrl,
} from "./http_fetch.ts";
import {
  createWebToolsContribution,
  resolveWebSearchConfig,
  WEB_TOOLS_PLUGIN_ID,
} from "./plugin.ts";
import { mergeSearchResults, parseSearchArgs } from "./tools.ts";
import { test } from "#testing";

function webSettings() {
  const settings = defaultSettings();
  settings.webSearch = {
    enabled: true,
    apiKey: "test-key",
    baseUrl: "https://search.example.test/v1",
  };
  return settings;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("search config reuses the DeepSeek provider when the configured one is unavailable", () => {
  const settings = defaultSettings();
  settings.webSearch = { enabled: true, provider: "openai" };
  settings.providers = {
    ...settings.providers,
    "deepseek-openai": {
      ...(settings.providers?.["deepseek-openai"] ?? { models: [] }),
      apiKey: "deepseek-key",
    },
  };
  const cfg = resolveWebSearchConfig(settings);
  assertEquals(cfg.providerName, "deepseek-openai");
  assertEquals(cfg.apiKey, "deepseek-key");
  assertEquals(cfg.baseURL, "https://api.deepseek.com/anthropic/v1");
});

test("explicit API key and base URL take precedence for search", () => {
  const cfg = resolveWebSearchConfig(webSettings());
  assertEquals(cfg.apiKey, "test-key");
  assertEquals(cfg.baseURL, "https://search.example.test/v1/messages");
});

test("search arguments validate and deduplicate queries", () => {
  assertEquals(parseSearchArgs({ queries: ["a", "a", " b "] }), ["a", "b"]);
  assertThrows(() => parseSearchArgs({ queries: [] }), /at least one/);
  assertThrows(() => parseSearchArgs({ queries: ["a", ""] }), /non-empty/);
  assertThrows(
    () => parseSearchArgs({ queries: ["a", "b", "c"] }, 2),
    /at most 2/,
  );
});

test("search results merge round-robin and deduplicate URLs", () => {
  const merged = mergeSearchResults(
    ["one", "two"],
    [
      {
        content: "answer one",
        sources: [{ url: "https://a.test" }, { url: "https://shared.test" }],
        truncated: false,
      },
      {
        sources: [{ url: "https://shared.test" }, { url: "https://b.test" }],
        truncated: false,
      },
    ],
    3,
  );
  assertEquals(
    merged.sources.map((source) => source.url),
    ["https://a.test", "https://shared.test", "https://b.test"],
  );
  assertEquals(merged.content, "### one\n\nanswer one");
  assertEquals(merged.truncated, false);
});

test("web_search and web_fetch tools execute through the contribution", async () => {
  const calls: string[] = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push(url);
    if (url.includes("search.example.test")) {
      assertEquals(
        (init?.headers as Record<string, string>)["x-api-key"],
        "test-key",
      );
      return jsonResponse({
        content: [
          {
            type: "web_search_tool_result",
            content: [
              {
                type: "web_search_result",
                url: "https://docs.example.test/page",
                title: "Example Docs",
                snippet: "A useful snippet",
                page_age: "1 day ago",
              },
            ],
          },
          { type: "text", text: "Summary answer." },
        ],
      });
    }
    return new Response(
      "<html><head><title>T</title><script>bad()</script></head><body><h1>Hello</h1><p>Read <a href='https://x.test'>this</a></p></body></html>",
      { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
    );
  };
  const settings = webSettings();
  const contribution = createWebToolsContribution(settings, {
    fetch: fakeFetch,
  });
  assertEquals(contribution.id, WEB_TOOLS_PLUGIN_ID);
  const registry = createRegistry("/tmp", undefined);
  contribution.register(registry);
  try {
    const search = registry.get("web_search");
    assert(search !== undefined, "web_search must register when configured");
    const searchResult = await search.execute({}, { queries: ["hello"] });
    assert(searchResult.text.includes("External web content follows"));
    assert(
      searchResult.text.includes(
        "[Example Docs](https://docs.example.test/page)",
      ),
    );
    assert(searchResult.text.includes("A useful snippet"));
    assert(searchResult.text.includes("Summary answer."));

    const fetchTool = registry.get("web_fetch");
    assert(fetchTool !== undefined, "web_fetch must register");
    const fetchResult = await fetchTool.execute(
      {},
      { url: "https://page.test/doc" },
    );
    assert(
      fetchResult.text.includes("Fetched https://page.test/doc (HTTP 200)"),
    );
    assert(fetchResult.text.includes("# Hello"));
    assert(fetchResult.text.includes("[this](https://x.test)"));
    assert(!fetchResult.text.includes("bad()"), "scripts must be stripped");
  } finally {
    contribution.release(registry);
  }
  assertEquals(registry.get("web_search"), undefined);
  assertEquals(registry.get("web_fetch"), undefined);
  assertEquals(calls.length, 2);
});

test("web_fetch is registered even without search credentials", async () => {
  const settings = defaultSettings();
  settings.webSearch = { enabled: true };
  settings.providers = {};
  const contribution = createWebToolsContribution(settings, {
    fetch: async () =>
      new Response("ok", { headers: { "content-type": "text/plain" } }),
  });
  const registry = createRegistry("/tmp", undefined);
  contribution.register(registry);
  try {
    assert(registry.get("web_fetch") !== undefined);
    assertEquals(registry.get("web_search"), undefined);
  } finally {
    contribution.release(registry);
  }
});

test("HTTP fetch validates URLs and content types", () => {
  assertThrows(
    () => validateFetchUrl("ftp://example.com"),
    /unsupported URL scheme/,
  );
  assertThrows(
    () => validateFetchUrl("https://u:p@example.com"),
    /credentials/,
  );
  assertEquals(classifyContentType("text/html; charset=utf-8"), "html");
  assertEquals(classifyContentType("application/json"), "text");
  assertEquals(classifyContentType("image/png"), undefined);
});

test("HTML conversion strips non-visible content and keeps structure", () => {
  const markdown = htmlToMarkdown(
    "<!-- comment --><style>.x{}</style><h2>Title</h2><ul><li>One</li><li><strong>Two</strong></li></ul><pre>a &amp;&amp; b</pre>",
  );
  assert(markdown.includes("## Title"));
  assert(markdown.includes("- One"));
  assert(markdown.includes("- **Two**"));
  assert(markdown.includes("```\na && b\n```"));
  assert(!markdown.includes(".x{}"));
});

function assertThrows(fn: () => unknown, pattern: RegExp): void {
  let error: unknown;
  try {
    fn();
  } catch (caught) {
    error = caught;
  }
  assert(error instanceof Error, "expected an error");
  assert(pattern.test(error.message), `unexpected error: ${error.message}`);
}

test("webSearch settings round-trip the new search/fetch fields", () => {
  const parsed = parseSettings(
    defaultSettings(),
    JSON.stringify({
      webSearch: {
        enabled: true,
        baseUrl: "https://search.example.test/v1",
        apiKey: "secret-key",
        apiKeyEnv: "MY_SEARCH_KEY",
        maxResults: 4,
        maxQueries: 3,
        searchTimeoutMs: 12000,
        fetchTimeoutMs: 15000,
        maxOutputChars: 50000,
      },
    }),
  );
  assertEquals(parsed.webSearch?.baseUrl, "https://search.example.test/v1");
  assertEquals(parsed.webSearch?.apiKey, "secret-key");
  assertEquals(parsed.webSearch?.maxResults, 4);
  assertEquals(parsed.webSearch?.fetchTimeoutMs, 15000);
  const serialized = JSON.parse(marshalSettings(parsed)) as {
    webSearch?: Record<string, unknown>;
  };
  assertEquals(serialized.webSearch?.["apiKeyEnv"], "MY_SEARCH_KEY");
  assertEquals(serialized.webSearch?.["maxOutputChars"], 50000);
});
