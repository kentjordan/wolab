import ReactDOM from "react-dom/client";
import App from "./App";
import { Guard } from "./components/common/Guard";
import { ipc } from "./lib/ipc";
import "./styles.css";

// StrictMode is intentionally not used: components own native resources
// (PTYs, Monaco instances, marimo iframes) whose double-mount in development
// would spawn and kill real processes.
// A reload loses the handles to processes the previous page started.
void ipc.frontendReset().catch(() => undefined);

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <Guard what="The window" note="Open files and unsaved changes are still there.">
    <App />
  </Guard>,
);

// Test hooks for the debug automation bridge: dev server, or an explicit test build.
if (import.meta.env.DEV || import.meta.env.VITE_AN_TEST_HOOKS === "1") {
  void import("./devtools").then((m) => m.installDevHooks());
}
