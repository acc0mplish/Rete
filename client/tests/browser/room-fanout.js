import "../../src/components/management/klic.css";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { RoomView } from "../../src/components/RoomView.tsx";

createRoot(document.getElementById("root")).render(createElement(RoomView, {
  language: navigator.language.startsWith("ko") ? "ko" : "en",
}));
