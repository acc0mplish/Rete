import "../../src/styles.css";
import "../../src/components/management/klic.css";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { PrivateViewerEntry } from "../../src/components/PrivateViewerEntry";

createRoot(document.getElementById("root")).render(createElement(PrivateViewerEntry));

window.checkPrivateEntryQr = async (svg, rows) => {
  const img = new Image();
  img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(new XMLSerializer().serializeToString(svg));
  await img.decode();
  const side = rows.length, quiet = 4, extent = side + 8, scale = 4;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = extent * scale;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  const sample = (x, y) => [...ctx.getImageData(
    Math.floor((x + .5) * scale), Math.floor((y + .5) * scale), 1, 1).data];
  function opaqueColor(x, y, matches) {
    const [red, green, blue, alpha] = sample(x, y);
    return alpha === 255 && [red, green, blue].every(matches);
  }
  const white = (x, y) => opaqueColor(x, y, (value) => value > 200);
  const dark = (x, y) => opaqueColor(x, y, (value) => value < 80);
  for (let y = 0; y < extent; y++) for (let x = 0; x < extent; x++)
    if ((x < quiet || x >= extent - quiet || y < quiet || y >= extent - quiet) && !white(x, y)) return false;
  for (let y = 0; y < side; y++) for (let x = 0; x < side; x++)
    if (rows[y][x] === "1" ? !dark(x + quiet, y + quiet) : !white(x + quiet, y + quiet)) return false;
  return true;
};
