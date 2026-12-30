import "../../src/styles.css";
import "../../src/glass.css";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { LockOnEndSetting } from "../../src/components/LockOnEndSetting";

const root = createRoot(document.getElementById("root"));
const calls = [];
let checked = false;
let policyProps = {};
const lang = navigator.language.startsWith("ko") ? "ko" : "en";
document.documentElement.lang = lang;

function render() {
  root.render(createElement(LockOnEndSetting, {
    checked,
    ...policyProps,
    lang,
    onChange(on) {
      calls.push(on);
      checked = on;
      render();
    },
  }));
}

window.lockOnEndFixture = {
  calls,
  setPolicy(props) {
    policyProps = props;
    flushSync(render);
  },
};

flushSync(render);
