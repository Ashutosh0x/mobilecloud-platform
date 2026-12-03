import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

// @cloudflare/vitest-pool-workers 0.23+ exposes the Workers integration as the
// `cloudflareTest` Vitest plugin (the legacy `defineWorkersConfig` helper and
// the `@cloudflare/vitest-pool-workers/config` entry point were removed).
export default defineConfig({
  plugins: [
    cloudflareTest({
      // Bindings, compatibility date and DO migrations come from wrangler.toml.
      wrangler: { configPath: "./wrangler.toml" },
    }),
  ],
});
