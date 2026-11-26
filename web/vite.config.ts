import { defineConfig } from "vitest/config";
import solid from "vite-plugin-solid";

// During development Vite serves the UI and forwards /api to the Go server
// (`make dev` starts both). The production build is embedded into the binary.
export default defineConfig({
  plugins: [solid()],
  server: {
    port: 5173,
    strictPort: true,
    proxy: { "/api": "http://127.0.0.1:4580" },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "es2022",
    // One ~550 kB bundle (mostly CodeMirror) served from localhost loads in
    // milliseconds; splitting it would only add requests.
    chunkSizeWarningLimit: 800,
  },
  test: {
    include: ["src/**/*.test.ts"],
    environment: "node",
  },
});
