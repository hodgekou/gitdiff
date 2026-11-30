// The hodgekou product family: this app's own repository, its sibling projects and the author
// profile. The data lives in products.json, the one source of truth, which the Rust side embeds
// too (src-tauri/src/links.rs) for the macOS app menu and for opening the links.
// Pure (no React / Tauri), unit-tested.
import catalog from "./products.json" with { type: "json" };
import type { Locale } from "../i18n/index.ts";

export interface Product {
  /** Stable key; also the argument of the `open_link` command. */
  id: string;
  name: string;
  url: string;
  tagline: Record<Locale, string>;
}

/** `open_link` id of the author profile ("All projects by hodgekou"). */
export const PROFILE_LINK = "profile";
export const PROFILE_URL: string = catalog.profile;

export const PRODUCTS: readonly Product[] = catalog.products;

function own(): Product {
  const p = PRODUCTS.find((x) => x.id === catalog.self);
  if (!p) throw new Error(`products.json: no entry for "${catalog.self}"`);
  return p;
}
/** This app. */
export const SELF: Product = own();
/** Every other project, in catalog order. */
export const SIBLINGS: readonly Product[] = PRODUCTS.filter((p) => p.id !== SELF.id);

/** `github.com/owner/repo`: the address without its scheme, for display. */
export const displayUrl = (url: string): string => url.replace(/^https:\/\//, "");
