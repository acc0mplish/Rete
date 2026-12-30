import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../components/reteDesign.css";
import "./customer.css";
import "./customerBrand.css";
import { consumePortalHandoff } from "../lib/portalHandoff.ts";
import { CustomerClient } from "./CustomerView";

const container = document.getElementById("root");
if (!container) {
  throw new Error("Customer client root element is missing");
}

createRoot(container).render(
  <StrictMode>
    <CustomerClient handoff={consumePortalHandoff()} />
  </StrictMode>,
);
