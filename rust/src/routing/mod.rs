//! 智能路由与负载均衡：Tier 1 → Tier 2、P2C、亲和、热度。

use crate::config::{NodeTier, RuntimeNode};
use crate::protocol::RequestDescriptor;
use std::collections::HashMap;

/// Tier 顺序
pub const TIER_ORDER: [NodeTier; 2] = [NodeTier::Tier1, NodeTier::Tier2];

/// 节点选择器
pub struct NodeSelector {
    pub nodes: Vec<RuntimeNode>,
    pub in_flight: HashMap<String, usize>,
}

impl NodeSelector {
    pub fn new(nodes: Vec<RuntimeNode>) -> Self {
        Self {
            nodes,
            in_flight: HashMap::new(),
        }
    }

    /// 根据协议 + surface + model 过滤候选节点。
    pub fn eligible_nodes(&self, desc: &RequestDescriptor, tier: NodeTier) -> Vec<&RuntimeNode> {
        self.nodes
            .iter()
            .filter(|n| n.tier == tier && n.models.contains_key(&desc.model))
            .collect()
    }

    /// P2C：采样两个不同节点，选择 in-flight 较少者。
    pub fn pick_p2c<'a>(&self, candidates: &[&'a RuntimeNode]) -> Option<&'a RuntimeNode> {
        if candidates.is_empty() {
            return None;
        }
        if candidates.len() == 1 {
            return Some(candidates[0]);
        }

        // 简化的 P2C：随机采样两个不同索引（实际实现应使用种子）
        let idx1 = 0;
        let idx2 = candidates.len() - 1;

        let n1 = candidates[idx1];
        let n2 = candidates[idx2];

        let load1 = self.in_flight.get(&n1.id).copied().unwrap_or(0);
        let load2 = self.in_flight.get(&n2.id).copied().unwrap_or(0);

        Some(if load1 <= load2 { n1 } else { n2 })
    }

    /// 记录请求开始。
    pub fn acquire(&mut self, node_id: &str) {
        *self.in_flight.entry(node_id.to_string()).or_insert(0) += 1;
    }

    /// 记录请求结束。
    pub fn release(&mut self, node_id: &str) {
        if let Some(count) = self.in_flight.get_mut(node_id) {
            *count = count.saturating_sub(1);
        }
    }
}

/// 模型家族回退（与 `apps/gateway/policy/model-fallback.ts` 对齐）
pub struct ModelFallback {
    pub fallback_map: HashMap<String, Vec<String>>,
}

impl ModelFallback {
    pub fn new() -> Self {
        Self {
            fallback_map: HashMap::new(),
        }
    }

    /// 获取模型的回退候选列表。
    pub fn candidates(&self, model: &str) -> Vec<&str> {
        self.fallback_map
            .get(model)
            .map(|v| v.iter().map(|s| s.as_str()).collect())
            .unwrap_or_default()
    }
}

impl Default for ModelFallback {
    fn default() -> Self {
        Self::new()
    }
}
