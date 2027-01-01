import { z } from "zod";
import { parseDocument, isMap, isScalar, type Node, type Pair } from "yaml";
import { settingsSections } from "./orchestration-config.js";
import { fieldDescriptions, sectionDescriptions } from "./settings-descriptions.js";

/**
 * The configuration references of the manual, generated from the code so they cannot drift:
 * `npm run docs:reference` writes them and `test/settings-reference.test.ts` fails when they are stale.
 */

/** One field of the settings: where it is and what the schema says about it. */
export interface SettingsField {
  path: string;
  type: string;
  default?: unknown;
  required: boolean;
  constraints: string[];
}

type Def = { type: string } & Record<string, unknown>;
const defOf = (schema: z.ZodType): Def => (schema as unknown as { _zod: { def: Def } })._zod.def;

const constraintLabels: Record<string, string> = {
  minimum: "min",
  exclusiveMinimum: "more than",
  maximum: "max",
  minLength: "min length",
  maxLength: "max length",
  minItems: "min items",
  maxItems: "max items",
  pattern: "pattern",
};

function jsonSchemaOf(schema: z.ZodType): Record<string, unknown> {
  try {
    return z.toJSONSchema(schema, { unrepresentable: "any", io: "input" }) as Record<
      string,
      unknown
    >;
  } catch {
    return {};
  }
}

/** The limits of one node, as its JSON Schema states them. */
function constraintsOf(schema: z.ZodType): string[] {
  const json = jsonSchemaOf(schema);
  return Object.entries(constraintLabels)
    .filter(
      ([key]) => json[key] !== undefined && Math.abs(Number(json[key])) !== Number.MAX_SAFE_INTEGER,
    )
    .map(([key, label]) =>
      key === "pattern" ? `${label} \`${String(json[key])}\`` : `${label} ${String(json[key])}`,
    );
}

/** Strips what does not change the written shape: optional, defaults, preprocessing. */
function unwrap(schema: z.ZodType): { schema: z.ZodType; default?: unknown; optional: boolean } {
  let current = schema;
  let value: unknown;
  let optional = false;
  for (;;) {
    const def = defOf(current);
    if (def.type === "optional") {
      optional = true;
      current = def.innerType as z.ZodType;
    } else if (def.type === "default") {
      const raw = def.defaultValue;
      value = typeof raw === "function" ? (raw as () => unknown)() : raw;
      current = def.innerType as z.ZodType;
    } else if (def.type === "pipe" && defOf(def.in as z.ZodType).type === "transform") {
      current = def.out as z.ZodType;
    } else return { schema: current, default: value, optional: optional || value !== undefined };
  }
}

function typeName(schema: z.ZodType): string {
  const def = defOf(schema);
  switch (def.type) {
    case "string":
    case "boolean":
      return def.type;
    case "number":
      return jsonSchemaOf(schema).type === "integer" ? "integer" : "number";
    case "enum":
      return Object.values(def.entries as Record<string, string>)
        .map((value) => `\`${value}\``)
        .join(" or ");
    case "literal":
      return (def.values as unknown[]).map((value) => `\`${JSON.stringify(value)}\``).join(" or ");
    case "array":
      return `list of ${typeName(unwrap(def.element as z.ZodType).schema)}`;
    case "record":
      return `map of ${typeName(unwrap(def.valueType as z.ZodType).schema)}`;
    case "object":
      return "object";
    case "union":
      return "one of the forms below";
    default:
      return "Team";
  }
}

/** Every field of `schema` under `path`, depth first, the node itself first. */
export function settingsFields(schema: z.ZodType, path: string): SettingsField[] {
  const { schema: inner, default: value, optional } = unwrap(schema);
  const def = defOf(inner);
  const here: SettingsField = {
    path,
    type: typeName(inner),
    ...(value !== undefined ? { default: value } : {}),
    required: !optional,
    constraints: def.type === "object" ? [] : constraintsOf(inner),
  };
  const children = (child: z.ZodType, prefix: string) => {
    const kind = defOf(unwrap(child).schema).type;
    return kind === "object" || kind === "union" ? settingsFields(child, prefix).slice(1) : [];
  };
  switch (def.type) {
    case "object":
      return [
        here,
        ...Object.entries(def.shape as Record<string, z.ZodType>).flatMap(([key, child]) =>
          settingsFields(child, `${path}.${key}`),
        ),
      ];
    case "array":
      return [here, ...children(def.element as z.ZodType, `${path}[]`)];
    case "record":
      return [here, ...children(def.valueType as z.ZodType, `${path}.<key>`)];
    case "union":
      return [
        here,
        ...(def.options as z.ZodType[]).flatMap((option) => {
          const shape = defOf(unwrap(option).schema).shape as Record<string, z.ZodType> | undefined;
          const tag = shape?.provider && defOf(unwrap(shape.provider).schema).values;
          return settingsFields(
            option,
            `${path}(${Array.isArray(tag) ? String(tag[0]) : "?"})`,
          ).slice(1);
        }),
      ];
    default:
      return [here];
  }
}

/** Every documented path of the settings, section by section. */
export function allSettingsFields(): { section: string; fields: SettingsField[] }[] {
  return Object.entries(settingsSections).map(([section, entry]) => ({
    section,
    fields: settingsFields(entry.schema, section).slice(1),
  }));
}

/** Angle brackets outside code spans would be read as HTML. */
const prose = (text: string) =>
  text
    .split("`")
    .map((part, index) => (index % 2 ? part : part.replaceAll("<", "&lt;").replaceAll(">", "&gt;")))
    .join("`");
const cell = (text: string) => text.replaceAll("|", "\\|").replaceAll("\n", " ");
const shown = (value: unknown) => {
  const text = JSON.stringify(value);
  return text.length > 80 ? "see below" : `\`${text}\``;
};

export function settingsReferenceMarkdown(): string {
  const out = [
    "# Settings reference",
    "",
    "<!-- Generated by `npm run docs:reference` from src/config/orchestration-config.ts. Do not edit. -->",
    "",
    "Every setting of the controller, as the schema in `src/config/orchestration-config.ts` defines it. The console",
    "edits them; `GET /settings` and `PUT /settings/{section}` read and write them ([API](../api.md)). How the",
    "settings are stored and applied is in [Configuration](../configuration.md).",
    "",
    "A path like `environments[].blueprint.base` is a field of every entry of a list; `<key>` is a key of a map.",
    "",
  ];
  for (const { section, fields } of allSettingsFields()) {
    const entry = settingsSections[section as keyof typeof settingsSections];
    out.push(`## \`${section}\``, "", sectionDescriptions[section] ?? "", "");
    const notes = [
      entry.restart
        ? "Read at start: a change applies after a restart."
        : "Applies without a restart.",
    ];
    out.push(notes.join(" "), "");
    if (!fields.length) continue;
    out.push("| Field | Type | Default | Limits | Meaning |", "| --- | --- | --- | --- | --- |");
    for (const field of fields)
      out.push(
        `| \`${field.path}\` | ${cell(field.type)} | ${
          field.default !== undefined
            ? cell(shown(field.default))
            : field.required
              ? "required"
              : "—"
        } | ${cell(field.constraints.join(", ") || "—")} | ${cell(fieldDescriptions[field.path] ?? "")} |`,
      );
    out.push("");
  }
  return out.join("\n");
}

/** One value of the chart, with the comment written above it. */
export interface HelmValue {
  path: string;
  default: string;
  comment: string;
}

/** The last paragraph of a comment: a banner above a group of values is not about the first one. */
const commentText = (comment: string | null | undefined) =>
  (comment ?? "")
    .split(/\n\s*\n/)
    .at(-1)!
    .split("\n")
    .map((line) => line.replace(/^\s?/, "").replace(/^-- /, ""))
    .filter((line) => !/^-{5,}$/.test(line))
    .join(" ")
    .trim();

const inline = (node: Node | null) => {
  const json = JSON.stringify((node as { toJSON(): unknown } | null)?.toJSON?.() ?? null);
  return json.length > 60 ? "see values.yaml" : `\`${json}\``;
};

/** Leaves of the values, plus the maps whose comment documents them, up to `depth` levels for subcharts. */
export function helmValues(text: string): HelmValue[] {
  const rows: HelmValue[] = [];
  const walk = (node: Node | null, path: string, depth: number) => {
    if (!isMap(node)) return;
    (node.items as Pair<Node, Node | null>[]).forEach((item, index) => {
      const key = String(isScalar(item.key) ? item.key.value : item.key);
      const here = path ? `${path}.${key}` : key;
      // The comment above the first entry of a map belongs to the map in the YAML tree.
      const comment = commentText(
        (item.key as { commentBefore?: string | null }).commentBefore ??
          (index === 0 ? node.commentBefore : undefined),
      );
      const subchart = /^(controller|cloudflared|global)\b/.test(here);
      if (isMap(item.value) && item.value.items.length && !(subchart && depth >= 3)) {
        if (comment) rows.push({ path: here, default: "", comment });
        walk(item.value, here, depth + 1);
      } else
        rows.push({
          path: here,
          default: inline(item.value),
          comment,
        });
    });
  };
  const document = parseDocument(text.replace(/\r\n/g, "\n"));
  walk(document.contents as Node, "", 1);
  return rows;
}

export function helmValuesReferenceMarkdown(text: string): string {
  const out = [
    "# Helm values reference",
    "",
    "<!-- Generated by `npm run docs:reference` from charts/overlord/values.yaml. Do not edit. -->",
    "",
    "Every value of the `overlord` chart with its default and the comment written next to it in",
    "`charts/overlord/values.yaml`. `controller.*` and `cloudflared.*` are passed to the `stakater/application`",
    "subchart, whose other values work too. How to use them: [Kubernetes](../install-kubernetes.md).",
    "",
    "| Value | Default | Meaning |",
    "| --- | --- | --- |",
  ];
  for (const row of helmValues(text))
    out.push(
      `| \`${row.path}\` | ${row.default ? cell(row.default) : ""} | ${cell(prose(row.comment))} |`,
    );
  out.push("");
  return out.join("\n");
}
