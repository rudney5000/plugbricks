import { defineConfig } from "vitest/config";

// Some tests run real commands: "Getting started" runs every command of the guide, and the packed package is created and
// run. On the Windows runners the first took 5.5 s against the 5 s that Vitest gives a test by default, which failed
// the pull request of a dependency bump that had nothing to do with it (#122). The same limits as packages/plugbricks.
export default defineConfig({
  test: { testTimeout: 60_000, hookTimeout: 120_000 },
});
