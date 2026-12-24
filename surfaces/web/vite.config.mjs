import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";

const here = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  // Relative assets; index.html pins <base> so deep links resolve them too.
  base: "./",
  resolve: {
    dedupe: ["@inhuman.tools/model", "react", "react-dom", "mobx-react-lite"],
  },
  // Keep WASM-bearing packages out of Vite dev pre-bundling so their relative
  // `new URL("../wasm/*.wasm", import.meta.url)` lookups resolve on disk.
  optimizeDeps: {
    exclude: ["@here.build/arrival", "@here.build/arrival-syntax", "@inhuman.tools/harness-core"],
  },
  // Pierre's diff worker dynamically imports its highlighter. An IIFE worker cannot split.
  worker: { format: "es" },
  esbuild: {
    target: "es2022",
  },
  plugins: [tailwindcss()],
  build: {
    outDir: join(here, "dist/client"),
    emptyOutDir: true,
    rollupOptions: {
      input: {
        main: join(here, "index.html"),
        viewer: join(here, "viewer.html"),
      },
      output: {
        manualChunks(id) {
          if (
            id.includes("/node_modules/react/") ||
            id.includes("/node_modules/react-dom/") ||
            id.includes("/node_modules/scheduler/")
          ) {
            return "react-vendor";
          }
          if (
            id.includes("/node_modules/react-aria") ||
            id.includes("/node_modules/@react-aria/") ||
            id.includes("/node_modules/@react-stately/") ||
            id.includes("/node_modules/@react-types/") ||
            id.includes("/node_modules/@internationalized/")
          ) {
            return "react-aria";
          }
          if (id.includes("/node_modules/@pierre/diffs/")) {
            return "diffs";
          }
          if (
            id.includes("/node_modules/react-markdown/") ||
            id.includes("/node_modules/remark-") ||
            id.includes("/node_modules/micromark") ||
            id.includes("/node_modules/mdast-") ||
            id.includes("/node_modules/hast-") ||
            id.includes("/node_modules/unist-") ||
            id.includes("/node_modules/remend/")
          ) {
            return "markdown";
          }
          return undefined;
        },
      },
    },
  },
});
