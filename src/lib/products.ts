// The hodgekou product family: this app, its sibling projects and the author profile. products.json is
// the one source of truth; the Rust side embeds it too (src-tauri/src/links.rs).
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
export const SELF: Product = own();
/** Every other project, in catalog order. */
export const SIBLINGS: readonly Product[] = PRODUCTS.filter((p) => p.id !== SELF.id);

/** `github.com/owner/repo`: the address without its scheme, for display. */
export const displayUrl = (url: string): string => url.replace(/^https:\/\//, "");
