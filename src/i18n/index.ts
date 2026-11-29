// Minimal i18n: per-module message tables, a global locale store, `{name}` interpolation.
//
// Usage (one locale file per module, owned by whoever owns the module — no shared dictionary):
//
//   // src/i18n/locales/toolbar.ts
//   import { defineMessages } from "..";
//   export const m = defineMessages({
//     "zh-CN": { fetch: "拉取", pushed: "已推送 {branch}" },
//     en:      { fetch: "Fetch", pushed: "Pushed {branch}" },
//   });
//
//   // React component (re-renders when the language changes):
//   const t = useT(m);   t("pushed", { branch })
//   // Non-React code (ops, stores, pure helpers) reads the current locale at call time:
//   m.t("fetch")
//
// The English table must have exactly the keys of the Chinese one (enforced by the type).
// Pure (no React / Tauri) except `useT`, so lib helpers and node tests can import it.
import { create } from "zustand";

export type Locale = "zh-CN" | "en";
export type LanguageSetting = "system" | Locale;
export const LOCALES: Locale[] = ["zh-CN", "en"];
/** Language names shown in the picker, each in its own language. */
export const LOCALE_NAMES: Record<Locale, string> = { "zh-CN": "简体中文", en: "English" };

/** Map OS / browser language tags to a supported locale: any Chinese variant → zh-CN, else en. */
export function resolveLocale(setting: LanguageSetting, systemLanguages: readonly string[] = systemLangs()): Locale {
  if (setting !== "system") return setting;
  for (const tag of systemLanguages) {
    const l = tag.toLowerCase();
    if (l.startsWith("zh")) return "zh-CN";
    if (l.startsWith("en")) return "en";
  }
  return systemLanguages.length ? "en" : "zh-CN";
}

function systemLangs(): string[] {
  const nav = (globalThis as { navigator?: { languages?: readonly string[]; language?: string } }).navigator;
  if (!nav) return [];
  if (nav.languages && nav.languages.length) return [...nav.languages];
  return nav.language ? [nav.language] : [];
}

export const useLocale = create<{ locale: Locale }>(() => ({ locale: "zh-CN" }));
export const getLocale = (): Locale => useLocale.getState().locale;
export function setLocale(locale: Locale) {
  if (getLocale() !== locale) useLocale.setState({ locale });
  try {
    document.documentElement.lang = locale;
  } catch {
    /* no DOM (tests) */
  }
}

export type Params = Record<string, string | number>;
export function format(template: string, params?: Params): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (whole, k: string) => (k in params ? String(params[k]) : whole));
}

export interface Messages<T extends Record<string, string>> {
  tables: { "zh-CN": T; en: { [K in keyof T]: string } };
  /** Translate with the current locale (non-React code). */
  t: (key: keyof T & string, params?: Params) => string;
  /** Translate with an explicit locale. */
  tIn: (locale: Locale, key: keyof T & string, params?: Params) => string;
}

export function defineMessages<T extends Record<string, string>>(tables: { "zh-CN": T; en: { [K in keyof T]: string } }): Messages<T> {
  const tIn = (locale: Locale, key: keyof T & string, params?: Params) =>
    format((tables[locale] as Record<string, string>)[key] ?? (tables["zh-CN"] as Record<string, string>)[key] ?? key, params);
  return { tables, tIn, t: (key, params) => tIn(getLocale(), key, params) };
}

/** React hook: a `t` bound to the current locale; the component re-renders on language change. */
export function useT<T extends Record<string, string>>(m: Messages<T>) {
  const locale = useLocale((s) => s.locale);
  return (key: keyof T & string, params?: Params) => m.tIn(locale, key, params);
}
