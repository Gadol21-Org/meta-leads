//! All configuration comes from environment variables (see `.env.example`).

use std::collections::BTreeMap;
use std::env;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PageConfig {
    /// Facebook Page ID. May be empty only in the legacy single-token setup without META_PAGE_ID.
    pub id: String,
    /// Optional human-readable label for the tab and notifications; fetched from Meta when omitted.
    pub name: Option<String>,
    pub access_token: String,
}

#[derive(Clone, Debug)]
pub struct Config {
    pub bind_addr: String,
    /// JSON file holding leads and push subscriptions. Empty = in memory only.
    pub data_file: String,
    pub app_secret: String,
    pub verify_token: String,
    /// Configured Facebook Pages (in display order).
    pub pages: Vec<PageConfig>,
    pub graph_base: String,
    pub vapid_public_key: String,
    pub vapid_private_key: String,
    pub vapid_subject: String,
}

fn var(name: &str) -> String {
    env::var(name).unwrap_or_default()
}

fn var_or(name: &str, default: &str) -> String {
    match env::var(name) {
        Ok(v) if !v.is_empty() => v,
        _ => default.to_string(),
    }
}

/// Parses configured Pages from an iterator of `(key, value)` environment pairs.
///
/// Supports:
/// - Numbered pages: `META_PAGE_<N>_ID`, `META_PAGE_<N>_ACCESS_TOKEN`, optional `META_PAGE_<N>_NAME`
///   (ordered numerically by `N`, e.g. `1`, `2`, ...).
/// - Legacy single page: `META_PAGE_ID`, `META_PAGE_ACCESS_TOKEN`, optional `META_PAGE_NAME`.
///
/// If both legacy and numbered vars are present, the legacy page is placed first unless its id
/// already appears in the numbered list.
pub fn parse_pages<I, K, V>(vars: I) -> Vec<PageConfig>
where
    I: IntoIterator<Item = (K, V)>,
    K: AsRef<str>,
    V: AsRef<str>,
{
    let mut legacy_id = String::new();
    let mut legacy_token = String::new();
    let mut legacy_name: Option<String> = None;

    #[derive(Default)]
    struct RawPage {
        id: String,
        token: String,
        name: Option<String>,
    }
    let mut numbered: BTreeMap<usize, RawPage> = BTreeMap::new();

    for (k, v) in vars {
        let k = k.as_ref();
        let v = v.as_ref().trim();
        match k {
            "META_PAGE_ID" => legacy_id = v.to_string(),
            "META_PAGE_ACCESS_TOKEN" => legacy_token = v.to_string(),
            "META_PAGE_NAME" if !v.is_empty() => legacy_name = Some(v.to_string()),
            _ => {
                let Some(rest) = k.strip_prefix("META_PAGE_") else {
                    continue;
                };
                let Some((num_str, field)) = rest.split_once('_') else {
                    continue;
                };
                let Ok(idx) = num_str.parse::<usize>() else {
                    continue;
                };
                let entry = numbered.entry(idx).or_default();
                match field {
                    "ID" => entry.id = v.to_string(),
                    "ACCESS_TOKEN" => entry.token = v.to_string(),
                    "NAME" if !v.is_empty() => entry.name = Some(v.to_string()),
                    _ => {}
                }
            }
        }
    }

    let mut pages = Vec::new();
    let mut seen_ids = std::collections::HashSet::new();

    if !legacy_id.is_empty() || !legacy_token.is_empty() {
        if !legacy_id.is_empty() {
            seen_ids.insert(legacy_id.clone());
        }
        pages.push(PageConfig {
            id: legacy_id,
            name: legacy_name,
            access_token: legacy_token,
        });
    }

    for (_, raw) in numbered {
        if raw.id.is_empty() && raw.token.is_empty() {
            continue;
        }
        if !raw.id.is_empty() && !seen_ids.insert(raw.id.clone()) {
            continue;
        }
        pages.push(PageConfig {
            id: raw.id,
            name: raw.name,
            access_token: raw.token,
        });
    }

    pages
}

impl Config {
    pub fn from_env() -> Config {
        let graph_version = var_or("META_GRAPH_VERSION", "v21.0");
        let graph_root = var_or("META_GRAPH_BASE", "https://graph.facebook.com");
        Config {
            bind_addr: var_or("BIND_ADDR", "0.0.0.0:3000"),
            data_file: var_or("DATA_FILE", "data/db.json"),
            app_secret: var("META_APP_SECRET"),
            verify_token: var("META_VERIFY_TOKEN"),
            pages: parse_pages(env::vars()),
            graph_base: format!("{}/{}", graph_root.trim_end_matches('/'), graph_version),
            vapid_public_key: var("VAPID_PUBLIC_KEY"),
            vapid_private_key: var("VAPID_PRIVATE_KEY"),
            vapid_subject: var_or("VAPID_SUBJECT", "mailto:admin@example.com"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_legacy_single_page() {
        let pages = parse_pages([
            ("META_PAGE_ID", "111"),
            ("META_PAGE_ACCESS_TOKEN", "tok1"),
            ("META_PAGE_NAME", "Page One"),
        ]);
        assert_eq!(
            pages,
            vec![PageConfig {
                id: "111".into(),
                name: Some("Page One".into()),
                access_token: "tok1".into(),
            }]
        );
    }

    #[test]
    fn parses_numbered_pages_in_numeric_order() {
        let pages = parse_pages([
            ("META_PAGE_10_ID", "1010"),
            ("META_PAGE_10_ACCESS_TOKEN", "tok10"),
            ("META_PAGE_2_ID", "222"),
            ("META_PAGE_2_NAME", "Second"),
            ("META_PAGE_2_ACCESS_TOKEN", "tok2"),
            ("META_PAGE_1_ID", "111"),
            ("META_PAGE_1_ACCESS_TOKEN", "tok1"),
        ]);
        assert_eq!(
            pages,
            vec![
                PageConfig {
                    id: "111".into(),
                    name: None,
                    access_token: "tok1".into(),
                },
                PageConfig {
                    id: "222".into(),
                    name: Some("Second".into()),
                    access_token: "tok2".into(),
                },
                PageConfig {
                    id: "1010".into(),
                    name: None,
                    access_token: "tok10".into(),
                },
            ]
        );
    }

    #[test]
    fn combines_legacy_and_numbered_without_duplicating_ids() {
        let pages = parse_pages([
            ("META_PAGE_ID", "111"),
            ("META_PAGE_ACCESS_TOKEN", "tok1"),
            ("META_PAGE_1_ID", "111"),
            ("META_PAGE_1_ACCESS_TOKEN", "tok1-dup"),
            ("META_PAGE_2_ID", "222"),
            ("META_PAGE_2_ACCESS_TOKEN", "tok2"),
        ]);
        assert_eq!(pages.len(), 2);
        assert_eq!(pages[0].id, "111");
        assert_eq!(pages[0].access_token, "tok1");
        assert_eq!(pages[1].id, "222");
    }
}
