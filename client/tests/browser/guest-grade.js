import "../../src/components/management/klic.css";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { GuestSurfaceGrade } from "../../src/components/GuestSurfaceGrade.tsx";

const panels = [
  undefined,
  { action: "basic-indicator", decision: "deny", reason: "approval-required" },
  { action: "basic-indicator", decision: "allow", reason: "approved" },
  { action: "basic-indicator", decision: "deny", reason: "binding-stale" },
  { action: "file", decision: "deny", reason: "outside-web-grade" },
  { action: "shell", decision: "allow", reason: "approved" },
];
const language = navigator.language.startsWith("ko") ? "ko" : "en";
createRoot(document.getElementById("root")).render(
  panels.map((receipt, key) => createElement(GuestSurfaceGrade, { key, language, receipt })),
);
