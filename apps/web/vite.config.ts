import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const apiPort = process.env.THOUGHT_TOUR_PORT || "4319";
const webPort = Number(process.env.THOUGHT_TOUR_WEB_PORT || "5173");

export default defineConfig({
  plugins: [react()],
  server: {
    port: webPort,
    strictPort: true,
    proxy: {
      "/api": {
        target: `http://127.0.0.1:${apiPort}`,
        changeOrigin: true
      },
      "/ws": {
        target: `ws://127.0.0.1:${apiPort}`,
        ws: true,
        changeOrigin: true
      }
    }
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          const normalized = id.replace(/\\/g, "/");
          if (normalized.includes("/node_modules/react/") || normalized.includes("/node_modules/react-dom/") || normalized.includes("/node_modules/scheduler/")) {
            return "vendor-react";
          }
          if (normalized.includes("/node_modules/lucide-react/")) {
            return "vendor-icons";
          }
          if (
            normalized.includes("/src/lib/explorationGraph.") ||
            normalized.includes("/src/lib/blueprintGraph.") ||
            normalized.includes("/src/lib/graphLayout.")
          ) {
            return "graph-engine";
          }
          if (normalized.includes("/src/lib/syntaxHighlight.")) {
            return "syntax-engine";
          }
          return undefined;
        }
      }
    }
  }
});
