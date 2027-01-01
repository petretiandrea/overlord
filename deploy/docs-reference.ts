// Writes the generated references of the manual. `test/settings-reference.test.ts` checks they are current.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  helmValuesReferenceMarkdown,
  settingsReferenceMarkdown,
} from "../src/config/settings-reference.ts";

const root = join(import.meta.dirname, "..");
const reference = join(root, "docs", "manual", "reference");
writeFileSync(join(reference, "settings.md"), settingsReferenceMarkdown());
writeFileSync(
  join(reference, "helm-values.md"),
  helmValuesReferenceMarkdown(
    readFileSync(join(root, "charts", "overlord", "values.yaml"), "utf8"),
  ),
);
console.log("docs/manual/reference written");
