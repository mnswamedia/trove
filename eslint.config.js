import js from "@eslint/js";
import globals from "globals";

export default [
  { ignores: ["dist/", "node_modules/", "test-results/", "playwright-report/"] },
  js.configs.recommended,
  {
    rules: {
      "no-unused-vars": ["error", { argsIgnorePattern: "^_", caughtErrors: "none", varsIgnorePattern: "^_", ignoreRestSiblings: true }],
      "no-empty": ["error", { allowEmptyCatch: true }],
      eqeqeq: ["error", "always", { null: "ignore" }],
      "prefer-const": "error"
    }
  },
  { files: ["src/**/*.js", "public/*.js", "tests/e2e/**/*.js"], languageOptions: { globals: { ...globals.browser, __APP_VERSION__: "readonly", __WORKER_URL__: "readonly" } } },
  { files: ["src/sw.js"], languageOptions: { globals: globals.serviceworker } },
  { files: ["workers/**/*.js"], languageOptions: { globals: { ...globals.worker, ...globals.serviceworker } } },
  { files: ["*.js", "tests/**/*.js"], languageOptions: { globals: globals.node } }
];
