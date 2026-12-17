import { assert, assertEquals, assertThrows } from "../compat/assert.ts";
import {
  formatRoleLocator,
  lookupExpression,
  parseElementTarget,
} from "./target.ts";
import { test } from "#testing";

test("parses snapshot ref aliases and rejects invalid refs", () => {
  for (const input of ["@12", "[12]", "ref=12"]) {
    const target = parseElementTarget(input);
    assertEquals(target.kind, "ref");
    assertEquals(target.ref, 12);
  }
  for (const input of ["@0", "@x", "ref=-1"]) {
    assertThrows(() => parseElementTarget(input), /snapshot ref/);
  }
  assertEquals(parseElementTarget("[data-kind=button]").kind, "css");
});

test("parses explicit CSS, XPath, href and role locators", () => {
  assertEquals(parseElementTarget("button.save").kind, "css");
  assertEquals(parseElementTarget("css=button.save").value, "button.save");
  assertEquals(parseElementTarget("xpath=//button").kind, "xpath");
  assertEquals(parseElementTarget("href=/docs").kind, "href");
  assertEquals(parseElementTarget("loc=#save").kind, "strict-css");
  assertEquals(parseElementTarget("loc=css:#save").kind, "strict-css");
  assertEquals(parseElementTarget("loc=xpath://button").kind, "xpath");
  assertEquals(parseElementTarget("loc=href:/docs").kind, "href");
  const role = parseElementTarget('loc=role:button[name="Save \\"draft\\""]');
  assertEquals(role.kind, "role");
  assertEquals(role.role, "button");
  assertEquals(role.name, 'Save "draft"');
  assertEquals(
    formatRoleLocator(role.role, role.name),
    'loc=role:button[name="Save \\"draft\\""]',
  );
  assertThrows(
    () => parseElementTarget("loc=text:Save"),
    /unsupported locator scheme/,
  );
  assertThrows(() => parseElementTarget("loc=css:"), /empty value/);
});

test("lookup expressions enforce strict and href uniqueness", () => {
  assert(
    lookupExpression(parseElementTarget("loc=css:button")).includes(
      "locator matched",
    ),
  );
  assert(
    lookupExpression(parseElementTarget("loc=href:/docs")).includes(
      "href locator matched",
    ),
  );
  assert(
    lookupExpression(parseElementTarget("xpath=//button")).includes(
      "document.evaluate",
    ),
  );
  assertThrows(
    () => lookupExpression(parseElementTarget("@1")),
    /not a DOM-document selector/,
  );
});
