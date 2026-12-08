import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import { triggerOnceChunkReload } from "./lib/lazyWithReload.js";
import { AppErrorBoundary } from "./shell/AppErrorBoundary.js";
import "./styles/index.css";

window.addEventListener("vite:preloadError", (event) => {
  event.preventDefault();
  triggerOnceChunkReload();
});

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <AppErrorBoundary>
      <App />
    </AppErrorBoundary>
  </StrictMode>
);
