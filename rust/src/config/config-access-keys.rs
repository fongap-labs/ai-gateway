use serde::{Deserialize, Serialize};
use std::collections::HashSet;

pub const KEY_GROUPS: [&str; 5] = ["AIR", "PRO", "MAX", "ULTRA", "AGENT"];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AccessKeyEntry {
    pub group: String,
    pub secret: String,
    #[serde(default)]
    pub allow_all: bool,
    #[serde(default)]
    pub allowlist: Vec<String>,
}

pub fn parse_models_field(raw: Option<&str>) -> (bool, Vec<String>) {
    let Some(raw) = raw else {
        return (false, Vec::new());
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return (false, Vec::new());
    }
    if trimmed == "*" {
        return (true, Vec::new());
    }
    let allowlist = trimmed
        .split(',')
        .map(|part| part.trim().to_string())
        .filter(|part| !part.is_empty())
        .collect();
    (false, allowlist)
}

pub fn key_allows_model(
    entry: Option<&AccessKeyEntry>,
    model: &str,
    configured_models: Option<&HashSet<String>>,
) -> bool {
    let Some(entry) = entry else {
        return false;
    };
    if entry.allow_all {
        return configured_models.map_or(true, |models| models.contains(model));
    }
    if entry.allowlist.iter().any(|allowed| allowed == model) {
        return true;
    }
    configured_models.is_some_and(|models| {
        entry
            .allowlist
            .iter()
            .any(|allowed| models.contains(allowed.as_str()))
    })
}

pub fn bearer_secret(header: Option<&str>) -> Option<&str> {
    let header = header?;
    let rest = header.strip_prefix("Bearer ")?.trim();
    if rest.is_empty() {
        None
    } else {
        Some(rest)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(allow_all: bool, allowlist: &[&str]) -> AccessKeyEntry {
        AccessKeyEntry {
            group: "AIR".to_string(),
            secret: "secret".to_string(),
            allow_all,
            allowlist: allowlist.iter().map(|value| value.to_string()).collect(),
        }
    }

    #[test]
    fn parses_models_field() {
        assert_eq!(parse_models_field(None), (false, Vec::new()));
        assert_eq!(parse_models_field(Some("  ")), (false, Vec::new()));
        assert_eq!(parse_models_field(Some("*")), (true, Vec::new()));
        assert_eq!(
            parse_models_field(Some(" Model-A, Model-B , ")),
            (false, vec!["Model-A".to_string(), "Model-B".to_string()])
        );
    }

    #[test]
    fn all_access_key_requires_configured_model_when_catalog_is_known() {
        let catalog = HashSet::from(["Model-A".to_string(), "Model-B".to_string()]);
        let all = entry(true, &[]);
        assert!(key_allows_model(Some(&all), "Model-A", Some(&catalog)));
        assert!(!key_allows_model(Some(&all), "Unknown", Some(&catalog)));
        assert!(key_allows_model(Some(&all), "Unknown", None));
    }

    #[test]
    fn allowlist_matches_exact_and_logical_models() {
        let key = entry(false, &["Model-A", "Logical-B"]);
        assert!(key_allows_model(Some(&key), "Model-A", None));
        assert!(!key_allows_model(Some(&key), "Other", None));
        let catalog = HashSet::from(["Logical-B".to_string()]);
        assert!(key_allows_model(Some(&key), "Physical-B", Some(&catalog)));
    }

    #[test]
    fn missing_key_never_allows() {
        assert!(!key_allows_model(None, "Model-A", None));
    }

    #[test]
    fn extracts_bearer_secret() {
        assert_eq!(bearer_secret(Some("Bearer abc")), Some("abc"));
        assert_eq!(bearer_secret(Some("bearer abc")), None);
        assert_eq!(bearer_secret(Some("Bearer ")), None);
        assert_eq!(bearer_secret(None), None);
    }
}
