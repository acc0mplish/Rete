import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { consumePortalHandoff } from "../lib/portalHandoff";
import "../components/reteDesign.css";
import "./portal.css";
import "./supportBrand.css";
import "./referenceParity.css";
import { readOptedInReleaseMetadata } from "./releaseMetadata";
import { SupportPortal } from "./SupportView";

const handoff = consumePortalHandoff();
const releaseCatalog = readOptedInReleaseMetadata(document, window.location.href);
const container = document.getElementById("root");
if (container) {
  createRoot(container).render(
    <StrictMode>
      <SupportPortal handoff={handoff} releaseCatalog={releaseCatalog} />
    </StrictMode>,
  );
}
