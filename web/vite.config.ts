import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

// DEEPBOTS_API_URL lets the dev server point at another API (e.g. a mock).
const api = process.env.DEEPBOTS_API_URL ?? "http://127.0.0.1:8787";

export default defineConfig({
  base: "/",
  plugins: [react()],
  server: {
    proxy: { "/api": { target: api, changeOrigin: true } },
  },
  build: { outDir: "dist", emptyOutDir: true },
  test: { include: ["src/**/*.test.ts"], environment: "node" },
});
