import React from "react";
import ReactDOM from "react-dom/client";
import GolfLeagueApp from "./App";
import { initErrorReporting, reportError } from "./lib/errorReport";

ReactDOM.createRoot(document.getElementById("root"), {
  // A crash outside every page boundary. Held until Sentry has loaded.
  onUncaughtError: (error) => { console.error(error); reportError(error, { source: "uncaught" }); },
}).render(
  <React.StrictMode>
    <GolfLeagueApp />
  </React.StrictMode>
);

initErrorReporting({ release: import.meta.env.VITE_RELEASE || undefined, platform: window.Capacitor?.getPlatform?.() || "web" });
