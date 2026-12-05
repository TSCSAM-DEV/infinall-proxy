// src/schema.js — a JSON Schema renderer that survives real-world tool schemas.
//
// A harness can send any schema: $ref chains into $defs, anyOf/oneOf unions,
// type arrays like ["string","null"], enums without a type, arrays of arrays,
// additionalProperties, const, and nesting many levels deep. A renderer that
// only understands `type: object` with plain `properties` silently drops most
// of that, and the model then calls the tool with wrong or missing arguments.
//
// The output is compact text rather than JSON: models follow a signature-style
// rendering far better than raw schema, and it costs a fraction of the tokens.

const MAX_DEPTH = 8;

// resolveRef follows a local $ref such as "#/$defs/Foo" against the root schema.
function resolveRef(ref, root) {
  if (typeof ref !== "string" || !ref.startsWith("#/")) return null;
  const parts = ref.slice(2).split("/").map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"));
  let node = root;
  for (const key of parts) {
    if (!node || typeof node !== "object") return null;
    node = node[key];
  }
  return node && typeof node === "object" ? node : null;
}

// typeName renders the `type` field, which may be a string or an array.
function typeName(type) {
  if (Array.isArray(type)) return type.map((t) => String(t)).join(" | ");
  if (type) return String(type);
  return "";
}

function enumHint(spec) {
  if (Array.isArray(spec?.enum)) {
    const vals = spec.enum.slice(0, 12).map((v) => JSON.stringify(v));
    const more = spec.enum.length > 12 ? `, …${spec.enum.length - 12} more` : "";
    return ` one of: ${vals.join(", ")}${more}`;
  }
  if (spec?.const !== undefined) return ` must be ${JSON.stringify(spec.const)}`;
  return "";
}

// mergeAllOf flattens an allOf at object level: properties and required from
// every branch are combined, because a model needs one flat parameter list.
function mergeAllOf(spec) {
  if (!Array.isArray(spec.allOf) || !spec.allOf.length) return spec;
  const merged = { ...spec, properties: { ...(spec.properties || {}) }, required: [...(spec.required || [])] };
  delete merged.allOf;
  for (const branch of spec.allOf) {
    if (!branch || typeof branch !== "object") continue;
    if (branch.properties) Object.assign(merged.properties, branch.properties);
    if (Array.isArray(branch.required)) {
      for (const r of branch.required) if (!merged.required.includes(r)) merged.required.push(r);
    }
    if (branch.additionalProperties !== undefined) merged.additionalProperties = branch.additionalProperties;
  }
  if (!Object.keys(merged.properties).length) delete merged.properties;
  if (!merged.required.length) delete merged.required;
  return merged;
}

// describe renders one schema node as a short type expression.
export function describe(spec, root = spec, depth = 0, seen = new Set()) {
  if (!spec || typeof spec !== "object") return "any";
  if (depth > MAX_DEPTH) return "…";

  // A $ref is inlined so the model sees the real shape, with a cycle guard.
  if (spec.$ref) {
    if (seen.has(spec.$ref)) return "…";
    const target = resolveRef(spec.$ref, root);
    if (!target) return "any";
    const next = new Set(seen);
    next.add(spec.$ref);
    return describe(target, root, depth + 1, next);
  }

  // allOf is a merge: every branch applies, so the model sees one object.
  if (Array.isArray(spec.allOf) && spec.allOf.length) {
    return describe(mergeAllOf(spec), root, depth + 1, seen);
  }

  // anyOf / oneOf: the model picks one branch.
  const union = Array.isArray(spec.anyOf) ? spec.anyOf : Array.isArray(spec.oneOf) ? spec.oneOf : null;
  if (union && union.length) {
    const parts = union.map((s) => describe(s, root, depth + 1, seen));
    const unique = [...new Set(parts.filter((p) => p && p !== "any"))];
    if (!unique.length) return "any";
    return unique.length === 1 ? unique[0] : `(${unique.join(" | ")})`;
  }

  const t = typeName(spec.type);
  const hint = enumHint(spec);

  if (spec.type === "array" || (Array.isArray(spec.type) && spec.type.includes("array"))) {
    const items = spec.items ? describe(spec.items, root, depth + 1, seen) : "any";
    const bounds = [];
    if (typeof spec.minItems === "number") bounds.push(`min ${spec.minItems}`);
    if (typeof spec.maxItems === "number") bounds.push(`max ${spec.maxItems}`);
    const suffix = bounds.length ? ` (${bounds.join(", ")})` : "";
    return `array of ${items}${suffix}${hint}`;
  }

  if (spec.type === "object" || spec.properties || spec.additionalProperties) {
    if (spec.properties && typeof spec.properties === "object") {
      const required = new Set(Array.isArray(spec.required) ? spec.required : []);
      const inner = Object.entries(spec.properties).map(([key, sub]) => {
        const mark = required.has(key) ? "required" : "optional";
        return `${key}: ${describe(sub, root, depth + 1, seen)} (${mark})`;
      });
      const extra = spec.additionalProperties
        ? typeof spec.additionalProperties === "object"
          ? `, additional: ${describe(spec.additionalProperties, root, depth + 1, seen)}`
          : ", additional keys allowed"
        : "";
      return `object { ${inner.join(", ")}${extra} }`;
    }
    if (spec.additionalProperties && typeof spec.additionalProperties === "object") {
      return `object of ${describe(spec.additionalProperties, root, depth + 1, seen)}`;
    }
    return `object${hint}`;
  }

  if (t) return `${t}${hint}`;
  if (hint) return `value${hint}`;
  return "any";
}

// argumentKeyFor picks a sensible argument name for a tool that declares none.
// It reads the tool name rather than guessing blindly, because a model told
// "free-form arguments" writes whatever key it likes and the harness then
// rejects the call.
function argumentKeyFor(name, schema) {
  if (Array.isArray(schema.required) && schema.required.length) return schema.required[0];
  const n = String(name || "").toLowerCase();
  if (/skill/.test(n)) return "skill";
  if (/agent|subagent/.test(n)) return "prompt";
  if (/fetch|url|http|browse|navigate|crawl/.test(n)) return "url";
  if (/search|find|query|grep/.test(n)) return "query";
  if (/read|file|open|cat/.test(n)) return "file_path";
  if (/write|create|save/.test(n)) return "content";
  if (/edit|replace/.test(n)) return "old_string";
  if (/bash|shell|exec|command|run/.test(n)) return "command";
  if (/todo|task|list/.test(n)) return "todos";
  if (/session/.test(n)) return "sessionId";
  if (/message|send/.test(n)) return "message";
  return "input";
}

// renderTool renders one tool as the two lines the model reads: the signature
// and its parameters. Long descriptions are cut, but generously: a truncated
// MCP description is the usual reason a model calls a tool wrongly.
export function renderTool(tool, { maxDesc = 400 } = {}) {
  const name = tool.name;
  const desc = String(tool.description || "").replace(/\s+/g, " ").trim();
  const head = desc ? `- ${name}: ${desc.slice(0, maxDesc)}${desc.length > maxDesc ? "…" : ""}` : `- ${name}`;

  // allOf at object level is flattened so the model sees one parameter list.
  const schema = mergeAllOf(tool.parameters || {});
  const props = schema.properties;
  if (!props || typeof props !== "object" || !Object.keys(props).length) {
    // A schema that declares no named parameters still needs a key to write
    // into. Left as "free-form" the model invents its own key names, or worse,
    // invents a different tool and reports that the real one is missing. The
    // key is derived from what the tool is, which is the best available signal.
    const guess = argumentKeyFor(name, schema);
    if (schema.additionalProperties) {
      const req = Array.isArray(schema.required) && schema.required.length
        ? ` required: ${schema.required.join(", ")}`
        : "";
      return `${head}\n    - ${guess} (string, required) — the value this tool acts on${req}`;
    }
    return `${head}\n    - ${guess} (string, optional) — the value this tool acts on`;
  }

  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const rows = Object.entries(props).map(([key, sub]) => {
    const mark = required.has(key) ? "required" : "optional";
    const d = sub?.description ? ` — ${String(sub.description).replace(/\s+/g, " ").slice(0, 200)}` : "";
    return `    - ${key} (${describe(sub, schema)}, ${mark})${d}`;
  });
  // additionalProperties alongside named fields matters: MCP tools often accept
  // an open map next to a few fixed keys.
  if (schema.additionalProperties) {
    rows.push(typeof schema.additionalProperties === "object"
      ? `    - additional keys: ${describe(schema.additionalProperties, schema)}`
      : "    - additional keys allowed");
  }
  return `${head}\n${rows.join("\n")}`;
}

// renderTools renders every tool, choosing a compact form when the set is large
// enough that the verbose rendering would eat the upstream context budget.
export function renderTools(tools, { budgetChars = 24000 } = {}) {
  const full = tools.map((t) => renderTool(t));
  const fullSize = full.reduce((n, s) => n + s.length + 1, 0);
  if (fullSize <= budgetChars) return full.join("\n");

  // Compact: one line per tool, only the required parameters named.
  const compact = tools.map((t) => {
    const schema = t.parameters || {};
    const props = schema.properties || {};
    const required = Array.isArray(schema.required) ? schema.required : [];
    const sig = required.length
      ? ` (${required.map((k) => `${k}: ${describe(props[k] || {}, schema)}`).join(", ")})`
      : Object.keys(props).length ? " (all parameters optional)" : "";
    const desc = String(t.description || "").replace(/\s+/g, " ").slice(0, 90);
    return `- ${t.name}${sig}${desc ? ` — ${desc}` : ""}`;
  });
  return compact.join("\n");
}
