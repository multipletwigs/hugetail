import { StrictMode, Suspense, lazy } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";

// Two pages, no router: /landing is the marketing page, everything else is the trading app.
// Each loads on demand, so the landing page does not pull in the wallet and chart code.
const isLanding = window.location.pathname.replace(/\/+$/, "") === "/landing";
// The import starts now, alongside React, not after the first render.
const page = isLanding ? import("./Landing") : import("./TradingApp");
const Page = lazy(() => page);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Suspense fallback={null}>
      <Page />
    </Suspense>
  </StrictMode>
);
