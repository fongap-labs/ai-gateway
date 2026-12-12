use std::collections::HashMap;

pub fn affinity_key(credential_slot: &str, model: &str) -> String {
    format!("{}|{}", credential_slot, model)
}

#[derive(Debug, Default)]
pub struct Tier1Affinity {
    entries: HashMap<String, String>,
}

impl Tier1Affinity {
    pub fn select<'a>(&'a self, key: &str, candidates: &'a [String]) -> Option<&'a str> {
        let node_id = self.entries.get(key)?;
        candidates
            .iter()
            .find(|candidate| candidate.as_str() == node_id.as_str())
            .map(String::as_str)
    }

    pub fn remember(&mut self, key: &str, node_id: &str) {
        self.entries.insert(key.to_string(), node_id.to_string());
    }

    pub fn forget(&mut self, key: &str) {
        self.entries.remove(key);
    }

    pub fn clear(&mut self) {
        self.entries.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn key_separates_credentials_and_models() {
        assert_eq!(affinity_key("AIR", "m"), "AIR|m");
        assert_ne!(affinity_key("AIR", "m"), affinity_key("PRO", "m"));
    }

    #[test]
    fn remembers_and_selects_only_eligible_nodes() {
        let mut affinity = Tier1Affinity::default();
        let key = affinity_key("AIR", "m");
        let candidates = vec!["n1".to_string(), "n2".to_string()];
        assert_eq!(affinity.select(&key, &candidates), None);
        affinity.remember(&key, "n2");
        assert_eq!(affinity.select(&key, &candidates), Some("n2"));
        affinity.remember(&key, "gone");
        assert_eq!(affinity.select(&key, &candidates), None);
        affinity.forget(&key);
        assert_eq!(affinity.select(&key, &candidates), None);
    }

    #[test]
    fn clear_removes_all_bindings() {
        let mut affinity = Tier1Affinity::default();
        let key = affinity_key("AIR", "m");
        let candidates = vec!["n1".to_string()];
        affinity.remember(&key, "n1");
        affinity.clear();
        assert_eq!(affinity.select(&key, &candidates), None);
    }
}
