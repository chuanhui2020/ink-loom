import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { fakeModel } from "./test/fake-model.ts";

export default defineConfig(({ mode }) => ({
  plugins: [
    cloudflareTest(async () => ({
      main: "./worker/index.ts",
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        // 测试里所有出网请求都由假模型服务接住
        outboundService: fakeModel as never,
        bindings: {
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
          BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret",
          MASTER_KEY: "MDEyMzQ1Njc4OTAxMjM0NTY3ODkwMTIzNDU2Nzg5MDE=",
          USE_JURISDICTION: "false",
          ALLOW_HTTP_PROVIDERS: "true",
        },
      },
    })),
  ],
  test: {
    include: mode === "recall" ? ["test/worker/recall.bench.ts"] : ["test/worker/**/*.test.ts"],
    setupFiles: ["./test/worker/setup.ts"], testTimeout: 20_000, teardownTimeout: 1000,
  },
}));
