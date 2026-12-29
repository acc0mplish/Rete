import "../../src/styles.css";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import WorkspaceLayout from "../../src/components/WorkspaceLayout";

const props = location.pathname === "/home" ? { home: true } : {
  tabCount: 5,
  defaultColumns: 3,
};

createRoot(document.getElementById("root")).render(
  createElement("main", { className: "app" }, createElement(WorkspaceLayout, props)),
);
