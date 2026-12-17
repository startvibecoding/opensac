// Element targets accepted by the browser tool. Ported from vibe-browser's
// pkg/browser/target.go: plain CSS remains backward compatible, while snapshot
// refs and explicit locators give agents stable, unambiguous targets.

export type TargetKind =
  "css" | "strict-css" | "xpath" | "href" | "ref" | "role";

export interface ElementTarget {
  kind: TargetKind;
  raw: string;
  value: string;
  role: string;
  name: string;
  ref: number;
}

export interface SnapshotRef {
  backendNodeId: number;
  role: string;
  name: string;
}

export function parseElementTarget(input: string): ElementTarget {
  const raw = input.trim();
  if (raw === "") throw new Error("empty selector");
  const target: ElementTarget = {
    kind: "css",
    raw,
    value: raw,
    role: "",
    name: "",
    ref: 0,
  };

  if (raw.startsWith("@")) return refTarget(raw, raw.slice(1));
  if (raw.startsWith("[") && raw.endsWith("]")) {
    try {
      return refTarget(raw, raw.slice(1, -1));
    } catch {
      // Not a ref marker: preserve bracket-prefixed CSS selectors.
    }
  }
  if (raw.startsWith("ref=")) return refTarget(raw, raw.slice(4));
  if (raw.startsWith("loc=")) {
    const body = raw.slice(4);
    const idx = body.indexOf(":");
    if (idx < 0)
      return validateValue({ ...target, kind: "strict-css", value: body });
    const scheme = body.slice(0, idx);
    const value = body.slice(idx + 1);
    switch (scheme) {
      case "css":
        return validateValue({ ...target, kind: "strict-css", value });
      case "xpath":
        return validateValue({ ...target, kind: "xpath", value });
      case "href":
        return validateValue({ ...target, kind: "href", value });
      case "role":
        return parseRoleTarget(raw, value);
      default:
        throw new Error(
          `unsupported locator scheme "${scheme}"; use loc=css:, loc=xpath:, loc=href:, or loc=role:`,
        );
    }
  }
  for (const scheme of ["css", "xpath", "href"] as const) {
    if (raw.startsWith(`${scheme}=`)) {
      const kind = scheme === "css" ? "css" : scheme;
      return validateValue({
        ...target,
        kind,
        value: raw.slice(scheme.length + 1),
      });
    }
  }
  if (raw.startsWith("role=")) return parseRoleTarget(raw, raw.slice(5));
  return target;
}

function refTarget(raw: string, value: string): ElementTarget {
  const text = value.trim();
  if (!/^[0-9]+$/.test(text) || Number(text) <= 0) {
    throw new Error(
      `invalid snapshot ref "${raw}": expected a positive integer`,
    );
  }
  return { kind: "ref", raw, value: "", role: "", name: "", ref: Number(text) };
}

function parseRoleTarget(raw: string, body: string): ElementTarget {
  const match = /^([A-Za-z][A-Za-z0-9_-]*)(?:\[name=(.+)\])?$/.exec(
    body.trim(),
  );
  if (!match) {
    throw new Error(
      `invalid role locator "${raw}"; use role=button[name="Save"]`,
    );
  }
  return {
    kind: "role",
    raw,
    value: "",
    role: match[1],
    name: match[2] === undefined ? "" : unquoteLocatorName(match[2]),
    ref: 0,
  };
}

function validateValue(target: ElementTarget): ElementTarget {
  if (target.value.trim() === "")
    throw new Error(`empty value in selector "${target.raw}"`);
  return target;
}

function unquoteLocatorName(value: string): string {
  const text = value.trim();
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    try {
      return JSON.parse(text) as string;
    } catch {
      return text.slice(1, -1);
    }
  }
  if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) {
    return text.slice(1, -1).replace(/\\'/g, "'").replace(/\\\\/g, "\\");
  }
  return text;
}

export function formatRoleLocator(role: string, name: string): string {
  return name === ""
    ? `loc=role:${role}`
    : `loc=role:${role}[name=${JSON.stringify(name)}]`;
}

export function validRoleLocatorRole(role: string): boolean {
  return /^[A-Za-z][A-Za-z0-9_-]*$/.test(role);
}

export function targetNeedsObject(target: ElementTarget): boolean {
  return target.kind === "ref" || target.kind === "role";
}

/** Returns JavaScript resolving the target, or null when no DOM node matches. */
export function lookupExpression(target: ElementTarget): string {
  const value = JSON.stringify(target.value);
  switch (target.kind) {
    case "css":
      return `document.querySelector(${value})`;
    case "strict-css":
      return `(function(){var m=document.querySelectorAll(${value});if(m.length===1)return m[0];if(m.length===0)return null;throw new Error('locator matched '+m.length+' elements: '+${value});})()`;
    case "xpath":
      return `(function(){return document.evaluate(${value},document,null,XPathResult.FIRST_ORDERED_NODE_TYPE,null).singleNodeValue;})()`;
    case "href":
      return `(function(){var t=${value};var all=document.querySelectorAll('a[href]');var m=[];for(var i=0;i<all.length;i++){var raw=all[i].getAttribute('href');if(raw===t||all[i].href===t)m.push(all[i]);}if(m.length===1)return m[0];if(m.length===0)return null;throw new Error('href locator matched '+m.length+' elements: '+t);})()`;
    default:
      throw new Error(
        `selector "${target.raw}" is not a DOM-document selector`,
      );
  }
}
