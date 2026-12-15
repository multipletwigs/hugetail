import { StrictMode, Suspense, lazy } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";

// Two pages, no router: /app is the trading app, every other path is the landing page.
// Each loads on demand, so the landing page does not pull in the wallet and chart code.
const path = window.location.pathname.replace(/\/+$/, "");
const isApp = path === "/app" || path.startsWith("/app/");
// The import starts now, alongside React, not after the first render.
const page = isApp ? import("./TradingApp") : import("./Landing");
const Page = lazy(() => page);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Suspense fallback={null}>
      <Page />
    </Suspense>
  </StrictMode>
);
