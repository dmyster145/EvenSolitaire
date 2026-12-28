/**
 * Solitaire entry point.
 * Bootstrap and lifecycle are wired from app/; game runs via Even Hub SDK bridge.
 */
import { initApp } from "./app/bootstrap";
import { bindThemeButton, createThemeController } from "./app/theme";
import { createThemeStorage } from "./storage/theme-storage";

const storage = createThemeStorage("solitaire-theme", () => localStorage);
const theme = createThemeController({
  root: document.documentElement,
  system: window.matchMedia("(prefers-color-scheme: dark)"),
  save: storage.save,
  load: storage.load,
});
bindThemeButton(document.querySelector<HTMLButtonElement>("#theme-toggle"), theme);

const root = document.getElementById("app");
if (root) {
  root.textContent = "Solitaire — loading…";
}

initApp((sdk) => {
  void storage.connect(sdk);
  void theme.restore();
}).catch((err) => {
  console.error("[Solitaire] Failed to initialize:", err);
  const el = document.getElementById("app");
  if (el) el.textContent = "Solitaire — load error. See console.";
});
