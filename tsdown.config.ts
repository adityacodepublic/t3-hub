import { defineConfig } from "tsdown";

export default defineConfig([
  {
    entry: { sdk: "src/sdk.ts" },
    format: "esm",
    platform: "node",
    target: "node20",
    outDir: "dist",
    clean: true,
    dts: true,
    fixedExtension: false,
  },
  {
    entry: {
      daemon: "src/daemon.ts",
      cli: "bin/t3-hub.ts",
    },
    format: "esm",
    platform: "node",
    target: "node20",
    outDir: "dist",
    clean: false,
    dts: false,
    fixedExtension: false,
  },
]);
