// ESLint "flat config". Prettier owns formatting; ESLint only checks code quality.
import eslint from "@eslint/js";
import { defineConfig } from "eslint/config";
import prettier from "eslint-config-prettier";
import tseslint from "typescript-eslint";

export default defineConfig(
  { ignores: ["dist/", "build/", "node_modules/", "coverage/"] },
  eslint.configs.recommended,
  tseslint.configs.recommended,
  {
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
      // stdout is reserved for the MCP protocol; use the logger (stderr) instead.
      "no-console": ["error", { allow: ["error"] }],
    },
  },
  prettier,
);
