import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

/**
 * The dashboard UI. `npm run build` bundles it into dist/web, which the dashboard server serves.
 * `npm run dev:web` runs Vite's dev server and forwards the live API to `node dist/cli.js serve` on :8080.
 */
const here = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  root: here,
  base: "./",
  plugins: [react(), tailwindcss()],
  build: {
    outDir: fileURLToPath(new URL("../../../dist/web", import.meta.url)),
    emptyOutDir: true,
    sourcemap: false,
    chunkSizeWarningLimit: 600,
  },
  server: {
    proxy: {
      "/events": "http://127.0.0.1:8080",
      "/api": "http://127.0.0.1:8080",
    },
  },
});
