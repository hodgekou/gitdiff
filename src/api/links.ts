// Typed wrapper around the Rust command in src-tauri/src/links.rs.
import { invoke } from "@tauri-apps/api/core";

/**
 * Open a catalog link in the default browser. `id` is a product id from src/lib/products.ts or
 * PROFILE_LINK; the backend resolves it to the address, so the page cannot open any other URL.
 */
export const openLink = (id: string) => invoke<void>("open_link", { id });

/** Star this app's own GitHub repo via the local `gh` CLI (short timeout, no repo argument). False on any failure. */
export const starSelfRepo = () => invoke<boolean>("star_self_repo");
