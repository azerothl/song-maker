export const APP_THEMES = ["graphite", "forest", "copper", "violet"] as const;
export type AppTheme = (typeof APP_THEMES)[number];

const STORAGE_KEY = "song-maker.theme";
let currentTheme: AppTheme = "graphite";

try {
  const saved = globalThis.localStorage?.getItem(STORAGE_KEY);
  currentTheme = APP_THEMES.find((theme) => theme === saved) ?? currentTheme;
} catch {
  // The default still works when the webview cannot read preferences.
}

function applyTheme() {
  if (typeof document !== "undefined") {
    document.documentElement.dataset.theme = currentTheme;
  }
}

applyTheme();

export function getAppTheme(): AppTheme {
  return currentTheme;
}

export function setAppTheme(theme: AppTheme) {
  currentTheme = theme;
  applyTheme();
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, theme);
  } catch {
    // Keep the selected theme for the current session.
  }
}
