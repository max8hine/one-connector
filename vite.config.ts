import "vite-plus/test/config";
import { defineConfig } from "vite-plus";

export default defineConfig({
  fmt: {
    semi: true,
    singleQuote: false,
    printWidth: 100,
    ignorePatterns: ["packages/client/dist/**"],
  },
  lint: {
    ignorePatterns: ["packages/client/dist/**"],
    options: {
      typeAware: true,
    },
  },
  test: {
    include: ["packages/*/src/**/*.test.ts", "apps/*/src/**/*.test.ts"],
    exclude: ["**/node_modules/**", "**/dist/**"],
  },
});
