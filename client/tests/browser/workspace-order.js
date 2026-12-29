import "../../src/styles.css";
import { createElement, lazy, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { GridView } from "../../src/components/GridView";
import { useLocalToolEnabled } from "../../src/modules/local-tools";

const WorkspaceLayout = import.meta.env.VITE_RETE_WORKSPACE_LAYOUT === "1"
  ? lazy(() => import("../../src/components/WorkspaceLayout"))
  : null;

function Fixture() {
  const enabled = useLocalToolEnabled("ui.workspace");
  return createElement("div", { className: "app" },
    createElement("main", { className: "main" },
      location.pathname === "/home"
        ? WorkspaceLayout && enabled && createElement(Suspense, null, createElement(WorkspaceLayout, { home: true }))
        : createElement(GridView),
    ),
  );
}

createRoot(document.getElementById("root")).render(createElement(Fixture));
