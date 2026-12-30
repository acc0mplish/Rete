import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { OrganizationWorkspace } from "../../../src/components/management/workspace/OrganizationWorkspace.tsx";
import "../../../src/components/management/klic.css";

document.documentElement.lang = "ko";
createRoot(document.getElementById("root")).render(createElement(OrganizationWorkspace));
