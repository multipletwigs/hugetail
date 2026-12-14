import App from "./App";
import { Providers } from "./providers";

/** The trading terminal with its wallet providers. */
export default function TradingApp() {
  return (
    <Providers>
      <App />
    </Providers>
  );
}
