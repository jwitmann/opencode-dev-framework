import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const here = dirname(fileURLToPath(import.meta.url));

// Companion tests import core through the published specifier
// (`opencode-dev-framework/dist/...`, resolved via the workspace symlink
// in production). The source project aliases the same specifier to source
// so unit tests exercise source, not a stale dist. The artifact project
// has NO alias: bare imports resolve through the workspace symlink to the
// real built dist, which is exactly what the smoke test must prove. Only
// the build-artifact smoke test proves the published artifact resolves.
export default defineConfig({
  test: {
    projects: [
      {
        resolve: {
          alias: [
            {
              find: /^opencode-dev-framework\/dist\/(.*)$/,
              replacement: `${join(here, "..", "odf-core", "src")}/$1`,
            },
          ],
        },
        test: {
          name: "source",
          include: ["tests/**/*.test.ts"],
          exclude: ["tests/artifact.test.ts"],
        },
      },
      {
        test: {
          name: "artifact",
          include: ["tests/artifact.test.ts"],
        },
      },
    ],
  },
});
