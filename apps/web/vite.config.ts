import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const apiPort = process.env.THOUGHT_TOUR_PORT || "4319";
const webPort = Number(process.env.THOUGHT_TOUR_WEB_PORT || "5173");

export default defineConfig({
  plugins: [react()],
  server: {
    port: webPort,
    proxy: {
      "/api": {
        target: `http://127.0.0.1:${apiPort}`,
        changeOrigin: true
      },
      "/ws": {
        target: `ws://127.0.0.1:${apiPort}`,
        ws: true
      }
    }
  },
  build: {
    outDir: "dist",
    emptyOutDir: true
  }
});
