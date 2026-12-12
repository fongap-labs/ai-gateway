use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};

static REQUEST_ID_COUNTER: AtomicU64 = AtomicU64::new(0);

#[cfg(target_arch = "wasm32")]
mod clock {
    #[link(wasm_import_module = "env")]
    extern "C" {
        fn gateway_now_ms() -> u64;
    }

    pub fn now_ms() -> u64 {
        unsafe { gateway_now_ms() }
    }
}

#[cfg(not(target_arch = "wasm32"))]
mod clock {
    pub fn now_ms() -> u64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0)
    }
}

pub mod config;
pub mod conversion;
pub mod protocol;
pub mod reliability;

use crate::config::access_keys::{bearer_secret, key_allows_model, AccessKeyEntry};
use crate::config::{ModelConfig, NodeTier, Policy, PolicyOverride, ProviderWire, RuntimeNode};
use crate::reliability::node_state::Availability;
use crate::protocol::{Protocol, RequestDescriptor, Route, Surface};

#[derive(Deserialize)]
struct GatewayConfigInput {
    #[serde(default)]
    nodes: Vec<RuntimeNode>,
    #[serde(default)]
    credentials: HashMap<String, String>,
    #[serde(default)]
    policies: HashMap<String, PolicyOverride>,
    #[serde(default)]
    models: HashMap<String, ModelConfig>,
    #[serde(default)]
    provider_profiles: HashMap<String, ProviderWire>,
    #[serde(default)]
    d1_available: bool,
    #[serde(default)]
    access_keys: Vec<AccessKeyEntry>,
}

#[derive(Default, Clone)]
struct NodeIndex {
    by_model: HashMap<String, Vec<usize>>,
}

impl NodeIndex {
    fn from_config(cfg: &GatewayConfigInput) -> Self {
        let mut by_model: HashMap<String, Vec<usize>> = HashMap::new();
        for (position, node) in cfg.nodes.iter().enumerate() {
            for model in node.models.keys() {
                by_model.entry(model.clone()).or_default().push(position);
            }
        }
        Self { by_model }
    }
}

#[derive(Clone)]
struct ResolvedModels {
    policies: HashMap<String, Policy>,
    fallbacks: HashMap<String, Vec<String>>,
}

impl ResolvedModels {
    fn from_config(cfg: &GatewayConfigInput) -> Self {
        let mut policies = HashMap::new();
        let mut fallbacks = HashMap::new();
        for (model, mcfg) in &cfg.models {
            policies.insert(
                model.clone(),
                crate::config::resolve_policy(&cfg.policies, &cfg.models, model),
            );
            if let Some(fb) = &mcfg.fallback {
                fallbacks.insert(model.clone(), fb.clone());
            }
        }
        Self { policies, fallbacks }
    }

    fn policy_for(&self, cfg: &GatewayConfigInput, model: &str) -> Policy {
        if let Some(p) = self.policies.get(model) {
            return p.clone();
        }
        crate::config::resolve_policy(&cfg.policies, &cfg.models, model)
    }
}

thread_local! {
    static CONFIG: RefCell<Option<GatewayConfigInput>> = const { RefCell::new(None) };
}

thread_local! {
    static RESOLVED: RefCell<Option<ResolvedModels>> = const { RefCell::new(None) };
}

thread_local! {
    static NODE_INDEX: RefCell<NodeIndex> = RefCell::new(NodeIndex::default());
}

thread_local! {
    static NODE_STATES: RefCell<crate::reliability::node_state::NodeStateStore> =
        RefCell::new(crate::reliability::node_state::NodeStateStore::default());
}

thread_local! {
    static TIER1_AFFINITY: RefCell<crate::reliability::tier1_affinity::Tier1Affinity> =
        RefCell::new(crate::reliability::tier1_affinity::Tier1Affinity::default());
}

thread_local! {
    static ACCESS_KEYS: RefCell<Vec<AccessKeyEntry>> = const { RefCell::new(Vec::new()) };
}

#[derive(Deserialize, Serialize)]
struct RequestInput {
    method: String,
    pathname: String,
    headers: HashMap<String, String>,
    body: Option<String>,
}

#[derive(Serialize)]
#[serde(tag = "type")]
enum RoutePlan {
    #[serde(rename = "forward")]
    Forward {
        upstream_url: String,
        method: String,
        headers: HashMap<String, String>,
        body: Option<String>,
        conversion: Option<String>,
        model: String,
        request_id: String,
        created: u64,
        failover_budget_ms: u64,
        max_attempts: u32,
        fallback_models: Vec<String>,
    },
    #[serde(rename = "direct")]
    Direct {
        status: u16,
        headers: HashMap<String, String>,
        body: String,
    },
}

#[derive(Serialize)]
struct HealthResponse {
    ok: bool,
    service: &'static str,
    version: &'static str,
}

#[no_mangle]
pub extern "C" fn allocate(size: usize) -> *mut u8 {
    let mut buf = Vec::with_capacity(size);
    let ptr = buf.as_mut_ptr();
    std::mem::forget(buf);
    ptr
}

#[no_mangle]
pub extern "C" fn deallocate(ptr: *mut u8, size: usize) {
    if ptr.is_null() || size == 0 {
        return;
    }
    unsafe {
        let _ = Vec::from_raw_parts(ptr, 0, size);
    }
}

#[no_mangle]
pub extern "C" fn gateway_init(config_ptr: *const u8, config_len: usize) -> bool {
    let slice = unsafe {
        if config_ptr.is_null() || config_len == 0 {
            return false;
        }
        std::slice::from_raw_parts(config_ptr, config_len)
    };
    match serde_json::from_slice::<GatewayConfigInput>(slice) {
        Ok(cfg) => {
            let resolved = ResolvedModels::from_config(&cfg);
            let index = NodeIndex::from_config(&cfg);
            let access_keys = cfg.access_keys.clone();
            CONFIG.with(|c| *c.borrow_mut() = Some(cfg));
            RESOLVED.with(|r| *r.borrow_mut() = Some(resolved));
            NODE_INDEX.with(|n| *n.borrow_mut() = index);
            ACCESS_KEYS.with(|keys| *keys.borrow_mut() = access_keys);
            true
        }
        Err(_) => false,
    }
}

thread_local! {
    static LAST_ROUTE_JSON: RefCell<Option<(Vec<u8>, Vec<u8>)>> = const { RefCell::new(None) };
}

#[cfg(test)]
static ROUTE_PLAN_BUILDS: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);

#[no_mangle]
pub extern "C" fn gateway_max_body_bytes() -> usize {
    crate::config::Limits::default().max_body_bytes
}

#[no_mangle]
pub extern "C" fn gateway_d1_available() -> bool {
    CONFIG.with(|c| c.borrow().as_ref().map(|cfg| cfg.d1_available).unwrap_or(false))
}

#[no_mangle]
pub extern "C" fn gateway_classify(status: u16, retry_after_ms: u32) -> u64 {
    match serde_json::to_vec(&reliability::classify(status, retry_after_ms)) {
        Ok(bytes) => write_output(bytes),
        Err(_) => 0,
    }
}

#[no_mangle]
pub extern "C" fn gateway_retry_limit(
    active: u32,
    retrying: u32,
    independent_key_flag: u32,
    independent_domain_count: u32,
) -> u32 {
    let signals = reliability::retry::RetryBudgetSignals::default();
    let is_independent_key = independent_key_flag != 0;
    let limit = reliability::retry::max_retrying(active, retrying, &signals, is_independent_key);
    limit + reliability::retry::domain_expansion(active, is_independent_key, independent_domain_count)
}

#[no_mangle]
pub extern "C" fn gateway_node_availability(node_ptr: *const u8, node_len: usize, now_ms: u64) -> u32 {
    if node_ptr.is_null() || node_len == 0 {
        return 0;
    }
    let bytes = unsafe { std::slice::from_raw_parts(node_ptr, node_len) };
    let node_id = match std::str::from_utf8(bytes) {
        Ok(value) => value,
        Err(_) => return 0,
    };
    use crate::reliability::node_state::Availability;
    match NODE_STATES.with(|states| states.borrow().availability(node_id, now_ms)) {
        Availability::Available => 1,
        Availability::Cooling => 2,
        Availability::Probe => 3,
    }
}

#[no_mangle]
pub extern "C" fn gateway_route_len(req_ptr: *const u8, req_len: usize) -> usize {
    LAST_ROUTE_JSON.with(|cache| *cache.borrow_mut() = None);
    let req = unsafe {
        if req_ptr.is_null() || req_len == 0 {
            return 0;
        }
        std::slice::from_raw_parts(req_ptr, req_len)
    };
    match build_route_plan(req_ptr, req_len).ok().and_then(|p| serde_json::to_vec(&p).ok()) {
        Some(json) => {
            let len = json.len();
            LAST_ROUTE_JSON.with(|cache| *cache.borrow_mut() = Some((req.to_vec(), json)));
            len
        }
        None => 0,
    }
}

#[no_mangle]
pub extern "C" fn gateway_route(req_ptr: *const u8, req_len: usize) -> *mut u8 {
    let cached = LAST_ROUTE_JSON.with(|cache| cache.borrow_mut().take());
    let json = match cached {
        Some((cached_req, bytes)) => {
            // The caller reads exactly the length returned by gateway_route_len.
            // Reusing a plan for different request content of the same length
            // would break that contract, so refuse instead of returning a
            // mismatched plan.
            let is_same_request = req_len == cached_req.len()
                && !req_ptr.is_null()
                && unsafe { std::slice::from_raw_parts(req_ptr, req_len) } == cached_req.as_slice();
            if !is_same_request {
                return std::ptr::null_mut();
            }
            bytes
        }
        None => match build_route_plan(req_ptr, req_len).ok().and_then(|p| serde_json::to_vec(&p).ok()) {
            Some(bytes) => bytes,
            None => return std::ptr::null_mut(),
        },
    };
    let ptr = allocate(json.len());
    if ptr.is_null() {
        return std::ptr::null_mut();
    }
    unsafe {
        std::ptr::copy_nonoverlapping(json.as_ptr(), ptr, json.len());
    }
    ptr
}

fn direct_json(status: u16, body: Value) -> RoutePlan {
    let mut headers = HashMap::new();
    headers.insert("content-type".to_string(), "application/json".to_string());
    RoutePlan::Direct {
        status,
        headers,
        body: body.to_string(),
    }
}

fn direct_error(status: u16, code: &'static str) -> RoutePlan {
    let mut headers = HashMap::new();
    headers.insert("content-type".to_string(), "application/json".to_string());
    headers.insert("x-gateway-error-code".to_string(), code.to_string());
    RoutePlan::Direct {
        status,
        headers,
        body: serde_json::json!({ "error": code }).to_string(),
    }
}

fn upstream_suffix(route: Route) -> Option<&'static str> {
    match route {
        Route::OpenAIChat => Some("/chat/completions"),
        Route::OpenAIResponses => Some("/responses"),
        Route::OpenAIImages => Some("/images/generations"),
        Route::AnthropicMessages => Some("/messages"),
        Route::AnthropicCountTokens => Some("/messages/count_tokens"),
        _ => None,
    }
}

fn provider_qualifies(node: &RuntimeNode, desc: &RequestDescriptor, cfg: &GatewayConfigInput) -> bool {
    let builtin = ProviderWire::builtin(&node.provider);
    let profile = cfg.provider_profiles.get(&node.provider).unwrap_or(&builtin);
    let native = match (desc.protocol, desc.surface) {
        (Protocol::OpenAI, Surface::ChatCompletions) => {
            profile.supports("openai", "chat_completions")
        }
        (Protocol::OpenAI, Surface::Responses) => profile.supports("openai", "responses"),
        (Protocol::OpenAI, Surface::ImagesGenerations) => {
            profile.supports("openai", "images_generations")
        }
        (Protocol::Anthropic, Surface::Messages | Surface::CountTokens) => {
            profile.supports("anthropic", "messages")
        }
        _ => false,
    };
    // Anthropic wire nodes can also serve OpenAI Chat through the conversion path.
    let conversion = desc.protocol == Protocol::OpenAI
        && desc.surface == Surface::ChatCompletions
        && node.provider.eq_ignore_ascii_case("anthropic");
    native || conversion
}

fn build_route_plan(req_ptr: *const u8, req_len: usize) -> Result<RoutePlan, ()> {
    #[cfg(test)]
    ROUTE_PLAN_BUILDS.fetch_add(1, Ordering::Relaxed);
    let req_slice = unsafe {
        if req_ptr.is_null() || req_len == 0 {
            return Err(());
        }
        std::slice::from_raw_parts(req_ptr, req_len)
    };
    let input: RequestInput = serde_json::from_slice(req_slice).map_err(|_| ())?;

    let route = Route::detect(&input.method, &input.pathname);
    match route {
        Route::Health | Route::Readiness => {
            let health = HealthResponse { ok: true, service: "ai-gateway", version: "0.1.0" };
            return Ok(direct_json(200, serde_json::to_value(&health).map_err(|_| ())?));
        }
        Route::Other | Route::Metrics | Route::Models => {
            return Ok(direct_error(404, "not_found"));
        }
        _ => {}
    }

    let suffix = upstream_suffix(route).ok_or(())?;

    let body_text = input.body.clone().unwrap_or_else(|| "{}".to_string());
    if body_text.len() > crate::config::Limits::default().max_body_bytes {
        return Ok(direct_error(413, "request_too_large"));
    }
    let mut body_json: Value = serde_json::from_str(&body_text).map_err(|_| ())?;
    let logical_model = body_json
        .get("model")
        .and_then(|m| m.as_str())
        .map(|s| s.to_string())
        .ok_or(())?;
    let desc = RequestDescriptor::new(route, logical_model.clone(), Some(body_text.len()))
        .ok_or(())?;

    let known_models: HashSet<String> = CONFIG.with(|c| {
        c.borrow().as_ref().map(|cfg| {
            let mut models: HashSet<String> = cfg.models.keys().cloned().collect();
            for node in &cfg.nodes {
                for model in node.models.keys() {
                    models.insert(model.clone());
                }
            }
            models
        }).unwrap_or_default()
    });
    let has_access_keys = ACCESS_KEYS.with(|keys| !keys.borrow().is_empty());
    if has_access_keys {
        let is_authorized = ACCESS_KEYS.with(|keys| {
            let entries = keys.borrow();
            let Some(secret) = bearer_secret(input.headers.get("authorization").map(String::as_str)) else {
                return false;
            };
            let entry = entries.iter().find(|entry| entry.secret == secret);
            let catalog = if known_models.is_empty() { None } else { Some(&known_models) };
            key_allows_model(entry, &logical_model, catalog)
        });
        if !is_authorized {
            return Ok(direct_error(401, "unauthorized"));
        }
    }

    let mut body_out = body_text;

    let selected: Option<(RuntimeNode, String)> = CONFIG.with(|c| {
        let borrowed = c.borrow();
        let cfg = borrowed.as_ref()?;
        NODE_INDEX.with(|index| {
            let index = index.borrow();
            let empty = Vec::new();
            let positions = index.by_model.get(&desc.model).unwrap_or(&empty);
            let mut candidates: Vec<&RuntimeNode> = positions
                .iter()
                .filter_map(|&position| cfg.nodes.get(position))
                .filter(|n| cfg.credentials.get(&n.id).map(|s| !s.is_empty()).unwrap_or(false))
                .filter(|n| provider_qualifies(n, &desc, cfg))
                .filter(|n| {
                    let now = clock::now_ms();
                    matches!(
                        NODE_STATES.with(|states| states.borrow().availability(&n.id, now)),
                        Availability::Available | Availability::Probe
                    )
                })
                .collect();

            candidates.sort_by(|a, b| {
                let tier_a = if a.tier == NodeTier::Tier1 { 0 } else { 1 };
                let tier_b = if b.tier == NodeTier::Tier1 { 0 } else { 1 };
                tier_a
                    .cmp(&tier_b)
                    .then(a.priority.cmp(&b.priority))
                    .then(a.id.cmp(&b.id))
            });

            let key = crate::reliability::tier1_affinity::affinity_key("gateway", &desc.model);
            let ids: Vec<String> = candidates.iter().map(|node| node.id.clone()).collect();
            if let Some(preferred) = TIER1_AFFINITY.with(|affinity| {
                affinity.borrow().select(&key, &ids).map(str::to_string)
            }) {
                if let Some(position) = candidates.iter().position(|node| node.id == preferred) {
                    let node = candidates.remove(position);
                    candidates.insert(0, node);
                }
            }

            let node = candidates.first()?;
            let credential = cfg.credentials.get(&node.id)?.clone();
            TIER1_AFFINITY.with(|affinity| affinity.borrow_mut().remember(&key, &node.id));
            Some(((*node).clone(), credential))
        })
    });

    let Some((node, credential)) = selected else {
        return Ok(direct_error(503, "gateway_unavailable"));
    };

    if let Some(physical) = node.models.get(&desc.model) {
        if physical != &desc.model {
            body_json["model"] = Value::String(physical.clone());
            body_out = body_json.to_string();
        }
    }

    let base = node.base_url.trim_end_matches('/');
    let mut suffix = suffix;
    let mut conversion: Option<String> = None;

    if desc.protocol == Protocol::OpenAI && desc.surface == Surface::ChatCompletions && node.provider.eq_ignore_ascii_case("anthropic") {
        conversion = Some("openai_to_anthropic".to_string());
        suffix = "/messages";
        if conversion::openai_to_anthropic_request(&mut body_json).is_err() {
            return Ok(direct_error(503, "conversion_failed"));
        }
        body_out = body_json.to_string();
    }

    let upstream_url = format!("{}{}", base, suffix);

    let mut headers = HashMap::new();
    headers.insert("content-type".to_string(), "application/json".to_string());
    if let Some(accept) = input.headers.get("accept") {
        headers.insert("accept".to_string(), accept.clone());
    }
    if node.provider.eq_ignore_ascii_case("anthropic") {
        headers.insert("x-api-key".to_string(), credential);
        headers.insert("anthropic-version".to_string(), "2023-06-01".to_string());
    } else {
        headers.insert("authorization".to_string(), format!("Bearer {}", credential));
    }

    let request_id = input
        .headers
        .get("x-gateway-request-id")
        .cloned()
        .unwrap_or_else(|| format!("chatcmpl-rust-{}", REQUEST_ID_COUNTER.fetch_add(1, Ordering::Relaxed)));
    let created = input
        .headers
        .get("x-gateway-created")
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or_else(clock::now_ms);

    let policy = RESOLVED.with(|r| {
        CONFIG.with(|c| {
            let borrowed = c.borrow();
            let cfg = borrowed.as_ref()?;
            r.borrow()
                .as_ref()
                .map(|res| res.policy_for(cfg, &desc.model))
        })
    })
    .unwrap_or_default();
    let failover_budget_ms = policy.failover_budget_ms.unwrap_or(120_000) as u64;
    let max_attempts = policy.max_attempts;
    let fallback_models = RESOLVED.with(|r| {
        r.borrow()
            .as_ref()
            .map(|res| res.fallbacks.get(&desc.model).cloned().unwrap_or_default())
            .unwrap_or_default()
    });

    Ok(RoutePlan::Forward {
        upstream_url,
        method: "POST".to_string(),
        headers,
        body: Some(body_out),
        conversion,
        model: desc.model.clone(),
        request_id,
        created,
        failover_budget_ms,
        max_attempts,
        fallback_models,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_node(id: &str, tier: NodeTier, provider: &str, base_url: &str, model: &str, physical: &str) -> RuntimeNode {
        let mut models = HashMap::new();
        models.insert(model.to_string(), physical.to_string());
        RuntimeNode {
            id: id.to_string(),
            tier,
            provider: provider.to_string(),
            base_url: base_url.to_string(),
            models,
            priority: 0,
        }
    }

    fn install_config(nodes: Vec<RuntimeNode>, credentials: HashMap<String, String>) {
        let json = serde_json::to_vec(&serde_json::json!({
            "nodes": nodes,
            "credentials": credentials,
            "policies": {},
            "models": {},
        }))
        .unwrap();
        assert!(gateway_init(json.as_ptr(), json.len()));
    }

    fn install_full_config(
        nodes: Vec<RuntimeNode>,
        credentials: HashMap<String, String>,
        policies: HashMap<String, PolicyOverride>,
        models: HashMap<String, ModelConfig>,
    ) {
        let json = serde_json::to_vec(&serde_json::json!({
            "nodes": nodes,
            "credentials": credentials,
            "policies": policies,
            "models": models,
        }))
        .unwrap();
        assert!(gateway_init(json.as_ptr(), json.len()));
    }

    fn route_for(method: &str, pathname: &str, body: Option<&str>) -> RoutePlan {
        let input = RequestInput {
            method: method.to_string(),
            pathname: pathname.to_string(),
            headers: HashMap::new(),
            body: body.map(|s| s.to_string()),
        };
        let json = serde_json::to_vec(&input).unwrap();
        build_route_plan(json.as_ptr(), json.len()).unwrap()
    }

    fn reset_route_cache() {
        LAST_ROUTE_JSON.with(|cache| *cache.borrow_mut() = None);
    }

    fn install_with_profiles(
        nodes: Vec<RuntimeNode>,
        credentials: HashMap<String, String>,
        profiles: HashMap<String, ProviderWire>,
    ) {
        let json = serde_json::to_vec(&serde_json::json!({
            "nodes": nodes,
            "credentials": credentials,
            "provider_profiles": profiles,
        }))
        .unwrap();
        assert!(gateway_init(json.as_ptr(), json.len()));
    }

    #[test]
    fn test_unknown_provider_not_qualified_for_responses() {
        install_config(
            vec![
                make_node("a-unknown", NodeTier::Tier1, "unknown-vendor", "https://unknown.example/v1", "m", "m"),
                make_node("z-openai", NodeTier::Tier1, "openai", "https://openai.example/v1", "m", "m"),
            ],
            HashMap::from([
                ("a-unknown".to_string(), "k".to_string()),
                ("z-openai".to_string(), "k".to_string()),
            ]),
        );
        match route_for("POST", "/v1/responses", Some(r#"{"model":"m"}"#)) {
            RoutePlan::Forward { upstream_url, .. } => {
                assert!(upstream_url.starts_with("https://openai.example/v1"));
            }
            _ => panic!("expected forward plan"),
        }
    }

    #[test]
    fn test_unknown_provider_not_qualified_for_images() {
        install_config(
            vec![
                make_node("a-unknown", NodeTier::Tier1, "unknown-vendor", "https://unknown.example/v1", "image-model", "image-model"),
                make_node("z-image", NodeTier::Tier1, "openai-image", "https://image.example/v1", "image-model", "image-model"),
            ],
            HashMap::from([
                ("a-unknown".to_string(), "k".to_string()),
                ("z-image".to_string(), "k".to_string()),
            ]),
        );
        match route_for("POST", "/v1/images/generations", Some(r#"{"model":"image-model"}"#)) {
            RoutePlan::Forward { upstream_url, .. } => {
                assert!(upstream_url.starts_with("https://image.example/v1"));
            }
            _ => panic!("expected forward plan"),
        }
    }

    #[test]
    fn test_explicit_provider_profile_enables_responses() {
        let profiles = HashMap::from([(
            "custom-vendor".to_string(),
            ProviderWire {
                protocol: "openai".to_string(),
                surfaces: vec!["responses".to_string()],
            },
        )]);
        install_with_profiles(
            vec![make_node("n1", NodeTier::Tier1, "custom-vendor", "https://custom.example/v1", "m", "m")],
            HashMap::from([("n1".to_string(), "k".to_string())]),
            profiles,
        );
        match route_for("POST", "/v1/responses", Some(r#"{"model":"m"}"#)) {
            RoutePlan::Forward { upstream_url, .. } => {
                assert!(upstream_url.starts_with("https://custom.example/v1"));
            }
            _ => panic!("expected forward plan"),
        }
    }

    #[test]
    fn test_max_body_bytes_export_uses_central_config() {
        assert_eq!(
            gateway_max_body_bytes(),
            crate::config::Limits::default().max_body_bytes
        );
    }

    #[test]
    fn test_d1_binding_availability_from_config() {
        let json = serde_json::to_vec(&serde_json::json!({ "d1_available": true })).unwrap();
        assert!(gateway_init(json.as_ptr(), json.len()));
        assert!(gateway_d1_available());

        let json = serde_json::to_vec(&serde_json::json!({ "d1_available": false })).unwrap();
        assert!(gateway_init(json.as_ptr(), json.len()));
        assert!(!gateway_d1_available());
    }

    #[test]
    fn test_gateway_retry_limit_export() {
        assert_eq!(gateway_retry_limit(100, 0, 0, 0), 20);
        assert!(gateway_retry_limit(100, 20, 1, 8) > 20);
    }

    #[test]
    fn test_gateway_node_availability_export() {
        let node_id = b"node-x";
        assert_eq!(gateway_node_availability(node_id.as_ptr(), node_id.len(), 1_000), 1);
        NODE_STATES.with(|states| {
            states
                .borrow_mut()
                .record_failure("node-x", 5_000, true, false, 0.5, 1_000);
        });
        assert_eq!(gateway_node_availability(node_id.as_ptr(), node_id.len(), 1_000), 2);
        assert_eq!(gateway_node_availability(node_id.as_ptr(), node_id.len(), 6_001), 1);
    }

    #[test]
    fn test_health_without_config() {
        match route_for("GET", "/health", None) {
            RoutePlan::Direct { status, body, .. } => {
                assert_eq!(status, 200);
                assert!(body.contains("ai-gateway"));
            }
            _ => panic!("expected direct response"),
        }
    }

    #[test]
    fn test_openai_forward_uses_node_config() {
        install_config(
            vec![make_node("n1", NodeTier::Tier1, "openai", "https://api.openai.com/v1", "gpt-x", "physical-x")],
            HashMap::from([("n1".to_string(), "sk-test".to_string())]),
        );
        match route_for("POST", "/v1/chat/completions", Some(r#"{"model":"gpt-x","messages":[]}"#)) {
            RoutePlan::Forward { upstream_url, headers, body, .. } => {
                assert_eq!(upstream_url, "https://api.openai.com/v1/chat/completions");
                assert_eq!(headers.get("authorization").unwrap(), "Bearer sk-test");
                let parsed: Value = serde_json::from_str(&body.unwrap()).unwrap();
                assert_eq!(parsed["model"], "physical-x");
            }
            _ => panic!("expected forward plan"),
        }
    }

    #[test]
    fn test_identity_model_preserves_original_request_body() {
        install_config(
            vec![make_node("n1", NodeTier::Tier1, "openai", "https://api.openai.com/v1", "m", "m")],
            HashMap::from([("n1".to_string(), "k".to_string())]),
        );
        let body = r#"{"pad":"keep-order","model":"m","messages":[]}"#;
        match route_for("POST", "/v1/chat/completions", Some(body)) {
            RoutePlan::Forward { body: forwarded, .. } => {
                assert_eq!(forwarded.unwrap(), body);
            }
            _ => panic!("expected forward plan"),
        }
    }

    #[test]
    fn test_openai_chat_to_anthropic_conversion_plan() {
        install_config(
            vec![make_node("a1", NodeTier::Tier1, "anthropic", "https://api.anthropic.com/v1", "gpt-x", "physical-x")],
            HashMap::from([("a1".to_string(), "ak-test".to_string())]),
        );
        let plan = route_for("POST", "/v1/chat/completions", Some(r#"{"model":"gpt-x","messages":[]}"#));
        match plan {
            RoutePlan::Forward { upstream_url, headers, conversion, body, fallback_models, .. } => {
                assert_eq!(upstream_url, "https://api.anthropic.com/v1/messages");
                assert_eq!(headers.get("x-api-key").unwrap(), "ak-test");
                assert_eq!(headers.get("anthropic-version").unwrap(), "2023-06-01");
                assert_eq!(conversion, Some("openai_to_anthropic".to_string()));
                let parsed: Value = serde_json::from_str(&body.unwrap()).unwrap();
                assert_eq!(parsed["model"], "physical-x");
                assert!(parsed["max_tokens"].as_u64().unwrap_or(0) > 0);
                assert!(parsed["system"].as_str().is_none()); // no system in test body
                assert!(fallback_models.is_empty());
            }
            _ => panic!("expected forward plan"),
        }
    }

    #[test]
    fn test_anthropic_forward_headers() {
        install_config(
            vec![make_node("a1", NodeTier::Tier1, "anthropic", "https://api.anthropic.com/v1", "claude-x", "claude-phys")],
            HashMap::from([("a1".to_string(), "ak-test".to_string())]),
        );
        match route_for("POST", "/v1/messages", Some(r#"{"model":"claude-x","messages":[]}"#)) {
            RoutePlan::Forward { upstream_url, headers, .. } => {
                assert_eq!(upstream_url, "https://api.anthropic.com/v1/messages");
                assert_eq!(headers.get("x-api-key").unwrap(), "ak-test");
                assert_eq!(headers.get("anthropic-version").unwrap(), "2023-06-01");
                assert!(!headers.contains_key("authorization"));
            }
            _ => panic!("expected forward plan"),
        }
    }

    #[test]
    fn test_unconfigured_model_returns_503() {
        install_config(vec![], HashMap::new());
        match route_for("POST", "/v1/chat/completions", Some(r#"{"model":"missing","messages":[]}"#)) {
            RoutePlan::Direct { status, body, .. } => {
                assert_eq!(status, 503);
                assert!(body.contains("gateway_unavailable"));
            }
            _ => panic!("expected direct response"),
        }
    }

    #[test]
    fn test_tier1_preferred_over_tier2() {
        install_config(
            vec![
                make_node("t2", NodeTier::Tier2, "openai", "https://tier2.example.com/v1", "m", "p2"),
                make_node("t1", NodeTier::Tier1, "openai", "https://tier1.example.com/v1", "m", "p1"),
            ],
            HashMap::from([
                ("t1".to_string(), "k1".to_string()),
                ("t2".to_string(), "k2".to_string()),
            ]),
        );
        match route_for("POST", "/v1/chat/completions", Some(r#"{"model":"m","messages":[]}"#)) {
            RoutePlan::Forward { upstream_url, body, .. } => {
                assert!(upstream_url.starts_with("https://tier1.example.com"));
                let parsed: Value = serde_json::from_str(&body.unwrap()).unwrap();
                assert_eq!(parsed["model"], "p1");
            }
            _ => panic!("expected forward plan"),
        }
    }
    #[test]
    fn test_policy_resolution_builtin_default() {
        install_config(
            vec![make_node("n1", NodeTier::Tier1, "openai", "https://api.openai.com/v1", "m", "p")],
            HashMap::from([("n1".to_string(), "k".to_string())]),
        );
        let plan = route_for("POST", "/v1/chat/completions", Some(r#"{"model":"m","messages":[]}"#));
        match plan {
            RoutePlan::Forward { max_attempts, failover_budget_ms, .. } => {
                assert_eq!(max_attempts, 8);
                assert_eq!(failover_budget_ms, 120_000);
            }
            _ => panic!("expected forward"),
        }
    }

    #[test]
    fn test_policy_resolution_model_override() {
        let mut models = HashMap::new();
        models.insert(
            "custom-m".to_string(),
            ModelConfig { policy: Some("fast".to_string()), fallback: None, capabilities: None, visibility: None },
        );
        let mut policies = HashMap::new();
        policies.insert("fast".to_string(), PolicyOverride { max_attempts: Some(3), ..Default::default() });
        install_full_config(
            vec![make_node("n1", NodeTier::Tier1, "openai", "https://api.openai.com/v1", "custom-m", "p")],
            HashMap::from([("n1".to_string(), "k".to_string())]),
            policies,
            models,
        );
        let plan = route_for("POST", "/v1/chat/completions", Some(r#"{"model":"custom-m","messages":[]}"#));
        match plan {
            RoutePlan::Forward { max_attempts, failover_budget_ms, .. } => {
                assert_eq!(max_attempts, 3);
                assert_eq!(failover_budget_ms, 60_000);
            }
            _ => panic!("expected forward"),
        }
    }

    #[test]
    fn test_policy_resolution_fallback_not_configured() {
        install_config(
            vec![make_node("n1", NodeTier::Tier1, "openai", "https://api.openai.com/v1", "unknown", "p")],
            HashMap::from([("n1".to_string(), "k".to_string())]),
        );
        let plan = route_for("POST", "/v1/chat/completions", Some(r#"{"model":"unknown","messages":[]}"#));
        match plan {
            RoutePlan::Forward { max_attempts, failover_budget_ms, .. } => {
                assert_eq!(max_attempts, 8);
                assert_eq!(failover_budget_ms, 120_000);
            }
            _ => panic!("expected forward"),
        }
    }

    #[test]
    fn test_created_uses_clock_without_client_header() {
        install_config(
            vec![make_node("n1", NodeTier::Tier1, "openai", "https://api.openai.com/v1", "m", "p")],
            HashMap::from([("n1".to_string(), "k".to_string())]),
        );
        let plan = route_for("POST", "/v1/chat/completions", Some(r#"{"model":"m","messages":[]}"#));
        match plan {
            RoutePlan::Forward { created, .. } => {
                assert!(created > 0, "created must be a real unix timestamp");
            }
            _ => panic!("expected forward plan"),
        }
    }

    #[test]
    fn test_request_id_uses_client_header() {
        install_config(
            vec![make_node("n1", NodeTier::Tier1, "openai", "https://api.openai.com/v1", "m", "p")],
            HashMap::from([("n1".to_string(), "k".to_string())]),
        );
        let mut headers = HashMap::new();
        headers.insert("x-gateway-request-id".to_string(), "chatcmpl-client-1".to_string());
        let input = RequestInput {
            method: "POST".to_string(),
            pathname: "/v1/chat/completions".to_string(),
            headers,
            body: Some(r#"{"model":"m","messages":[]}"#.to_string()),
        };
        let json = serde_json::to_vec(&input).unwrap();
        match build_route_plan(json.as_ptr(), json.len()).unwrap() {
            RoutePlan::Forward { request_id, .. } => {
                assert_eq!(request_id, "chatcmpl-client-1");
            }
            _ => panic!("expected forward plan"),
        }
    }

    #[test]
    fn test_count_tokens_qualifies_only_anthropic_nodes() {
        install_config(
            vec![
                make_node("a0", NodeTier::Tier1, "openai", "https://openai.example/v1", "m", "p"),
                make_node("a1", NodeTier::Tier1, "anthropic", "https://anthropic.example/v1", "m", "p"),
            ],
            HashMap::from([
                ("a0".to_string(), "k0".to_string()),
                ("a1".to_string(), "k1".to_string()),
            ]),
        );
        match route_for(
            "POST",
            "/v1/messages/count_tokens",
            Some(r#"{"model":"m","messages":[]}"#),
        ) {
            RoutePlan::Forward { upstream_url, headers, .. } => {
                assert_eq!(upstream_url, "https://anthropic.example/v1/messages/count_tokens");
                assert!(headers.contains_key("x-api-key"));
            }
            _ => panic!("expected forward plan"),
        }
    }

    #[test]
    fn test_error_envelope_uses_stable_code_header() {
        install_config(vec![], HashMap::new());
        match route_for(
            "POST",
            "/v1/chat/completions",
            Some(r#"{"model":"missing","messages":[]}"#),
        ) {
            RoutePlan::Direct { status, headers, body } => {
                assert_eq!(status, 503);
                assert_eq!(
                    headers.get("x-gateway-error-code").map(String::as_str),
                    Some("gateway_unavailable")
                );
                let parsed: Value = serde_json::from_str(&body).unwrap();
                assert_eq!(parsed["error"], "gateway_unavailable");
                assert!(parsed.get("message").is_none());
            }
            _ => panic!("expected direct response"),
        }
    }

    #[test]
    fn test_route_exports_reuse_one_plan_build() {
        install_config(
            vec![make_node("n1", NodeTier::Tier1, "openai", "https://api.openai.com/v1", "m", "p")],
            HashMap::from([("n1".to_string(), "k".to_string())]),
        );
        let input = RequestInput {
            method: "POST".to_string(),
            pathname: "/v1/chat/completions".to_string(),
            headers: HashMap::new(),
            body: Some(r#"{"model":"m","messages":[]}"#.to_string()),
        };
        let json = serde_json::to_vec(&input).unwrap();
        ROUTE_PLAN_BUILDS.store(0, Ordering::Relaxed);
        let len = gateway_route_len(json.as_ptr(), json.len());
        assert!(len > 0);
        let ptr = gateway_route(json.as_ptr(), json.len());
        assert!(!ptr.is_null());
        assert_eq!(ROUTE_PLAN_BUILDS.load(Ordering::Relaxed), 1);
        let bytes = unsafe { std::slice::from_raw_parts(ptr, len) };
        assert!(std::str::from_utf8(bytes).unwrap().contains("\"type\":\"forward\""));
        deallocate(ptr, len);
    }

    #[test]
    fn test_gateway_route_without_len_still_builds_once() {
        install_config(
            vec![make_node("n1", NodeTier::Tier1, "openai", "https://api.openai.com/v1", "m", "p")],
            HashMap::from([("n1".to_string(), "k".to_string())]),
        );
        let input = RequestInput {
            method: "POST".to_string(),
            pathname: "/v1/chat/completions".to_string(),
            headers: HashMap::new(),
            body: Some(r#"{"model":"m","messages":[]}"#.to_string()),
        };
        let json = serde_json::to_vec(&input).unwrap();
        reset_route_cache();
        ROUTE_PLAN_BUILDS.store(0, Ordering::Relaxed);
        let ptr = gateway_route(json.as_ptr(), json.len());
        assert!(!ptr.is_null());
        assert_eq!(ROUTE_PLAN_BUILDS.load(Ordering::Relaxed), 1);
        let expected_len = serde_json::to_vec(&build_route_plan(json.as_ptr(), json.len()).unwrap())
            .unwrap()
            .len();
        deallocate(ptr, expected_len);
    }

    #[test]
    fn test_oversized_request_body_is_rejected_before_dispatch() {
        install_config(
            vec![make_node("n1", NodeTier::Tier1, "openai", "https://api.openai.com/v1", "m", "p")],
            HashMap::from([("n1".to_string(), "k".to_string())]),
        );
        let body = format!(
            r#"{{"model":"m","messages":[],"pad":"{}"}}"#,
            "x".repeat(crate::config::Limits::default().max_body_bytes)
        );
        match route_for("POST", "/v1/chat/completions", Some(&body)) {
            RoutePlan::Direct { status, body, .. } => {
                assert_eq!(status, 413);
                assert!(body.contains("request_too_large"));
            }
            _ => panic!("expected direct rejection"),
        }
    }

    #[test]
    fn test_access_key_authorization_gates_forwarding() {
        let node = make_node("n1", NodeTier::Tier1, "openai", "https://api.openai.com/v1", "m", "m");
        let config = serde_json::json!({
            "nodes": [node],
            "credentials": { "n1": "k" },
            "access_keys": [{
                "group": "AIR",
                "secret": "air-key",
                "allow_all": false,
                "allowlist": ["m"],
            }],
        });
        let bytes = serde_json::to_vec(&config).unwrap();
        assert!(gateway_init(bytes.as_ptr(), bytes.len()));

        let request = |authorization: Option<&str>| RequestInput {
            method: "POST".to_string(),
            pathname: "/v1/chat/completions".to_string(),
            headers: authorization
                .map(|value| HashMap::from([("authorization".to_string(), value.to_string())]))
                .unwrap_or_default(),
            body: Some(r#"{"model":"m","messages":[]}"#.to_string()),
        };
        let authorized = serde_json::to_vec(&request(Some("Bearer air-key"))).unwrap();
        reset_route_cache();
        assert!(matches!(
            build_route_plan(authorized.as_ptr(), authorized.len()).unwrap(),
            RoutePlan::Forward { .. }
        ));

        for header in [None, Some("Bearer wrong-key"), Some("air-key")] {
            let denied = serde_json::to_vec(&request(header)).unwrap();
            reset_route_cache();
            match build_route_plan(denied.as_ptr(), denied.len()).unwrap() {
                RoutePlan::Direct { status, body, .. } => {
                    assert_eq!(status, 401);
                    assert!(body.contains("unauthorized"));
                }
                _ => panic!("expected unauthorized direct response"),
            }
        }
    }

    #[test]
    fn test_cooling_node_is_skipped() {
        install_config(
            vec![
                make_node("cool", NodeTier::Tier1, "openai", "https://cool.example/v1", "m", "p"),
                make_node("free", NodeTier::Tier1, "openai", "https://free.example/v1", "m", "p"),
            ],
            HashMap::from([
                ("cool".to_string(), "k".to_string()),
                ("free".to_string(), "k".to_string()),
            ]),
        );
        let now = clock::now_ms();
        NODE_STATES.with(|states| {
            states
                .borrow_mut()
                .record_failure("cool", 60_000, true, false, 0.5, now);
        });
        match route_for("POST", "/v1/chat/completions", Some(r#"{"model":"m","messages":[]}"#)) {
            RoutePlan::Forward { upstream_url, .. } => {
                assert!(upstream_url.starts_with("https://free.example/v1"));
            }
            _ => panic!("expected forward plan"),
        }
    }

    #[test]
    fn test_tier1_affinity_prefers_remembered_node() {
        TIER1_AFFINITY.with(|affinity| affinity.borrow_mut().clear());
        install_config(
            vec![
                make_node("a-first", NodeTier::Tier1, "openai", "https://a.example/v1", "m", "p"),
                make_node("b-second", NodeTier::Tier1, "openai", "https://b.example/v1", "m", "p"),
            ],
            HashMap::from([
                ("a-first".to_string(), "k".to_string()),
                ("b-second".to_string(), "k".to_string()),
            ]),
        );
        match route_for("POST", "/v1/chat/completions", Some(r#"{"model":"m","messages":[]}"#)) {
            RoutePlan::Forward { upstream_url, .. } => {
                assert!(upstream_url.starts_with("https://a.example/v1"));
            }
            _ => panic!("expected forward plan"),
        }
        TIER1_AFFINITY.with(|affinity| {
            affinity
                .borrow_mut()
                .remember("gateway|m", "b-second".to_string().as_str());
        });
        match route_for("POST", "/v1/chat/completions", Some(r#"{"model":"m","messages":[]}"#)) {
            RoutePlan::Forward { upstream_url, .. } => {
                assert!(upstream_url.starts_with("https://b.example/v1"));
            }
            _ => panic!("expected forward plan"),
        }
        TIER1_AFFINITY.with(|affinity| affinity.borrow_mut().clear());
    }

    #[test]
    fn test_fallback_models_are_exposed_for_bounded_failover() {
        let mut models = HashMap::new();
        models.insert(
            "primary".to_string(),
            ModelConfig {
                policy: None,
                fallback: Some(vec!["backup".to_string(), "last".to_string()]),
                capabilities: None,
                visibility: None,
            },
        );
        install_full_config(
            vec![make_node(
                "n1",
                NodeTier::Tier1,
                "openai",
                "https://api.openai.com/v1",
                "primary",
                "p",
            )],
            HashMap::from([("n1".to_string(), "k".to_string())]),
            HashMap::new(),
            models,
        );
        match route_for("POST", "/v1/chat/completions", Some(r#"{"model":"primary","messages":[]}"#)) {
            RoutePlan::Forward { fallback_models, max_attempts, failover_budget_ms, .. } => {
                assert_eq!(fallback_models, vec!["backup".to_string(), "last".to_string()]);
                assert_eq!(max_attempts, 8);
                assert_eq!(failover_budget_ms, 120_000);
            }
            _ => panic!("expected forward plan"),
        }
    }

    #[test]
    fn test_route_cache_rejects_same_length_different_request() {
        install_config(
            vec![make_node("n1", NodeTier::Tier1, "openai", "https://api.openai.com/v1", "m", "p")],
            HashMap::from([("n1".to_string(), "k".to_string())]),
        );
        let request = |request_id: &str| RequestInput {
            method: "POST".to_string(),
            pathname: "/v1/chat/completions".to_string(),
            headers: HashMap::from([("x-gateway-request-id".to_string(), request_id.to_string())]),
            body: Some(r#"{"model":"m","messages":[]}"#.to_string()),
        };
        let first = serde_json::to_vec(&request("first-request")).unwrap();
        let second = serde_json::to_vec(&request("other-request")).unwrap();
        assert_eq!(first.len(), second.len());
        assert!(gateway_route_len(first.as_ptr(), first.len()) > 0);
        assert!(gateway_route(second.as_ptr(), second.len()).is_null());
    }

    #[test]
    fn test_multibyte_body_uses_byte_budget() {
        install_config(
            vec![make_node("n1", NodeTier::Tier1, "openai", "https://api.openai.com/v1", "m", "p")],
            HashMap::from([("n1".to_string(), "k".to_string())]),
        );
        let limit = crate::config::Limits::default().max_body_bytes;
        let pad = "é".repeat(limit / 2 + 32);
        assert!(pad.chars().count() < limit);
        assert!(pad.len() > limit);
        let body = format!(r#"{{"model":"m","messages":[],"pad":"{}"}}"#, pad);
        match route_for("POST", "/v1/chat/completions", Some(&body)) {
            RoutePlan::Direct { status, body, .. } => {
                assert_eq!(status, 413);
                assert!(body.contains("request_too_large"));
            }
            _ => panic!("expected direct rejection"),
        }
    }

    #[test]
    fn test_anthropic_provider_identity_is_case_insensitive() {
        install_config(
            vec![make_node("a1", NodeTier::Tier1, "Anthropic", "https://api.anthropic.com/v1", "m", "p")],
            HashMap::from([("a1".to_string(), "ak".to_string())]),
        );
        match route_for("POST", "/v1/chat/completions", Some(r#"{"model":"m","messages":[]}"#)) {
            RoutePlan::Forward { conversion, headers, upstream_url, .. } => {
                assert_eq!(upstream_url, "https://api.anthropic.com/v1/messages");
                assert_eq!(conversion, Some("openai_to_anthropic".to_string()));
                assert_eq!(headers.get("x-api-key").unwrap(), "ak");
                assert!(!headers.contains_key("authorization"));
            }
            _ => panic!("expected forward plan"),
        }
    }
}

use crate::conversion::AnthropicSseToOpenAiChat;
use std::sync::atomic::AtomicU32;

thread_local! {
    static STREAMS: RefCell<HashMap<u32, AnthropicSseToOpenAiChat>> = RefCell::new(HashMap::new());
}
static STREAM_ID_COUNTER: AtomicU32 = AtomicU32::new(1);

#[derive(Deserialize)]
struct StreamInit {
    model: String,
    request_id: String,
    created: u64,
}

#[derive(Deserialize)]
struct ConvertInput {
    body: Value,
    model: String,
    request_id: String,
    created: u64,
}

thread_local! {
    static LAST_OUTPUT_LEN: RefCell<usize> = const { RefCell::new(0) };
}

fn write_output(bytes: Vec<u8>) -> u64 {
    if bytes.is_empty() {
        LAST_OUTPUT_LEN.with(|l| *l.borrow_mut() = 0);
        return 0;
    }
    let len = bytes.len();
    LAST_OUTPUT_LEN.with(|l| *l.borrow_mut() = len);
    let ptr = allocate(len);
    if ptr.is_null() {
        LAST_OUTPUT_LEN.with(|l| *l.borrow_mut() = 0);
        return 0;
    }
    unsafe {
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, len);
    }
    ptr as u64
}

#[no_mangle]
pub extern "C" fn gateway_output_len() -> usize {
    LAST_OUTPUT_LEN.with(|l| *l.borrow())
}

#[no_mangle]
pub extern "C" fn gateway_stream_new(init_ptr: *const u8, init_len: usize) -> u32 {
    let slice = unsafe {
        if init_ptr.is_null() || init_len == 0 {
            return 0;
        }
        std::slice::from_raw_parts(init_ptr, init_len)
    };
    let init: StreamInit = match serde_json::from_slice(slice) {
        Ok(v) => v,
        Err(_) => return 0,
    };
    let converter = AnthropicSseToOpenAiChat::new(init.model, init.request_id, init.created);
    let id = STREAM_ID_COUNTER.fetch_add(1, Ordering::Relaxed);
    STREAMS.with(|s| {
        s.borrow_mut().insert(id, converter);
    });
    id
}

#[no_mangle]
pub extern "C" fn gateway_stream_feed(id: u32, chunk_ptr: *const u8, chunk_len: usize) -> u64 {
    let chunk = unsafe {
        if chunk_ptr.is_null() || chunk_len == 0 {
            &[][..]
        } else {
            std::slice::from_raw_parts(chunk_ptr, chunk_len)
        }
    };
    STREAMS.with(|s| {
        let mut streams = s.borrow_mut();
        match streams.get_mut(&id) {
            Some(conv) => write_output(conv.feed(chunk)),
            None => 0,
        }
    })
}

#[no_mangle]
pub extern "C" fn gateway_stream_close(id: u32) -> u64 {
    STREAMS.with(|s| {
        let mut streams = s.borrow_mut();
        match streams.remove(&id) {
            Some(mut conv) => write_output(conv.close()),
            None => 0,
        }
    })
}

#[no_mangle]
pub extern "C" fn gateway_convert_anthropic_chat(input_ptr: *const u8, input_len: usize) -> u64 {
    let slice = unsafe {
        if input_ptr.is_null() || input_len == 0 {
            return 0;
        }
        std::slice::from_raw_parts(input_ptr, input_len)
    };
    let input: ConvertInput = match serde_json::from_slice(slice) {
        Ok(v) => v,
        Err(_) => return 0,
    };
    let converted = conversion::anthropic_to_openai_response(&input.body, &input.model, &input.request_id, input.created);
    match serde_json::to_vec(&converted) {
        Ok(bytes) => write_output(bytes),
        Err(_) => 0,
    }
}

#[cfg(test)]
mod stream_tests {
    use super::*;

    fn read_output(ptr: u64) -> Vec<u8> {
        if ptr == 0 {
            return Vec::new();
        }
        let len = gateway_output_len();
        if len == 0 {
            return Vec::new();
        }
        let bytes = unsafe { std::slice::from_raw_parts(ptr as *mut u8, len).to_vec() };
        deallocate(ptr as *mut u8, len);
        bytes
    }

    #[test]
    fn test_stream_new_feed_close_roundtrip() {
        let init = serde_json::json!({"model": "m", "request_id": "req-1", "created": 100});
        let init_bytes = serde_json::to_vec(&init).unwrap();
        let id = gateway_stream_new(init_bytes.as_ptr(), init_bytes.len());
        assert!(id > 0);

        let chunk = b"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"hey\"}}\n\n";
        let ptr = gateway_stream_feed(id, chunk.as_ptr(), chunk.len());
        let out = String::from_utf8(read_output(ptr)).unwrap();
        assert!(out.contains("\"content\":\"hey\""));

        let ptr = gateway_stream_close(id);
        let out = String::from_utf8(read_output(ptr)).unwrap();
        assert!(out.contains("[DONE]"));
    }

    #[test]
    fn test_gateway_classify_export() {
        let ptr = gateway_classify(503, 0);
        let out = String::from_utf8(read_output(ptr)).unwrap();
        assert!(out.contains("\"kind\":\"server\""));
        assert!(out.contains("\"action\":\"rotate\""));
        assert!(out.contains("\"provider_wide\":true"));
        assert!(out.contains("\"counted\":true"));
    }

    #[test]
    fn test_convert_anthropic_chat_one_shot() {
        let input = serde_json::json!({
            "body": {
                "content": [{"type": "text", "text": "done"}],
                "stop_reason": "max_tokens",
                "usage": {"input_tokens": 1, "output_tokens": 2},
            },
            "model": "m",
            "request_id": "req-2",
            "created": 100,
        });
        let bytes = serde_json::to_vec(&input).unwrap();
        let ptr = gateway_convert_anthropic_chat(bytes.as_ptr(), bytes.len());
        let out = read_output(ptr);
        let parsed: Value = serde_json::from_slice(&out).unwrap();
        assert_eq!(parsed["choices"][0]["message"]["content"], "done");
        assert_eq!(parsed["choices"][0]["finish_reason"], "length");
    }
}