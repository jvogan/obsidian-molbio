// Lint rules for Obsidian community plugins (eslint-plugin-obsidianmd).
// Run with: npm run lint
//
// Obsidian's submission review blocks a plugin on the rules listed in
// `blocking`. Every other rule reports as a warning, so `npm run lint` fails
// only for findings that would block a listing.
import { defineConfig, globalIgnores } from "eslint/config";
import tseslint from "typescript-eslint";
import obsidianmd from "eslint-plugin-obsidianmd";

const blocking = new Set([
  "no-eval",
  "no-implied-eval",
  "no-new-func",
  "no-unsanitized/method",
  "no-unsanitized/property",
  "@typescript-eslint/no-implied-eval",
  "eslint-comments/no-unlimited-disable",
  "eslint-comments/require-description",
  "eslint-comments/disable-enable-pair",
  "eslint-comments/no-restricted-disable",
  "obsidianmd/regex-lookbehind",
  "obsidianmd/no-forbidden-elements",
  "obsidianmd/settings-tab/no-manual-html-headings",
  "obsidianmd/settings-tab/no-problematic-settings-headings",
  "obsidianmd/sample-names",
  "obsidianmd/no-sample-code",
  "obsidianmd/platform",
  "obsidianmd/no-plugin-as-component",
  "obsidianmd/detach-leaves",
  "obsidianmd/no-static-styles-assignment",
  "obsidianmd/no-view-references-in-plugin",
  "obsidianmd/no-unsupported-api",
]);

function demote(setting) {
  const level = Array.isArray(setting) ? setting[0] : setting;
  if (level !== "error" && level !== 2) return setting;
  return Array.isArray(setting) ? ["warn", ...setting.slice(1)] : "warn";
}

const recommended = obsidianmd.configs.recommended.map((block) => {
  if (!block.rules) return block;
  const rules = Object.fromEntries(Object.entries(block.rules).map(
    ([name, setting]) => [name, blocking.has(name) ? setting : demote(setting)],
  ));
  return { ...block, rules };
});

// Rules that need type information; they are off for plain JavaScript files.
const typeAwareRules = [
  "no-await-chainable",
  "no-misused-promises",
  "no-plugin-as-component",
  "no-unsupported-api",
  "no-view-references-in-plugin",
  "prefer-create-el",
  "prefer-file-manager-trash-file",
  "prefer-instanceof",
];

export default defineConfig([
  { languageOptions: { parserOptions: { projectService: true } } },
  ...recommended,
  {
    files: ["**/*.{ts,cts,mts,tsx,js,cjs,mjs,jsx}"],
    rules: {
      "no-eval": "error",
      "no-new-func": "error",
      "no-unsanitized/method": "error",
      "no-unsanitized/property": "error",
      "obsidianmd/regex-lookbehind": "error",
      "obsidianmd/no-forbidden-elements": "error",
      "no-undef": "off",
      "@typescript-eslint/restrict-template-expressions": "off",
      "@typescript-eslint/no-base-to-string": "off",
      "import/no-unresolved": "off",
      "@typescript-eslint/no-unsafe-member-access": "warn",
      "@typescript-eslint/no-unsafe-assignment": "warn",
      "@typescript-eslint/no-unsafe-argument": "warn",
      "@typescript-eslint/no-unsafe-call": "warn",
      "@typescript-eslint/no-unsafe-return": "warn",
      "obsidianmd/commands/no-command-in-command-id": "warn",
      "obsidianmd/commands/no-plugin-id-in-command-id": "warn",
      "obsidianmd/settings-tab/no-manual-html-headings": "error",
      "obsidianmd/settings-tab/no-problematic-settings-headings": "error",
      "obsidianmd/sample-names": "error",
      "obsidianmd/no-sample-code": "error",
      "obsidianmd/platform": "error",
      "obsidianmd/no-plugin-as-component": "error",
      "obsidianmd/detach-leaves": "error",
      "obsidianmd/no-static-styles-assignment": "error",
      "obsidianmd/no-view-references-in-plugin": "error",
      "obsidianmd/no-unsupported-api": "error",
    },
  },
  { files: ["**/*.{js,cjs,mjs,jsx}"], rules: { "no-implied-eval": "error" } },
  { files: ["**/*.{ts,cts,mts,tsx}"], rules: { "@typescript-eslint/no-implied-eval": "error" } },
  // JavaScript that no tsconfig covers (the generated WASM glue) is linted
  // without type information.
  {
    ...tseslint.configs.disableTypeChecked,
    files: ["**/*.js"],
    languageOptions: {
      parserOptions: { projectService: false, project: null },
      globals: { require: "readonly", module: "writable", process: "readonly" },
    },
  },
  {
    files: ["**/*.js"],
    rules: Object.fromEntries(typeAwareRules.map((rule) => [`obsidianmd/${rule}`, "off"])),
  },
  { linterOptions: { reportUnusedDisableDirectives: "off", reportUnusedInlineConfigs: "off" } },
  globalIgnores([
    "main.js",
    "node_modules",
    "release",
    "tests",
    "scripts",
    "esbuild.config.mjs",
    "eslint.config.mjs",
    "mcp-server",
    "addons",
  ]),
]);
