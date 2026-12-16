import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts"],
  // Both entry points share one runtime so instanceof works across import and require.
  format: ["cjs"],
  dts: { resolve: true },
  sourcemap: false,
  clean: true,
  target: "node18",
});
