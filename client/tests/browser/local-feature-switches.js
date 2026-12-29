import "../../src/styles.css";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { SettingsView } from "../../src/components/SettingsView";
import { WallpaperProvider } from "../../src/components/Wallpaper";
import { api } from "../../src/lib/api";

if (api.kind !== "web" || api.serverSettings) {
  throw new Error("Expected browser-local Settings");
}

createRoot(document.getElementById("root")).render(
  createElement("div", { className: "app" },
    createElement(WallpaperProvider, { visible: false },
      createElement(SettingsView),
    ),
  ),
);
