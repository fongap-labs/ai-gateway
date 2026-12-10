//! 配置与运行时限制（与 `packages/config-core/timeouts.ts` 对齐）。

use serde::{Deserialize, Serialize};

/// 内置策略
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct Policy {
    pub max_attempts: u32,
    pub tier_attempts: Option<TierAttempts>,
    pub hedge: Option<HedgePolicy>,
    pub headers_timeout_ms: Option<u32>,
    pub first_event_timeout_ms: Option<u32>,
    pub failover_budget_ms: Option<u32>,
    pub max_in_flight: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TierAttempts {
    pub tier1: Option<u32>,
    pub tier2: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HedgePolicy {
    pub enabled: Option<bool>,
    pub delay_ms: Option<u32>,
    pub tiers: Option<Vec<String>>,
}

/// 运行时限制（与 `Limits` 对齐）
#[derive(Debug, Clone)]
pub struct Limits {
    pub headers_timeout_ms: u32,
    pub first_event_timeout_ms: u32,
    pub failover_budget_ms: u32,
    pub max_body_bytes: usize,
    pub rate_limit_cooldown_ms: u32,
    pub auth_fail_cooldown_ms: u32,
    pub max_attempts: u32,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            headers_timeout_ms: 15_000,
            first_event_timeout_ms: 15_000,
            failover_budget_ms: 60_000,
            max_body_bytes: 2_097_152, // 2 MB
            rate_limit_cooldown_ms: 30_000,
            auth_fail_cooldown_ms: 60_000,
            max_attempts: 8,
        }
    }
}

/// 模型条目
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelEntry {
    pub policy: String,
    pub visibility: String,
    pub modalities: Modalities,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Modalities {
    pub input: Vec<String>,
    pub output: Vec<String>,
}

/// 节点（与 `packages/contracts/runtime-node.ts` 对齐）
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RuntimeNode {
    pub id: String,
    pub tier: NodeTier,
    pub provider: String,
    pub base_url: String,
    pub models: std::collections::HashMap<String, String>,
    #[serde(default)]
    pub priority: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NodeTier {
    #[serde(rename = "tier-1")]
    Tier1,
    #[serde(rename = "tier-2")]
    Tier2,
}

/// AIG_POLICIES_CONFIG 条目（全部字段可选，与 TS PolicyConfig JSON 键对齐）。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct PolicyOverride {
    #[serde(default)]
    pub max_attempts: Option<u32>,
    #[serde(default)]
    pub tier_attempts: Option<TierAttemptsOverride>,
    #[serde(default)]
    pub hedge: Option<HedgePolicy>,
    #[serde(default)]
    pub headers_timeout_ms: Option<u32>,
    #[serde(default)]
    pub first_event_timeout_ms: Option<u32>,
    #[serde(default)]
    pub failover_budget_ms: Option<u32>,
    #[serde(default)]
    pub max_in_flight: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct TierAttemptsOverride {
    #[serde(default)]
    pub tier1: Option<u32>,
    #[serde(default)]
    pub tier2: Option<u32>,
}

/// AIG_MODELS_CONFIG 条目（与 TS ModelRuntimePolicy 字段对齐）。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ModelConfig {
    #[serde(default)]
    pub policy: Option<String>,
    #[serde(default)]
    pub fallback: Option<Vec<String>>,
    #[serde(default)]
    pub capabilities: Option<std::collections::HashMap<String, bool>>,
    #[serde(default)]
    pub visibility: Option<String>,
}

/// 内置策略表（与 packages/config-core/policies.ts 的 BUILTIN_POLICIES 对齐）。
pub fn builtin_policy(name: &str) -> Option<Policy> {
    let normal = Policy {
        max_attempts: 8,
        tier_attempts: None,
        hedge: Some(HedgePolicy { enabled: Some(false), delay_ms: None, tiers: None }),
        headers_timeout_ms: None,
        first_event_timeout_ms: None,
        failover_budget_ms: Some(120_000),
        max_in_flight: None,
    };
    match name {
        "fast" => Some(Policy { failover_budget_ms: Some(60_000), ..normal }),
        "normal" | "default" | "chat" | "coding" => Some(normal),
        "deep" | "long-reasoning" => Some(Policy { failover_budget_ms: Some(180_000), ..normal }),
        _ => None,
    }
}

/// 将策略覆盖合并到基础策略上。
pub fn merge_policy(base: &Policy, o: &PolicyOverride) -> Policy {
    Policy {
        max_attempts: o.max_attempts.unwrap_or(base.max_attempts),
        tier_attempts: o.tier_attempts.as_ref().map(|t| TierAttempts {
            tier1: t.tier1,
            tier2: t.tier2,
        }),
        hedge: o.hedge.clone().or_else(|| base.hedge.clone()),
        headers_timeout_ms: o.headers_timeout_ms.or(base.headers_timeout_ms),
        first_event_timeout_ms: o.first_event_timeout_ms.or(base.first_event_timeout_ms),
        failover_budget_ms: o.failover_budget_ms.or(base.failover_budget_ms),
        max_in_flight: o.max_in_flight.or(base.max_in_flight),
    }
}

/// 解析模型的有效策略：模型声明的策略名优先，否则 default。
pub fn resolve_policy(
    policies: &std::collections::HashMap<String, PolicyOverride>,
    models: &std::collections::HashMap<String, ModelConfig>,
    model: &str,
) -> Policy {
    let policy_name = models
        .get(model)
        .and_then(|m| m.policy.clone())
        .unwrap_or_else(|| "default".to_string());
    let base = builtin_policy(&policy_name)
        .or_else(|| builtin_policy("default"))
        .unwrap_or_default();
    match policies.get(&policy_name) {
        Some(o) => merge_policy(&base, o),
        None => base,
    }
}
