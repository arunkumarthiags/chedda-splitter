export type Mode = "system" | "light" | "dark";
export type Palette = "seasonal" | "holiday" | "everyday";
type Appearance = { mode: Mode; palette: Palette };

const key = "chedda.appearance.v1";
const listeners = new Set<() => void>();
const systemDark = window.matchMedia("(prefers-color-scheme: dark)");

function read(): Appearance {
  try {
    const s = JSON.parse(localStorage.getItem(key) ?? "null");
    return {
      mode: s?.mode === "light" || s?.mode === "dark" ? s.mode : "system",
      palette: s?.palette === "holiday" || s?.palette === "everyday" ? s.palette : "seasonal",
    };
  } catch { return { mode: "system", palette: "seasonal" }; }
}
let appearance = read();

function apply() {
  const today = new Date();
  const inSeason = today.getMonth() === 11 || (today.getMonth() === 0 && today.getDate() <= 6);
  const holiday = appearance.palette === "holiday" || (appearance.palette === "seasonal" && inSeason);
  const dark = appearance.mode === "dark" || (appearance.mode === "system" && systemDark.matches);
  document.documentElement.classList.toggle("dark", dark);
  document.documentElement.dataset.palette = holiday ? "holiday" : "everyday";
  listeners.forEach(listener => listener());
}

export function initializeAppearance() {
  apply();
  systemDark.addEventListener("change", apply);
  window.addEventListener("storage", event => {
    if (event.key === key || event.key === null) { appearance = read(); apply(); }
  });
  window.addEventListener("pageshow", apply);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) apply(); });
}
export function updateAppearance(change: Partial<Appearance>) {
  appearance = { ...appearance, ...change };
  try { localStorage.setItem(key, JSON.stringify(appearance)); }
  catch { /* Preferences still work for this visit. */ }
  apply();
}
export const getAppearance = () => appearance;
export function subscribeAppearance(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
