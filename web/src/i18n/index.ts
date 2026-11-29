import { createSignal } from "solid-js";
import type { LanguageSetting } from "../api/types";
import { en } from "./en";
import { zh, type Messages } from "./zh";

/** A UI language. */
export type Lang = "zh" | "en";

const dictionaries: Record<Lang, Messages> = { zh, en };

// Chinese until init: modules imported by tests never look at the browser.
const [lang, setLangSignal] = createSignal<Lang>("zh");

/** The current UI language. Reactive. */
export { lang };

/** The messages of the current language. Reactive: read it where the text is used. */
export const t = (): Messages => dictionaries[lang()];

/** The language "auto" stands for in this browser. */
export function browserLang(): Lang {
  const prefs = typeof navigator === "undefined" ? [] : [...(navigator.languages ?? []), navigator.language];
  const first = prefs.find((l) => /^(zh|en)\b/i.test(l ?? ""));
  return first?.toLowerCase().startsWith("en") ? "en" : first ? "zh" : "en";
}

export const resolveLang = (setting: LanguageSetting | undefined): Lang =>
  setting === "zh" || setting === "en" ? setting : browserLang();

// The setting is cached so the first paint, before settings load, is already
// in the right language.
const SETTING_KEY = "sqloupe.language";

/** Applies a language setting: switches the UI and remembers it for the next start. */
export function applyLanguage(setting: LanguageSetting) {
  const next = resolveLang(setting);
  setLangSignal(next);
  document.documentElement.lang = next === "zh" ? "zh-CN" : "en";
  try {
    localStorage.setItem(SETTING_KEY, setting);
  } catch {
    // Storage unavailable: the language still applies for this visit.
  }
}

/** Picks the start-up language from the cached setting, or the browser. Called once, from index.tsx. */
export function initLanguage() {
  let cached: string | null = null;
  try {
    cached = localStorage.getItem(SETTING_KEY);
  } catch {
    // Storage unavailable: follow the browser.
  }
  applyLanguage(cached === "zh" || cached === "en" ? cached : "auto");
}
