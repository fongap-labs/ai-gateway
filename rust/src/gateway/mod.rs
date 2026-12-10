
use crate::config::{Limits, Policy, RuntimeNode, ModelEntry};
use crate::protocol::{Route, RequestDescriptor};
use crate::reliability::{FailureKind, RetryBudget};
use crate::routing::{NodeSelector, ModelFallback, TIER_ORDER};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};

static REQUEST_ID_COUNTER: AtomicU64 = AtomicU64::new(0);

pub struct GatewayState {
    pub request_id: String,
    pub route: Route,
    pub model: String,
    pub attempts: u32,
    pub dispatches: u32,
    pub max_attempts: u32,
    pub failover_budget_ms: u64,
    pub started_at: u64,
}

impl GatewayState {
    pub fn new(route: Route, model: String, policy: &Policy, limits: &Limits) -> Self {
        let failover = policy.failover_budget_ms.unwrap_or(limits.failover_budget_ms);
        Self {
            request_id: format!("req-{}", REQUEST_ID_COUNTER.fetch_add(1, Ordering::Relaxed)),
            route,
            model,
            attempts: 0,
            dispatches: 0,
            max_attempts: policy.max_attempts,
            failover_budget_ms: failover as u64,
            started_at: current_time_ms(),
        }
    }

    pub fn remaining_budget_ms(&self) -> u64 {
        let elapsed = current_time_ms() - self.started_at;
        self.failover_budget_ms.saturating_sub(elapsed)
    }

    pub fn has_attempt_budget(&self) -> bool {
        self.attempts < self.max_attempts
    }
}

fn current_time_ms() -> u64 {
    0
}

pub struct GatewayCore {
    pub nodes: Vec<RuntimeNode>,
    pub selector: NodeSelector,
    pub fallback: ModelFallback,
    pub models: HashMap<String, ModelEntry>,
    pub limits: Limits,
    pub retry_budget: RetryBudget,
}

impl GatewayCore {
    pub fn new(nodes: Vec<RuntimeNode>, models: HashMap<String, ModelEntry>, limits: Limits) -> Self {
        let selector = NodeSelector::new(nodes.clone());
        Self {
            nodes,
            selector,
            fallback: ModelFallback::new(),
            models,
            limits,
            retry_budget: RetryBudget::new(8), // default 8 concurrent retry slots
        }
    }

    pub async fn handle_request(
        &mut self,
        method: &str,
        path: &str,
        body: &Value,
    ) -> Result<Response, GatewayError> {
        let route = Route::detect(method, path);

        let requested_model = self.resolve_model(body, &route)?;

        let desc = RequestDescriptor::new(route, requested_model.clone(), body.to_string().len().into())
            .ok_or(GatewayError::UnsupportedRoute)?;

        let policy = self.resolve_policy(&requested_model);
        let mut state = GatewayState::new(route, requested_model.clone(), &policy, &self.limits);

        let result = self.run_tier_loop(&mut state, &desc, &policy).await?;

        Ok(result)
    }

    async fn run_tier_loop(
        &mut self,
        state: &mut GatewayState,
        desc: &RequestDescriptor,
        policy: &Policy,
    ) -> Result<Response, GatewayError> {
        for &tier in &TIER_ORDER {
            let cap = self.tier_cap(tier, desc, policy);
            let mut used_in_tier = 0;

            while used_in_tier < cap && state.has_attempt_budget() {
                let candidates = self.selector.eligible_nodes(desc, tier);
                let node = self.selector.pick_p2c(&candidates);

                let Some(node) = node else { break };
                let node_id = node.id.clone();

                if !self.retry_budget.try_acquire() {
                    break;
                }

                let response = self.execute(node, desc).await;

                self.selector.acquire(&node_id);
                state.dispatches += 1;
                state.attempts += 1;

                match response {
                    Ok(resp) if resp.ok => {
                        self.selector.release(&node_id);
                        self.retry_budget.release();
                        return Ok(resp);
                    }
                    Ok(resp) => {
                        let classification = FailureKind::from_status(resp.status);
                        self.record_failure(node_id.clone(), classification.clone());
                        if classification.action != crate::reliability::Action::Rotate {
                            self.selector.release(&node_id);
                            self.retry_budget.release();
                            return Ok(resp);
                        }
                        used_in_tier += 1;
                    }
                    Err(_) => {
                        let classification = FailureKind::from_network_error(false);
                        self.record_failure(node_id.clone(), classification);
                        used_in_tier += 1;
                    }
                }

                self.selector.release(&node_id);
                self.retry_budget.release();
            }
        }

        Err(GatewayError::Exhausted)
    }

    fn tier_cap(&self, tier: crate::config::NodeTier, _desc: &RequestDescriptor, policy: &Policy) -> usize {
        if let Some(ref ta) = policy.tier_attempts {
            match tier {
                crate::config::NodeTier::Tier1 => ta.tier1.unwrap_or(policy.max_attempts) as usize,
                crate::config::NodeTier::Tier2 => ta.tier2.unwrap_or(policy.max_attempts) as usize,
            }
        } else {
            policy.max_attempts as usize
        }
    }

    fn resolve_policy(&self, model: &str) -> Policy {
        self.models
            .get(model)
            .map(|_m| Policy {
                max_attempts: 8,
                tier_attempts: None,
                hedge: None,
                headers_timeout_ms: None,
                first_event_timeout_ms: None,
                failover_budget_ms: Some(self.limits.failover_budget_ms),
                max_in_flight: None,
            })
            .unwrap_or_default()
    }

    fn resolve_model(&self, body: &Value, _route: &Route) -> Result<String, GatewayError> {
        body.get("model")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .ok_or(GatewayError::MissingModel)
    }

    async fn execute(&self, _node: &RuntimeNode, desc: &RequestDescriptor) -> Result<Response, GatewayError> {
        Ok(Response {
            ok: true,
            status: 200,
            body: serde_json::to_vec(&serde_json::json!({
                "id": "chatcmpl-rust",
                "object": "chat.completion",
                "model": desc.model,
                "choices": [{"index": 0, "message": {"role": "assistant", "content": "OK"}, "finish_reason": "stop"}],
            })).unwrap(),
        })
    }

    fn record_failure(&mut self, _node_id: String, _classification: crate::reliability::FailureClassification) {
    }
}

#[derive(Debug)]
pub enum GatewayError {
    UnsupportedRoute,
    MissingModel,
    Exhausted,
}

pub struct Response {
    pub ok: bool,
    pub status: u16,
    pub body: Vec<u8>,
}