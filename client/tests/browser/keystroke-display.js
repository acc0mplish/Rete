import "../../src/styles.css";
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { SessionToolbar } from "../../src/components/SessionToolbar";

const sectionStyle = (clipped = false) => ({
  position: "relative",
  width: "100%",
  minHeight: 110,
  ...(clipped ? { overflow: "hidden" } : {}),
});

const toolbar = (id, options = {}, sectionOptions = {}) => h("section", {
  id,
  style: sectionStyle(sectionOptions.clipped),
},
  h(SessionToolbar, { fullscreen: false, ...options },
    h("button", { type: "button" }, "Other toolbar control"),
    h("input", { type: "password", "aria-label": "Local password" }),
  ),
);

createRoot(document.getElementById("root")).render(h("main", null,
  toolbar("primary"),
  toolbar("secondary"),
  toolbar("detached", { popout: true }, { clipped: true }),
  toolbar("application", { application: true }, { clipped: true }),
  h("div", { className: "terminal-view", style: sectionStyle() }, toolbar("terminal")),
  h("canvas", {
    tabIndex: 0,
    "aria-label": "Remote canvas fixture",
    style: sectionStyle(),
  }),
));
