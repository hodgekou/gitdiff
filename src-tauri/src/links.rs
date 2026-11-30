//! Links to this project's GitHub repository, its sibling projects and the author profile
//! (macOS app menu, and Settings ▸ About and the in-app menu through the `open_link`
//! command).
//!
//! The catalog is `src/lib/products.json`, embedded at compile time and shared with the
//! frontend (`src/lib/products.ts`), so names and addresses exist in one place. The
//! frontend passes a catalog id, never a URL, so only catalog addresses can be opened.

use serde::Deserialize;
use std::sync::OnceLock;
use tauri::AppHandle;
use tauri_plugin_opener::OpenerExt;

/// Id of the author profile link ("All projects by hodgekou").
pub const PROFILE: &str = "profile";

#[derive(Deserialize)]
pub struct Product {
    pub id: String,
    /// Shown in the macOS app menu only; other platforms have no menu bar.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub name: String,
    pub url: String,
}

#[derive(Deserialize)]
pub struct Catalog {
    /// Id of this app's own entry in `products`.
    #[serde(rename = "self")]
    own: String,
    profile: String,
    products: Vec<Product>,
}

impl Catalog {
    /// This app's own entry.
    pub fn own(&self) -> Option<&Product> {
        self.products.iter().find(|p| p.id == self.own)
    }

    /// Every other project, in catalog order.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub fn siblings(&self) -> impl Iterator<Item = &Product> {
        self.products.iter().filter(|p| p.id != self.own)
    }

    /// Address for a product id or [`PROFILE`].
    pub fn url(&self, id: &str) -> Option<&str> {
        if id == PROFILE {
            return Some(&self.profile);
        }
        self.products
            .iter()
            .find(|p| p.id == id)
            .map(|p| p.url.as_str())
    }
}

fn parse(json: &str) -> Result<Catalog, String> {
    let catalog: Catalog = serde_json::from_str(json).map_err(|e| e.to_string())?;
    if catalog.own().is_none() {
        return Err(format!("no product with id \"{}\"", catalog.own));
    }
    Ok(catalog)
}

/// The embedded catalog. `None` only if `products.json` is malformed, which the tests
/// below rule out; callers then simply offer no links.
pub fn catalog() -> Option<&'static Catalog> {
    static CATALOG: OnceLock<Option<Catalog>> = OnceLock::new();
    CATALOG
        .get_or_init(|| parse(include_str!("../../src/lib/products.json")).ok())
        .as_ref()
}

/// Open a catalog link in the default browser.
pub fn open<R: tauri::Runtime>(app: &AppHandle<R>, id: &str) -> Result<(), String> {
    let url = catalog()
        .and_then(|c| c.url(id))
        .ok_or_else(|| format!("unknown link: {id}"))?;
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn open_link(app: AppHandle, id: String) -> Result<(), String> {
    open(&app, &id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embedded_catalog_is_valid() {
        let c = catalog().expect("src/lib/products.json parses and names its own product");
        let own = c.own().unwrap();
        assert_eq!(own.name, "GitDiff");
        assert_eq!(own.url, "https://github.com/hodgekou/gitdiff");
        assert_eq!(c.url(PROFILE), Some("https://github.com/hodgekou"));
    }

    #[test]
    fn siblings_are_the_other_projects_with_their_exact_addresses() {
        let c = catalog().unwrap();
        let siblings: Vec<(&str, &str)> = c
            .siblings()
            .map(|p| (p.name.as_str(), p.url.as_str()))
            .collect();
        assert_eq!(
            siblings,
            [
                ("Doorman", "https://github.com/hodgekou/doorman"),
                ("Keyfari", "https://github.com/hodgekou/keyfari"),
                (
                    "weread2notion-AI",
                    "https://github.com/hodgekou/weread2notion-AI"
                ),
            ]
        );
    }

    #[test]
    fn only_catalog_links_resolve() {
        let c = catalog().unwrap();
        for p in &c.products {
            assert_ne!(p.id, PROFILE);
            assert_eq!(c.url(&p.id), Some(p.url.as_str()));
            assert!(
                p.url.starts_with("https://github.com/hodgekou/"),
                "{}",
                p.url
            );
        }
        assert_eq!(c.url("https://example.com"), None);
        assert_eq!(c.url(""), None);
    }

    #[test]
    fn a_catalog_without_its_own_product_is_rejected() {
        let json = r#"{"self":"x","profile":"https://github.com/hodgekou","products":[]}"#;
        assert!(parse(json).is_err());
    }
}
