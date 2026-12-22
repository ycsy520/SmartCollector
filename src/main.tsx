import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import WidgetApp from "./WidgetApp";
import { ErrorBoundary } from "./components/ui/error-boundary";
import { initTheme } from "./lib/theme";
import "./styles/index.css";

initTheme();

const widget = new URLSearchParams(window.location.search).get("widget");
const app = widget === "ball" || widget === "panel" || widget === "insight"
  ? <WidgetApp kind={widget} />
  : <App />;

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <ErrorBoundary reloadOnRetry>{app}</ErrorBoundary>
  </React.StrictMode>,
);
