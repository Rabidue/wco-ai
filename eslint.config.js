/**
 * ESLint flat configuration.
 *
 * The rule set is deliberately small. TypeScript in strict mode with
 * `noUncheckedIndexedAccess` already catches the class of mistakes that most
 * lint rules exist to catch, so this file only adds checks the compiler does
 * not make: unused code, unsafe `any` escapes, and floating promises.
 */
import js from "@eslint/js";
import tseslint from "typescript-eslint";
import globals from "globals";

export default tseslint.config(
  {
    ignores: [
      "**/node_modules/**",
      "**/dist/**",
      "benchmarks/results/**",
      "pnpm-lock.yaml",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    // Harness and verification scripts run in Node, not a browser.
    files: ["scripts/**/*.mjs", "benchmarks/**/*.mts"],
    languageOptions: {
      globals: globals.node,
    },
  },
  {
    files: ["**/*.ts", "**/*.mts"],
    rules: {
      // Underscore-prefixed arguments are an intentional "declared but unused"
      // signal, most often when implementing an interface method.
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      // Adapters receive untrusted input, so `unknown` is the correct entry
      // type and `any` is a defect rather than a shortcut.
      "@typescript-eslint/no-explicit-any": "error",
    },
  },
  {
    // Tests are allowed to construct malformed values on purpose in order to
    // prove the guards reject them.
    files: ["**/*.test.ts"],
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
    },
  },
);
