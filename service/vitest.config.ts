import { configDefaults, defineConfig } from "vitest/config";
// client/ (the `carrierbots` npm package) has its own tests: `npm test` in that folder.
export default defineConfig({ test: { testTimeout: 30_000, exclude: [...configDefaults.exclude, "client/**"] } });
