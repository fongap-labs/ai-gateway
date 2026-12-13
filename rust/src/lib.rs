// The C ABI is consumed by the Worker glue. Every export validates null and length before
// constructing a slice, so the raw-pointer contract is confined to this module boundary.
#![allow(clippy::not_unsafe_ptr_arg_deref)]

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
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
use crate::config::{Limits, ModelConfig, NodeTier, Policy, PolicyOverride, ProviderWire, RuntimeNode};
use crate::reliability::node_state::Availability;
use crate::protocol::{Protocol, RequestDescriptor, Route, Surface};

#[derive(Deserialize, Default)]
struct LimitsInput {
    #[serde(default)]
    headers_timeout_ms: Option<u32>,
    #[serde(default)]
    first_event_timeout_ms: Option<u32>,
    #[serde(default)]
    failover_budget_ms: Option<u32>,
    #[serde(default)]
    max_body_bytes: Option<usize>,
    #[serde(default)]
    rate_limit_cooldown_ms: Option<u32>,
    #[serde(default)]
    auth_fail_cooldown_ms: Option<u32>,
    #[serde(default)]
    max_attempts: Option<u32>,
}

#[derive(Deserialize, Default)]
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
    #[serde(default)]
    limits: LimitsInput,
    #[serde(default)]
    build_sha: String,
    #[serde(default)]
    count_mode: String,
}

fn clamp_u32(value: Option<u32>, min: u32, max: u32, fallback: u32) -> u32 {
    value.map_or(fallback, |v| v.clamp(min, max))
}

fn clamp_usize(value: Option<usize>, min: usize, max: usize, fallback: usize) -> usize {
    value.map_or(fallback, |v| v.clamp(min, max))
}

impl LimitsInput {
    /// Resolve the runtime limits with the same bounds as packages/config-core/timeouts.ts.
    fn resolve(&self) -> Limits {
        let defaults = Limits::default();
        Limits {
            headers_timeout_ms: clamp_u32(self.headers_timeout_ms, 5_000, 600_000, defaults.headers_timeout_ms),
            first_event_timeout_ms: clamp_u32(self.first_event_timeout_ms, 5_000, 600_000, defaults.first_event_timeout_ms),
            failover_budget_ms: clamp_u32(self.failover_budget_ms, 1_000, 900_000, defaults.failover_budget_ms),
            max_body_bytes: clamp_usize(self.max_body_bytes, 1_024, 32 * 1024 * 1024, defaults.max_body_bytes),
            rate_limit_cooldown_ms: clamp_u32(self.rate_limit_cooldown_ms, 1_000, 600_000, defaults.rate_limit_cooldown_ms),
            auth_fail_cooldown_ms: clamp_u32(self.auth_fail_cooldown_ms, 60_000, 604_800_000, defaults.auth_fail_cooldown_ms),
            max_attempts: clamp_u32(self.max_attempts, 1, 8, defaults.max_attempts),
        }
    }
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
    static ACCESS_KEYS: RefCell<Vec<AccessKeyEntry>> = const { RefCell::new(Vec::new()) };
}

thread_local! {
    static LIMITS: RefCell<Limits> = RefCell::new(Limits::default());
}

fn current_limits() -> Limits {
    LIMITS.with(|limits| limits.borrow().clone())
}

#[derive(Deserialize, Serialize)]
struct RequestInput {
    method: String,
    pathname: String,
    headers: HashMap<String, String>,
    body: Option<String>,
}

#[derive(Serialize)]
struct CandidatePlan {
    node_id: String,
    tier: u8,
    priority: u32,
    upstream_url: String,
    headers: HashMap<String, String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    body: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    conversion: Option<String>,
}

#[derive(Serialize)]
#[serde(tag = "type")]
enum RoutePlan {
    #[serde(rename = "forward")]
    Forward {
        node_id: String,
        tier: u8,
        priority: u32,
        upstream_url: String,
        method: String,
        headers: HashMap<String, String>,
        body: Option<String>,
        conversion: Option<String>,
        model: String,
        request_id: String,
        created: u64,
        failover_budget_ms: u64,
        headers_timeout_ms: u32,
        first_event_timeout_ms: u32,
        protocol: String,
        surface: String,
        max_attempts: u32,
        fallback_models: Vec<String>,
        alternates: Vec<CandidatePlan>,
    },
    #[serde(rename = "direct")]
    Direct {
        status: u16,
        headers: HashMap<String, String>,
        body: String,
    },
}

/// Number of upstream candidates serialized into one plan. Requests never attempt more than
/// Limits::max_attempts; keeping the list bounded also bounds plan memory for large bodies.
const MAX_PLANNED_CANDIDATES: usize = 6;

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
            let limits = cfg.limits.resolve();
            CONFIG.with(|c| *c.borrow_mut() = Some(cfg));
            RESOLVED.with(|r| *r.borrow_mut() = Some(resolved));
            NODE_INDEX.with(|n| *n.borrow_mut() = index);
            ACCESS_KEYS.with(|keys| *keys.borrow_mut() = access_keys);
            LIMITS.with(|l| *l.borrow_mut() = limits);
            true
        }
        Err(_) => false,
    }
}

thread_local! {
    static LAST_ROUTE_JSON: RefCell<Option<(Vec<u8>, Vec<u8>)>> = const { RefCell::new(None) };
}

thread_local! {
    static ROUTE_CURSOR: RefCell<HashMap<String, usize>> = RefCell::new(HashMap::new());
}

/// Rotate only the leading tier/priority group. Sequential requests therefore spread across
/// equivalent nodes while lower tiers stay behind higher-priority candidates.
fn candidate_rank(node: &RuntimeNode, is_native: bool) -> (u8, u8, u32) {
    (if is_native { 0 } else { 1 }, tier_rank(node.tier), node.priority)
}

fn rotate_equivalent_candidates(candidates: &mut [(&RuntimeNode, bool)], key: &str) {
    if candidates.len() < 2 {
        return;
    }
    let head_rank = candidate_rank(candidates[0].0, candidates[0].1);
    let group_len = candidates
        .iter()
        .take_while(|(node, is_native)| candidate_rank(node, *is_native) == head_rank)
        .count();
    if group_len < 2 {
        return;
    }
    let offset = ROUTE_CURSOR.with(|cursor| {
        let mut cursors = cursor.borrow_mut();
        let entry = cursors.entry(key.to_string()).or_insert(0);
        let offset = *entry;
        *entry = (*entry + 1) % group_len;
        offset
    });
    candidates[..group_len].rotate_left(offset);
}

#[cfg(test)]
static ROUTE_PLAN_BUILDS: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);

#[no_mangle]
pub extern "C" fn gateway_max_body_bytes() -> usize {
    current_limits().max_body_bytes
}

#[no_mangle]
pub extern "C" fn gateway_d1_available() -> bool {
    CONFIG.with(|c| c.borrow().as_ref().map(|cfg| cfg.d1_available).unwrap_or(false))
}

#[no_mangle]
pub extern "C" fn gateway_classify(status: u16, retry_after_ms: u32) -> u64 {
    match serde_json::to_vec(&reliability::classify_with_limits(status, retry_after_ms, &current_limits())) {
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

/// Record one upstream result against an in-isolate node state entry.
/// Returns 0 for neutral, 1 for rotate, and 2 for stop so the Worker glue can decide whether
/// another candidate may be attempted.
#[no_mangle]
pub extern "C" fn gateway_record_node_status(
    node_ptr: *const u8,
    node_len: usize,
    status: u16,
    retry_after_ms: u32,
    now_ms: u64,
) -> u32 {
    if node_ptr.is_null() || node_len == 0 {
        return 0;
    }
    let bytes = unsafe { std::slice::from_raw_parts(node_ptr, node_len) };
    let node_id = match std::str::from_utf8(bytes) {
        Ok(value) => value,
        Err(_) => return 0,
    };
    let limits = current_limits();
    let classification = reliability::classify_status_with_limits(status, retry_after_ms, &limits);
    let jitter_unit = cooldown_jitter_unit(node_id, now_ms);
    NODE_STATES.with(|states| {
        let mut store = states.borrow_mut();
        if (200..300).contains(&status) {
            store.record_success(node_id, now_ms);
        } else {
            store.record_failure(
                node_id,
                classification.cooldown_ms,
                retry_after_ms > 0,
                classification.counted,
                jitter_unit,
                now_ms,
            );
        }
    });
    match classification.action {
        reliability::FailureAction::Rotate => 1,
        reliability::FailureAction::Stop => 2,
        reliability::FailureAction::Neutral => 0,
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

/// Stable, isolate-local dispersion for non-explicit cooldowns. A fixed unit would synchronize
/// every node recovering at the same deadline; hashing the node id and timestamp stays cheap and
/// avoids a shared RNG dependency in the wasm build.
fn cooldown_jitter_unit(node_id: &str, now_ms: u64) -> f64 {
    let mut hash = 1_469_598_103_934_665_603u64;
    for byte in node_id.bytes() {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(1_099_511_628_211);
    }
    hash ^= now_ms;
    hash = hash.wrapping_mul(1_099_511_628_211);
    (hash % 1_000) as f64 / 999.0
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

fn provider_native_qualifies(
    node: &RuntimeNode,
    desc: &RequestDescriptor,
    cfg: &GatewayConfigInput,
) -> bool {
    let builtin = ProviderWire::builtin(&node.provider);
    let profile = cfg.provider_profiles.get(&node.provider).unwrap_or(&builtin);
    match (desc.protocol, desc.surface) {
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
    }
}

fn provider_converts(node: &RuntimeNode, desc: &RequestDescriptor, cfg: &GatewayConfigInput) -> bool {
    // Anthropic wire nodes can serve OpenAI Chat, and OpenAI-compatible nodes can serve
    // non-streaming Anthropic Messages through the conversion path.
    let to_anthropic = desc.protocol == Protocol::OpenAI
        && desc.surface == Surface::ChatCompletions
        && node.provider.eq_ignore_ascii_case("anthropic");
    let to_openai = desc.protocol == Protocol::Anthropic
        && desc.surface == Surface::Messages
        && {
            let builtin = ProviderWire::builtin(&node.provider);
            let profile = cfg.provider_profiles.get(&node.provider).unwrap_or(&builtin);
            profile.supports("openai", "chat_completions")
        };
    let to_chat = desc.protocol == Protocol::OpenAI
        && desc.surface == Surface::Responses
        && {
            let builtin = ProviderWire::builtin(&node.provider);
            let profile = cfg.provider_profiles.get(&node.provider).unwrap_or(&builtin);
            profile.supports("openai", "chat_completions")
        };
    to_anthropic || to_openai || to_chat
}

fn constant_time_eq(left: &str, right: &str) -> bool {
    let left = left.as_bytes();
    let right = right.as_bytes();
    let mut diff = left.len() ^ right.len();
    let max_len = left.len().max(right.len());
    for index in 0..max_len {
        diff |= usize::from(left.get(index).copied().unwrap_or(0) ^ right.get(index).copied().unwrap_or(0));
    }
    diff == 0
}

fn access_key_for(input: &RequestInput) -> Option<AccessKeyEntry> {
    let secret = bearer_secret(input.headers.get("authorization").map(String::as_str))?;
    ACCESS_KEYS.with(|keys| {
        keys.borrow()
            .iter()
            .find(|entry| constant_time_eq(&entry.secret, secret))
            .cloned()
    })
}

fn readiness_plan() -> RoutePlan {
    let (build, total, usable, tier1, tier2) = CONFIG.with(|config| {
        config
            .borrow()
            .as_ref()
            .map(|cfg| {
                let usable = cfg
                    .nodes
                    .iter()
                    .filter(|node| {
                        !node.models.is_empty()
                            && cfg
                                .credentials
                                .get(&node.id)
                                .map(|secret| !secret.is_empty())
                                .unwrap_or(false)
                    })
                    .count();
                (
                    cfg.build_sha.clone(),
                    cfg.nodes.len(),
                    usable,
                    cfg.nodes.iter().filter(|node| node.tier == NodeTier::Tier1).count(),
                    cfg.nodes.iter().filter(|node| node.tier == NodeTier::Tier2).count(),
                )
            })
            .unwrap_or_default()
    });
    let status = if usable == 0 {
        "unconfigured"
    } else if usable < total {
        "degraded"
    } else {
        "ready"
    };
    direct_json(
        if usable == 0 { 503 } else { 200 },
        serde_json::json!({
            "build": build,
            "status": status,
            "ready": usable > 0,
            "degraded": status == "degraded",
            "nodes_total": total,
            "nodes_usable": usable,
            "single_point_of_failure": usable == 1,
            "tiers": { "tier-1": tier1, "tier-2": tier2 },
        }),
    )
}

fn models_list_plan(input: &RequestInput) -> RoutePlan {
    #[derive(Default)]
    struct ModelView {
        providers: BTreeSet<String>,
        protocols: BTreeSet<String>,
        capabilities: Option<HashMap<String, bool>>,
        visibility: Option<String>,
    }

    let now = clock::now_ms();
    let authorized = access_key_for(input);
    let data = CONFIG.with(|config| {
        let borrowed = config.borrow();
        let cfg = borrowed.as_ref()?;
        let mut views: BTreeMap<String, ModelView> = BTreeMap::new();
        for (name, model) in &cfg.models {
            let view = views.entry(name.clone()).or_default();
            view.capabilities = model.capabilities.clone();
            view.visibility = model.visibility.clone();
        }
        for node in &cfg.nodes {
            let builtin = ProviderWire::builtin(&node.provider);
            let profile = cfg
                .provider_profiles
                .get(&node.provider)
                .unwrap_or(&builtin);
            for model in node.models.keys() {
                let view = views.entry(model.clone()).or_default();
                view.providers.insert(node.provider.clone());
                for surface in &profile.surfaces {
                    view.protocols.insert(surface.clone());
                }
            }
        }
        let mut data = Vec::new();
        for (name, view) in views {
            if view.providers.is_empty() || view.visibility.as_deref() == Some("internal") {
                continue;
            }
            if let Some(key) = &authorized {
                let allowed = key.allow_all
                    || key.allowlist.iter().any(|model| model == &name);
                if !allowed {
                    continue;
                }
            }
            let capabilities = view.capabilities.unwrap_or_default();
            let capability = |name: &str, fallback: bool| {
                capabilities.get(name).copied().unwrap_or(fallback)
            };
            let providers: Vec<&String> = view.providers.iter().collect();
            data.push(serde_json::json!({
                "id": name,
                "object": "model",
                "created": 0,
                "owned_by": "ai-gateway",
                "apiBackend": if providers.len() == 1 { providers[0].as_str() } else { "mixed" },
                "api_backends": providers,
                "protocols": view.protocols,
                "supports_tools": capability("tools", false),
                "supports_reasoning": capability("reasoning", false),
                "supports_vision": capability("vision", false),
                "supports_ocr": capability("ocr", false),
                "supports_stream": capability("stream", true),
                "ui_visible": true,
            }));
        }
        Some(data)
    })
    .unwrap_or_default();
    direct_json(
        200,
        serde_json::json!({
            "object": "list",
            "data": data,
            "observed_at": iso8601_from_ms(now),
        }),
    )
}

fn iso8601_from_ms(ms: u64) -> String {
    let seconds = ms / 1_000;
    let days = (seconds / 86_400) as i64;
    let remainder = seconds % 86_400;
    let (year, month, day) = civil_from_days(days);
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z",
        year,
        month,
        day,
        remainder / 3_600,
        (remainder % 3_600) / 60,
        remainder % 60
    )
}

/// Howard Hinnant's civil-from-days algorithm for UTC timestamps.
fn civil_from_days(days_since_epoch: i64) -> (i64, u32, u32) {
    let z = days_since_epoch + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let day_of_era = z - era * 146_097;
    let year_of_era = (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let mut year = year_of_era + era * 400;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_prime = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * month_prime + 2) / 5 + 1;
    let month = month_prime + if month_prime < 10 { 3 } else { -9 };
    year += i64::from(month <= 2);
    (year, month as u32, day as u32)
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
        Route::Health => {
            let health = HealthResponse { ok: true, service: "ai-gateway", version: "0.1.0" };
            return Ok(direct_json(200, serde_json::to_value(&health).map_err(|_| ())?));
        }
        Route::Readiness => return Ok(readiness_plan()),
        Route::Models => return Ok(models_list_plan(&input)),
        Route::Other | Route::Metrics => {
            return Ok(direct_error(404, "not_found"));
        }
        _ => {}
    }

    let route_suffix = upstream_suffix(route).ok_or(())?;

    let body_text = input.body.clone().unwrap_or_else(|| "{}".to_string());
    let limits = current_limits();
    if body_text.len() > limits.max_body_bytes {
        return Ok(direct_error(413, "request_too_large"));
    }
    let body_json: Value = serde_json::from_str(&body_text).map_err(|_| ())?;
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
        let entry = access_key_for(&input);
        let catalog = if known_models.is_empty() { None } else { Some(&known_models) };
        if !key_allows_model(entry.as_ref(), &logical_model, catalog) {
            return Ok(direct_error(401, "unauthorized"));
        }
    }

    if route == Route::AnthropicCountTokens {
        let mode = CONFIG.with(|config| {
            config
                .borrow()
                .as_ref()
                .map(|cfg| cfg.count_mode.trim().to_ascii_lowercase())
                .unwrap_or_else(|| "approximate".to_string())
        });
        match mode.as_str() {
            "" | "approximate" => {}
            "disabled" => return Ok(direct_error(404, "token_count_disabled")),
            _ => return Ok(direct_error(500, "invalid_count_mode")),
        }
        if body_json.get("messages").and_then(|m| m.as_array()).is_none() {
            return Ok(direct_error(400, "invalid_request"));
        }
        return Ok(direct_json(
            200,
            serde_json::json!({
                "input_tokens": conversion::estimate_anthropic_input_tokens(&body_json),
            }),
        ));
    }

    let now = clock::now_ms();
    let selected: Vec<(RuntimeNode, String, bool)> = CONFIG.with(|c| {
        let borrowed = c.borrow();
        let cfg = borrowed.as_ref()?;
        NODE_INDEX.with(|index| {
            let index = index.borrow();
            let empty = Vec::new();
            let positions = index.by_model.get(&desc.model).unwrap_or(&empty);
            let mut candidates: Vec<(&RuntimeNode, bool)> = positions
                .iter()
                .filter_map(|&position| {
                    let node = cfg.nodes.get(position)?;
                    let is_native = provider_native_qualifies(node, &desc, cfg);
                    let eligible = is_native || provider_converts(node, &desc, cfg);
                    eligible.then_some((node, is_native))
                })
                .filter(|(node, _)| {
                    cfg.credentials
                        .get(&node.id)
                        .map(|secret| !secret.is_empty())
                        .unwrap_or(false)
                })
                .filter(|(node, _)| {
                    matches!(
                        NODE_STATES.with(|states| states.borrow().availability(&node.id, now)),
                        Availability::Available | Availability::Probe
                    )
                })
                .collect();

            candidates.sort_by(|(a, a_native), (b, b_native)| {
                candidate_rank(a, *a_native)
                    .cmp(&candidate_rank(b, *b_native))
                    .then(a.id.cmp(&b.id))
            });
            rotate_equivalent_candidates(
                &mut candidates,
                &format!("{}:{}", desc.model, route_suffix),
            );
            let mut selected = Vec::new();
            for (node, is_native) in candidates.into_iter().take(MAX_PLANNED_CANDIDATES) {
                if let Some(credential) = cfg.credentials.get(&node.id) {
                    selected.push((node.clone(), credential.clone(), is_native));
                }
            }
            Some(selected)
        })
    })
    .unwrap_or_default();

    if selected.is_empty() {
        return Ok(direct_error(503, "gateway_unavailable"));
    }

    let accept = input.headers.get("accept");
    let mut built: Vec<(CandidatePlan, String)> = Vec::new();
    let mut conversion_failed = false;
    for (node, credential, is_native) in selected {
        match build_candidate(
            &node,
            &credential,
            &desc,
            route_suffix,
            &body_json,
            &body_text,
            accept,
            !is_native,
        ) {
            Ok(candidate) => built.push(candidate),
            Err(()) => conversion_failed = true,
        }
    }
    let mut built = built.into_iter();
    let Some((primary, primary_body)) = built.next() else {
        return Ok(direct_error(
            503,
            if conversion_failed { "conversion_failed" } else { "gateway_unavailable" },
        ));
    };

    let request_id = input
        .headers
        .get("x-gateway-request-id")
        .cloned()
        .unwrap_or_else(|| format!("chatcmpl-rust-{}", REQUEST_ID_COUNTER.fetch_add(1, Ordering::Relaxed)));
    let created = input
        .headers
        .get("x-gateway-created")
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(now);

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
    let failover_budget_ms = policy.failover_budget_ms.unwrap_or(limits.failover_budget_ms) as u64;
    let headers_timeout_ms = policy.headers_timeout_ms.unwrap_or(limits.headers_timeout_ms);
    let first_event_timeout_ms = policy
        .first_event_timeout_ms
        .unwrap_or(limits.first_event_timeout_ms);
    let max_attempts = policy.max_attempts.clamp(1, 8);
    let fallback_models = RESOLVED.with(|r| {
        r.borrow()
            .as_ref()
            .map(|res| res.fallbacks.get(&desc.model).cloned().unwrap_or_default())
            .unwrap_or_default()
    });

    let mut alternates = Vec::new();
    for (mut candidate, body) in built {
        candidate.body = if body == primary_body { None } else { Some(body) };
        alternates.push(candidate);
    }

    Ok(RoutePlan::Forward {
        node_id: primary.node_id.clone(),
        tier: primary.tier,
        priority: primary.priority,
        upstream_url: primary.upstream_url,
        method: "POST".to_string(),
        headers: primary.headers,
        body: Some(primary_body),
        conversion: primary.conversion,
        model: desc.model.clone(),
        request_id,
        created,
        failover_budget_ms,
        headers_timeout_ms,
        first_event_timeout_ms,
        protocol: protocol_name(desc.protocol).to_string(),
        surface: surface_name(desc.surface).to_string(),
        max_attempts,
        fallback_models,
        alternates,
    })
}

fn protocol_name(protocol: Protocol) -> &'static str {
    match protocol {
        Protocol::OpenAI => "openai",
        Protocol::Anthropic => "anthropic",
    }
}

fn surface_name(surface: Surface) -> &'static str {
    match surface {
        Surface::ChatCompletions => "chat_completions",
        Surface::Responses => "responses",
        Surface::Messages => "messages",
        Surface::CountTokens => "count_tokens",
        Surface::ImagesGenerations => "images_generations",
    }
}

fn tier_rank(tier: NodeTier) -> u8 {
    match tier {
        NodeTier::Tier1 => 1,
        NodeTier::Tier2 => 2,
    }
}

fn build_candidate(
    node: &RuntimeNode,
    credential: &str,
    desc: &RequestDescriptor,
    route_suffix: &'static str,
    body_json: &Value,
    original_body: &str,
    accept: Option<&String>,
    is_conversion_candidate: bool,
) -> Result<(CandidatePlan, String), ()> {
    let physical = node
        .models
        .get(&desc.model)
        .map(String::as_str)
        .unwrap_or(desc.model.as_str());
    let needs_rewrite = physical != desc.model;
    let needs_conversion = desc.protocol == Protocol::OpenAI
        && desc.surface == Surface::ChatCompletions
        && node.provider.eq_ignore_ascii_case("anthropic");
    let needs_openai_conversion = is_conversion_candidate
        && desc.protocol == Protocol::Anthropic
        && desc.surface == Surface::Messages;
    let needs_responses_conversion = is_conversion_candidate
        && desc.protocol == Protocol::OpenAI
        && desc.surface == Surface::Responses;

    let mut suffix = route_suffix;
    let mut conversion = None;
    let body_override = if needs_responses_conversion {
        let mut converted = body_json.clone();
        converted["model"] = Value::String(physical.to_string());
        conversion::responses_to_chat_request(&mut converted).map_err(|_| ())?;
        suffix = "/chat/completions";
        conversion = Some("responses_to_chat".to_string());
        Some(converted.to_string())
    } else if needs_openai_conversion {
        let mut converted = body_json.clone();
        converted["model"] = Value::String(physical.to_string());
        conversion::anthropic_messages_to_openai_chat_request(&mut converted).map_err(|_| ())?;
        suffix = "/chat/completions";
        conversion = Some("anthropic_to_openai".to_string());
        Some(converted.to_string())
    } else if needs_conversion {
        let mut converted = body_json.clone();
        converted["model"] = Value::String(physical.to_string());
        conversion::openai_to_anthropic_request(&mut converted).map_err(|_| ())?;
        suffix = "/messages";
        conversion = Some("openai_to_anthropic".to_string());
        Some(converted.to_string())
    } else if needs_rewrite {
        let mut rewritten = body_json.clone();
        rewritten["model"] = Value::String(physical.to_string());
        Some(rewritten.to_string())
    } else {
        None
    };
    let effective_body = body_override.clone().unwrap_or_else(|| original_body.to_string());

    let mut headers = HashMap::new();
    headers.insert("content-type".to_string(), "application/json".to_string());
    if let Some(accept) = accept {
        headers.insert("accept".to_string(), accept.clone());
    }
    if node.provider.eq_ignore_ascii_case("anthropic") {
        headers.insert("x-api-key".to_string(), credential.to_string());
        headers.insert("anthropic-version".to_string(), "2023-06-01".to_string());
    } else {
        headers.insert("authorization".to_string(), format!("Bearer {}", credential));
    }

    let upstream_url = format!("{}{}", node.base_url.trim_end_matches('/'), suffix);
    Ok((
        CandidatePlan {
            node_id: node.id.clone(),
            tier: tier_rank(node.tier),
            priority: node.priority,
            upstream_url,
            headers,
            body: body_override,
            conversion,
        },
        effective_body,
    ))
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

    fn reset_runtime_state() {
        NODE_STATES.with(|states| *states.borrow_mut() = Default::default());
        LAST_ROUTE_JSON.with(|cache| *cache.borrow_mut() = None);
        ROUTE_CURSOR.with(|cursor| cursor.borrow_mut().clear());
    }

    fn install_config(nodes: Vec<RuntimeNode>, credentials: HashMap<String, String>) {
        reset_runtime_state();
        let json = serde_json::to_vec(&serde_json::json!({
            "nodes": nodes,
            "credentials": credentials,
            "policies": {},
            "models": {},
        }))
        .unwrap();
        assert!(gateway_init(json.as_ptr(), json.len()));
    }

    fn install_config_with_limits(
        nodes: Vec<RuntimeNode>,
        credentials: HashMap<String, String>,
        limits: Value,
    ) {
        reset_runtime_state();
        let json = serde_json::to_vec(&serde_json::json!({
            "nodes": nodes,
            "credentials": credentials,
            "policies": {},
            "models": {},
            "limits": limits,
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
        reset_runtime_state();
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
        reset_runtime_state();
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
        install_config_with_limits(vec![], HashMap::new(), serde_json::json!({ "max_body_bytes": 4_096 }));
        assert_eq!(gateway_max_body_bytes(), 4_096);
    }

    #[test]
    fn test_limits_are_clamped_to_central_bounds() {
        install_config_with_limits(
            vec![],
            HashMap::new(),
            serde_json::json!({
                "headers_timeout_ms": 1,
                "failover_budget_ms": 1,
                "max_body_bytes": 1,
                "rate_limit_cooldown_ms": 1,
                "auth_fail_cooldown_ms": 1
            }),
        );
        let limits = current_limits();
        assert_eq!(limits.headers_timeout_ms, 5_000);
        assert_eq!(limits.failover_budget_ms, 1_000);
        assert_eq!(limits.max_body_bytes, 1_024);
        assert_eq!(limits.rate_limit_cooldown_ms, 1_000);
        assert_eq!(limits.auth_fail_cooldown_ms, 60_000);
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
    fn test_iso8601_timestamp() {
        assert_eq!(iso8601_from_ms(0), "1970-01-01T00:00:00Z");
        assert_eq!(iso8601_from_ms(1_700_000_000_000), "2023-11-14T22:13:20Z");
    }

    #[test]
    fn test_readiness_reports_unconfigured_and_ready() {
        let empty = serde_json::to_vec(&serde_json::json!({ "build_sha": "build-empty" })).unwrap();
        assert!(gateway_init(empty.as_ptr(), empty.len()));
        match route_for("GET", "/health/ready", None) {
            RoutePlan::Direct { status, body, .. } => {
                assert_eq!(status, 503);
                let parsed: Value = serde_json::from_str(&body).unwrap();
                assert_eq!(parsed["build"], "build-empty");
                assert_eq!(parsed["status"], "unconfigured");
                assert_eq!(parsed["ready"], false);
            }
            _ => panic!("expected direct readiness response"),
        }

        let configured = serde_json::to_vec(&serde_json::json!({
            "build_sha": "build-ready",
            "nodes": [make_node("n1", NodeTier::Tier1, "openai", "https://n1.example/v1", "m", "m")],
            "credentials": { "n1": "k" },
        }))
        .unwrap();
        assert!(gateway_init(configured.as_ptr(), configured.len()));
        match route_for("GET", "/health/ready", None) {
            RoutePlan::Direct { status, body, .. } => {
                assert_eq!(status, 200);
                let parsed: Value = serde_json::from_str(&body).unwrap();
                assert_eq!(parsed["build"], "build-ready");
                assert_eq!(parsed["status"], "ready");
                assert_eq!(parsed["ready"], true);
                assert_eq!(parsed["nodes_usable"], 1);
                assert_eq!(parsed["single_point_of_failure"], true);
            }
            _ => panic!("expected direct readiness response"),
        }
    }

    #[test]
    fn test_models_list_respects_visibility_and_access_key_allowlist() {
        reset_runtime_state();
        let config = serde_json::to_vec(&serde_json::json!({
            "nodes": [
                make_node("a1", NodeTier::Tier1, "anthropic", "https://a.example/v1", "claude-x", "claude-x"),
                make_node("o1", NodeTier::Tier1, "openai", "https://o.example/v1", "gpt-x", "gpt-x"),
                make_node("i1", NodeTier::Tier1, "openai", "https://i.example/v1", "internal-x", "internal-x"),
            ],
            "credentials": { "a1": "k", "o1": "k", "i1": "k" },
            "models": {
                "claude-x": { "capabilities": { "tools": true } },
                "gpt-x": { "capabilities": { "vision": true } },
                "internal-x": { "visibility": "internal" },
            },
            "access_keys": [{
                "group": "AIR",
                "secret": "air-key",
                "allow_all": false,
                "allowlist": ["claude-x"],
            }],
        }))
        .unwrap();
        assert!(gateway_init(config.as_ptr(), config.len()));

        let request = |authorization: Option<&str>| RequestInput {
            method: "GET".to_string(),
            pathname: "/v1/models".to_string(),
            headers: authorization
                .map(|value| HashMap::from([("authorization".to_string(), value.to_string())]))
                .unwrap_or_default(),
            body: None,
        };

        let anonymous = serde_json::to_vec(&request(None)).unwrap();
        reset_route_cache();
        let parsed = match build_route_plan(anonymous.as_ptr(), anonymous.len()).unwrap() {
            RoutePlan::Direct { status, body, .. } => {
                assert_eq!(status, 200);
                serde_json::from_str::<Value>(&body).unwrap()
            }
            _ => panic!("expected models list"),
        };
        let ids: Vec<&str> = parsed["data"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|entry| entry["id"].as_str())
            .collect();
        assert_eq!(ids, vec!["claude-x", "gpt-x"]);
        assert_eq!(parsed["data"][0]["supports_tools"], true);
        assert_eq!(parsed["data"][1]["supports_vision"], true);

        let authorized = serde_json::to_vec(&request(Some("Bearer air-key"))).unwrap();
        reset_route_cache();
        let parsed = match build_route_plan(authorized.as_ptr(), authorized.len()).unwrap() {
            RoutePlan::Direct { body, .. } => serde_json::from_str::<Value>(&body).unwrap(),
            _ => panic!("expected models list"),
        };
        let ids: Vec<&str> = parsed["data"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|entry| entry["id"].as_str())
            .collect();
        assert_eq!(ids, vec!["claude-x"]);
        assert_eq!(parsed["object"], "list");
        assert!(parsed["observed_at"].as_str().unwrap().ends_with('Z'));
    }

    #[test]
    fn test_access_key_comparison_is_length_independent() {
        assert!(constant_time_eq("same", "same"));
        assert!(!constant_time_eq("same", "same-longer"));
        assert!(!constant_time_eq("same", "diff"));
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
    fn test_anthropic_messages_to_openai_conversion_plan() {
        install_config(
            vec![make_node("o1", NodeTier::Tier1, "openai", "https://openai.example/v1", "claude-x", "physical-x")],
            HashMap::from([("o1".to_string(), "sk-test".to_string())]),
        );
        let plan = route_for(
            "POST",
            "/v1/messages",
            Some(r#"{"model":"claude-x","max_tokens":16,"messages":[{"role":"user","content":"hi"}]}"#),
        );
        match plan {
            RoutePlan::Forward { upstream_url, headers, conversion, body, .. } => {
                assert_eq!(upstream_url, "https://openai.example/v1/chat/completions");
                assert_eq!(headers.get("authorization").unwrap(), "Bearer sk-test");
                assert_eq!(conversion, Some("anthropic_to_openai".to_string()));
                let parsed: Value = serde_json::from_str(&body.unwrap()).unwrap();
                assert_eq!(parsed["model"], "physical-x");
                assert_eq!(parsed["messages"][0]["content"], "hi");
            }
            _ => panic!("expected forward plan"),
        }
    }

    #[test]
    fn test_anthropic_stream_conversion_specific_model() {
        install_config(
            vec![make_node("n6", NodeTier::Tier1, "openai", "https://n6.example/v1", "stream-cross", "stream-cross")],
            HashMap::from([("n6".to_string(), "k6".to_string())]),
        );
        match route_for(
            "POST",
            "/v1/messages",
            Some(r#"{"model":"stream-cross","max_tokens":16,"stream":true,"messages":[{"role":"user","content":"hi"}]}"#),
        ) {
            RoutePlan::Forward { conversion, body, .. } => {
                assert_eq!(conversion, Some("anthropic_to_openai".to_string()));
                let parsed: Value = serde_json::from_str(&body.unwrap()).unwrap();
                assert_eq!(parsed["stream"], true);
            }
            _ => panic!("expected stream conversion plan"),
        }
    }

    #[test]
    fn test_anthropic_stream_conversion_plan() {
        install_config(
            vec![make_node("o1", NodeTier::Tier1, "openai", "https://openai.example/v1", "m", "m")],
            HashMap::from([("o1".to_string(), "k".to_string())]),
        );
        match route_for(
            "POST",
            "/v1/messages",
            Some(r#"{"model":"m","max_tokens":16,"stream":true,"messages":[{"role":"user","content":"hi"}]}"#),
        ) {
            RoutePlan::Forward { conversion, body, .. } => {
                assert_eq!(conversion, Some("anthropic_to_openai".to_string()));
                let parsed: Value = serde_json::from_str(&body.unwrap()).unwrap();
                assert_eq!(parsed["stream"], true);
            }
            _ => panic!("expected stream conversion plan"),
        }
    }

    #[test]
    fn test_native_anthropic_precedes_openai_conversion() {
        install_config(
            vec![
                make_node("a-anthropic", NodeTier::Tier1, "anthropic", "https://a.example/v1", "m", "m"),
                make_node("z-openai", NodeTier::Tier1, "openai", "https://z.example/v1", "m", "m"),
            ],
            HashMap::from([
                ("a-anthropic".to_string(), "ka".to_string()),
                ("z-openai".to_string(), "kz".to_string()),
            ]),
        );
        match route_for(
            "POST",
            "/v1/messages",
            Some(r#"{"model":"m","max_tokens":16,"messages":[{"role":"user","content":"hi"}]}"#),
        ) {
            RoutePlan::Forward { node_id, alternates, .. } => {
                assert_eq!(node_id, "a-anthropic");
                assert_eq!(alternates[0].node_id, "z-openai");
                assert_eq!(alternates[0].conversion.as_deref(), Some("anthropic_to_openai"));
            }
            _ => panic!("expected forward plan"),
        }
    }

    #[test]
    fn test_responses_to_chat_conversion_plan() {
        install_config(
            vec![make_node("g1", NodeTier::Tier1, "generic", "https://generic.example/v1", "m", "physical")],
            HashMap::from([("g1".to_string(), "sk-test".to_string())]),
        );
        match route_for(
            "POST",
            "/v1/responses",
            Some(r#"{"model":"m","input":"hi","max_output_tokens":32}"#),
        ) {
            RoutePlan::Forward { upstream_url, headers, conversion, body, .. } => {
                assert_eq!(upstream_url, "https://generic.example/v1/chat/completions");
                assert_eq!(headers.get("authorization").unwrap(), "Bearer sk-test");
                assert_eq!(conversion, Some("responses_to_chat".to_string()));
                let parsed: Value = serde_json::from_str(&body.unwrap()).unwrap();
                assert_eq!(parsed["messages"][0]["content"], "hi");
                assert_eq!(parsed["max_tokens"], 32);
            }
            _ => panic!("expected forward plan"),
        }
    }

    #[test]
    fn test_responses_stream_conversion_plan() {
        install_config(
            vec![make_node("g1", NodeTier::Tier1, "generic", "https://generic.example/v1", "m", "m")],
            HashMap::from([("g1".to_string(), "k".to_string())]),
        );
        match route_for(
            "POST",
            "/v1/responses",
            Some(r#"{"model":"m","input":"hi","stream":true}"#),
        ) {
            RoutePlan::Forward { conversion, body, .. } => {
                assert_eq!(conversion, Some("responses_to_chat".to_string()));
                let parsed: Value = serde_json::from_str(&body.unwrap()).unwrap();
                assert_eq!(parsed["stream"], true);
            }
            _ => panic!("expected stream conversion plan"),
        }
    }

    #[test]
    fn test_native_responses_precedes_chat_conversion() {
        install_config(
            vec![
                make_node("a-generic", NodeTier::Tier1, "generic", "https://a.example/v1", "m", "m"),
                make_node("z-openai", NodeTier::Tier1, "openai", "https://z.example/v1", "m", "m"),
            ],
            HashMap::from([
                ("a-generic".to_string(), "kg".to_string()),
                ("z-openai".to_string(), "ko".to_string()),
            ]),
        );
        match route_for(
            "POST",
            "/v1/responses",
            Some(r#"{"model":"m","input":"hi"}"#),
        ) {
            RoutePlan::Forward { node_id, alternates, .. } => {
                assert_eq!(node_id, "z-openai");
                assert_eq!(alternates[0].node_id, "a-generic");
                assert_eq!(alternates[0].conversion.as_deref(), Some("responses_to_chat"));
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
    fn test_route_plan_exposes_alternate_candidates_in_tier_order() {
        install_config(
            vec![
                make_node("t2", NodeTier::Tier2, "openai", "https://t2.example/v1", "m", "p2"),
                make_node("t1b", NodeTier::Tier1, "openai", "https://t1b.example/v1", "m", "p1b"),
                make_node("t1a", NodeTier::Tier1, "openai", "https://t1a.example/v1", "m", "p1a"),
            ],
            HashMap::from([
                ("t1a".to_string(), "k".to_string()),
                ("t1b".to_string(), "k".to_string()),
                ("t2".to_string(), "k".to_string()),
            ]),
        );
        match route_for("POST", "/v1/chat/completions", Some(r#"{"model":"m","messages":[]}"#)) {
            RoutePlan::Forward { node_id, alternates, .. } => {
                assert_eq!(node_id, "t1a");
                let ids: Vec<&str> = alternates.iter().map(|c| c.node_id.as_str()).collect();
                assert_eq!(ids, vec!["t1b", "t2"]);
            }
            _ => panic!("expected forward plan"),
        }
    }

    #[test]
    fn test_native_candidates_precede_conversion_candidates() {
        install_config(
            vec![
                make_node("a-anthropic", NodeTier::Tier1, "anthropic", "https://a.example/v1", "m", "p"),
                make_node("z-openai", NodeTier::Tier1, "openai", "https://z.example/v1", "m", "p"),
            ],
            HashMap::from([
                ("a-anthropic".to_string(), "ka".to_string()),
                ("z-openai".to_string(), "kz".to_string()),
            ]),
        );
        match route_for("POST", "/v1/chat/completions", Some(r#"{"model":"m","messages":[]}"#)) {
            RoutePlan::Forward { node_id, alternates, .. } => {
                assert_eq!(node_id, "z-openai");
                assert_eq!(alternates[0].node_id, "a-anthropic");
                assert_eq!(alternates[0].conversion.as_deref(), Some("openai_to_anthropic"));
            }
            _ => panic!("expected forward plan"),
        }
    }

    #[test]
    fn test_round_robin_rotates_equivalent_candidates() {
        install_config(
            vec![
                make_node("n1", NodeTier::Tier1, "openai", "https://n1.example/v1", "m", "p"),
                make_node("n2", NodeTier::Tier1, "openai", "https://n2.example/v1", "m", "p"),
            ],
            HashMap::from([
                ("n1".to_string(), "k".to_string()),
                ("n2".to_string(), "k".to_string()),
            ]),
        );
        let mut selected = Vec::new();
        for _ in 0..3 {
            match route_for("POST", "/v1/chat/completions", Some(r#"{"model":"m","messages":[]}"#)) {
                RoutePlan::Forward { node_id, .. } => selected.push(node_id),
                _ => panic!("expected forward plan"),
            }
        }
        assert_eq!(selected, vec!["n1", "n2", "n1"]);
    }

    #[test]
    fn test_round_robin_keeps_lower_tier_after_equivalent_group() {
        install_config(
            vec![
                make_node("t2", NodeTier::Tier2, "openai", "https://t2.example/v1", "m", "p"),
                make_node("t1a", NodeTier::Tier1, "openai", "https://t1a.example/v1", "m", "p"),
                make_node("t1b", NodeTier::Tier1, "openai", "https://t1b.example/v1", "m", "p"),
            ],
            HashMap::from([
                ("t1a".to_string(), "k".to_string()),
                ("t1b".to_string(), "k".to_string()),
                ("t2".to_string(), "k".to_string()),
            ]),
        );
        for _ in 0..4 {
            match route_for("POST", "/v1/chat/completions", Some(r#"{"model":"m","messages":[]}"#)) {
                RoutePlan::Forward { node_id, alternates, .. } => {
                    assert!(node_id.starts_with("t1"));
                    assert!(alternates[0].node_id.starts_with("t1"));
                    assert_eq!(alternates[1].node_id, "t2");
                }
                _ => panic!("expected forward plan"),
            }
        }
    }

    #[test]
    fn test_alternate_candidate_rewrites_its_own_physical_model() {
        install_config(
            vec![
                make_node("n1", NodeTier::Tier1, "openai", "https://n1.example/v1", "m", "physical-1"),
                make_node("n2", NodeTier::Tier1, "openai", "https://n2.example/v1", "m", "physical-2"),
            ],
            HashMap::from([
                ("n1".to_string(), "k".to_string()),
                ("n2".to_string(), "k".to_string()),
            ]),
        );
        match route_for("POST", "/v1/chat/completions", Some(r#"{"model":"m","messages":[]}"#)) {
            RoutePlan::Forward { node_id, body, alternates, .. } => {
                assert_eq!(node_id, "n1");
                assert!(body.unwrap().contains("physical-1"));
                assert_eq!(alternates.len(), 1);
                let alternate_body = alternates[0].body.as_ref().unwrap();
                assert!(alternate_body.contains("physical-2"));
            }
            _ => panic!("expected forward plan"),
        }
    }

    #[test]
    fn test_identity_candidate_does_not_duplicate_request_body() {
        install_config(
            vec![
                make_node("n1", NodeTier::Tier1, "openai", "https://n1.example/v1", "m", "m"),
                make_node("n2", NodeTier::Tier1, "openai", "https://n2.example/v1", "m", "m"),
            ],
            HashMap::from([
                ("n1".to_string(), "k".to_string()),
                ("n2".to_string(), "k".to_string()),
            ]),
        );
        match route_for("POST", "/v1/chat/completions", Some(r#"{"model":"m","messages":[]}"#)) {
            RoutePlan::Forward { body, alternates, .. } => {
                assert!(body.is_some());
                assert_eq!(alternates.len(), 1);
                assert!(alternates[0].body.is_none());
            }
            _ => panic!("expected forward plan"),
        }
    }

    #[test]
    fn test_node_status_feedback_cools_failed_candidate() {
        install_config(
            vec![
                make_node("n1", NodeTier::Tier1, "openai", "https://n1.example/v1", "m", "p"),
                make_node("n2", NodeTier::Tier1, "openai", "https://n2.example/v1", "m", "p"),
            ],
            HashMap::from([
                ("n1".to_string(), "k".to_string()),
                ("n2".to_string(), "k".to_string()),
            ]),
        );
        let node = b"n1";
        reset_route_cache();
        let action = gateway_record_node_status(
            node.as_ptr(),
            node.len(),
            429,
            60_000,
            clock::now_ms(),
        );
        assert_eq!(action, 1);
        match route_for("POST", "/v1/chat/completions", Some(r#"{"model":"m","messages":[]}"#)) {
            RoutePlan::Forward { node_id, .. } => assert_eq!(node_id, "n2"),
            _ => panic!("expected forward plan"),
        }
    }

    #[test]
    fn test_node_status_action_codes() {
        install_config(vec![], HashMap::new());
        let node = b"action-node";
        assert_eq!(
            gateway_record_node_status(node.as_ptr(), node.len(), 200, 0, clock::now_ms()),
            0
        );
        assert_eq!(
            gateway_record_node_status(node.as_ptr(), node.len(), 429, 0, clock::now_ms()),
            1
        );
        assert_eq!(
            gateway_record_node_status(node.as_ptr(), node.len(), 400, 0, clock::now_ms()),
            2
        );
    }

    #[test]
    fn test_headers_timeout_falls_back_to_limits() {
        install_config_with_limits(
            vec![make_node("n1", NodeTier::Tier1, "openai", "https://api.openai.com/v1", "m", "p")],
            HashMap::from([("n1".to_string(), "k".to_string())]),
            serde_json::json!({ "headers_timeout_ms": 12_345 }),
        );
        match route_for("POST", "/v1/chat/completions", Some(r#"{"model":"m","messages":[]}"#)) {
            RoutePlan::Forward {
                headers_timeout_ms,
                first_event_timeout_ms,
                protocol,
                surface,
                ..
            } => {
                assert_eq!(headers_timeout_ms, 12_345);
                assert_eq!(first_event_timeout_ms, 30_000);
                assert_eq!(protocol, "openai");
                assert_eq!(surface, "chat_completions");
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
    fn test_count_tokens_returns_local_estimate() {
        install_config(vec![], HashMap::new());
        match route_for(
            "POST",
            "/v1/messages/count_tokens",
            Some(r#"{"model":"m","messages":[{"role":"user","content":"hello"}]}"#),
        ) {
            RoutePlan::Direct { status, body, .. } => {
                assert_eq!(status, 200);
                let parsed: Value = serde_json::from_str(&body).unwrap();
                assert!(parsed["input_tokens"].as_u64().unwrap_or(0) >= 1);
            }
            _ => panic!("expected local count response"),
        }

        match route_for(
            "POST",
            "/v1/messages/count_tokens",
            Some(r#"{"model":"m"}"#),
        ) {
            RoutePlan::Direct { status, .. } => assert_eq!(status, 400),
            _ => panic!("expected validation failure"),
        }
    }

    #[test]
    fn test_count_tokens_can_be_disabled() {
        reset_runtime_state();
        let config = serde_json::to_vec(&serde_json::json!({
            "count_mode": "disabled",
        }))
        .unwrap();
        assert!(gateway_init(config.as_ptr(), config.len()));
        match route_for(
            "POST",
            "/v1/messages/count_tokens",
            Some(r#"{"model":"m","messages":[]}"#),
        ) {
            RoutePlan::Direct { status, body, .. } => {
                assert_eq!(status, 404);
                assert!(body.contains("token_count_disabled"));
            }
            _ => panic!("expected disabled response"),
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
        install_config_with_limits(
            vec![make_node("n1", NodeTier::Tier1, "openai", "https://api.openai.com/v1", "m", "p")],
            HashMap::from([("n1".to_string(), "k".to_string())]),
            serde_json::json!({ "max_body_bytes": 1_024 }),
        );
        let body = format!(r#"{{"model":"m","messages":[],"pad":"{}"}}"#, "x".repeat(1_024));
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
        install_config_with_limits(
            vec![make_node("n1", NodeTier::Tier1, "openai", "https://api.openai.com/v1", "m", "p")],
            HashMap::from([("n1".to_string(), "k".to_string())]),
            serde_json::json!({ "max_body_bytes": 1_024 }),
        );
        let pad = "é".repeat(600);
        assert!(pad.chars().count() < 1_024);
        assert!(pad.len() > 1_024);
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

use crate::conversion::{AnthropicSseToOpenAiChat, OpenAiChatSseToAnthropic, OpenAiChatSseToResponses};
use std::sync::atomic::AtomicU32;

thread_local! {
    static STREAMS: RefCell<HashMap<u32, AnthropicSseToOpenAiChat>> = RefCell::new(HashMap::new());
    static ANTHROPIC_STREAMS: RefCell<HashMap<u32, OpenAiChatSseToAnthropic>> = RefCell::new(HashMap::new());
    static RESPONSES_STREAMS: RefCell<HashMap<u32, OpenAiChatSseToResponses>> = RefCell::new(HashMap::new());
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
pub extern "C" fn gateway_stream_anthropic_new(init_ptr: *const u8, init_len: usize) -> u32 {
    let slice = unsafe {
        if init_ptr.is_null() || init_len == 0 {
            return 0;
        }
        std::slice::from_raw_parts(init_ptr, init_len)
    };
    let init: StreamInit = match serde_json::from_slice(slice) {
        Ok(value) => value,
        Err(_) => return 0,
    };
    let converter = OpenAiChatSseToAnthropic::new(init.model, init.request_id);
    let id = STREAM_ID_COUNTER.fetch_add(1, Ordering::Relaxed);
    ANTHROPIC_STREAMS.with(|streams| {
        streams.borrow_mut().insert(id, converter);
    });
    id
}

#[no_mangle]
pub extern "C" fn gateway_stream_anthropic_feed(
    id: u32,
    chunk_ptr: *const u8,
    chunk_len: usize,
) -> u64 {
    let chunk = unsafe {
        if chunk_ptr.is_null() || chunk_len == 0 {
            &[][..]
        } else {
            std::slice::from_raw_parts(chunk_ptr, chunk_len)
        }
    };
    ANTHROPIC_STREAMS.with(|streams| {
        let mut streams = streams.borrow_mut();
        match streams.get_mut(&id) {
            Some(converter) => write_output(converter.feed(chunk)),
            None => 0,
        }
    })
}

#[no_mangle]
pub extern "C" fn gateway_stream_anthropic_close(id: u32) -> u64 {
    ANTHROPIC_STREAMS.with(|streams| {
        let mut streams = streams.borrow_mut();
        match streams.remove(&id) {
            Some(mut converter) => write_output(converter.close()),
            None => 0,
        }
    })
}

#[no_mangle]
pub extern "C" fn gateway_stream_responses_new(init_ptr: *const u8, init_len: usize) -> u32 {
    let slice = unsafe {
        if init_ptr.is_null() || init_len == 0 {
            return 0;
        }
        std::slice::from_raw_parts(init_ptr, init_len)
    };
    let init: StreamInit = match serde_json::from_slice(slice) {
        Ok(value) => value,
        Err(_) => return 0,
    };
    let converter = OpenAiChatSseToResponses::new(init.model, init.request_id, init.created);
    let id = STREAM_ID_COUNTER.fetch_add(1, Ordering::Relaxed);
    RESPONSES_STREAMS.with(|streams| {
        streams.borrow_mut().insert(id, converter);
    });
    id
}

#[no_mangle]
pub extern "C" fn gateway_stream_responses_feed(
    id: u32,
    chunk_ptr: *const u8,
    chunk_len: usize,
) -> u64 {
    let chunk = unsafe {
        if chunk_ptr.is_null() || chunk_len == 0 {
            &[][..]
        } else {
            std::slice::from_raw_parts(chunk_ptr, chunk_len)
        }
    };
    RESPONSES_STREAMS.with(|streams| {
        let mut streams = streams.borrow_mut();
        match streams.get_mut(&id) {
            Some(converter) => write_output(converter.feed(chunk)),
            None => 0,
        }
    })
}

#[no_mangle]
pub extern "C" fn gateway_stream_responses_close(id: u32) -> u64 {
    RESPONSES_STREAMS.with(|streams| {
        let mut streams = streams.borrow_mut();
        match streams.remove(&id) {
            Some(mut converter) => write_output(converter.close()),
            None => 0,
        }
    })
}

#[no_mangle]
pub extern "C" fn gateway_convert_openai_anthropic(input_ptr: *const u8, input_len: usize) -> u64 {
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
    let converted =
        conversion::openai_chat_response_to_anthropic(&input.body, &input.model, &input.request_id);
    match serde_json::to_vec(&converted) {
        Ok(bytes) => write_output(bytes),
        Err(_) => 0,
    }
}

#[no_mangle]
pub extern "C" fn gateway_convert_chat_responses(input_ptr: *const u8, input_len: usize) -> u64 {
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
    let converted = conversion::chat_response_to_responses(
        &input.body,
        &input.model,
        &input.request_id,
        input.created,
    );
    match serde_json::to_vec(&converted) {
        Ok(bytes) => write_output(bytes),
        Err(_) => 0,
    }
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
    fn test_anthropic_stream_export_roundtrip() {
        let init = serde_json::json!({
            "model": "m",
            "request_id": "req-1",
            "created": 1,
        });
        let init_bytes = serde_json::to_vec(&init).unwrap();
        let id = gateway_stream_anthropic_new(init_bytes.as_ptr(), init_bytes.len());
        assert!(id > 0);
        let chunk = b"data: {\"choices\":[{\"delta\":{\"content\":\"hey\"}}]}\n\ndata: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n";
        let ptr = gateway_stream_anthropic_feed(id, chunk.as_ptr(), chunk.len());
        let out = String::from_utf8(read_output(ptr)).unwrap();
        assert!(out.contains("message_start"));
        assert!(out.contains("\"text\":\"hey\""));
        assert!(out.contains("message_stop"));
        let ptr = gateway_stream_anthropic_close(id);
        let out = String::from_utf8(read_output(ptr)).unwrap();
        assert!(!out.contains("[DONE]"));
    }

    #[test]
    fn test_responses_stream_export_roundtrip() {
        let init = serde_json::json!({
            "model": "m",
            "request_id": "resp-1",
            "created": 1_700_000_000_000u64,
        });
        let init_bytes = serde_json::to_vec(&init).unwrap();
        let id = gateway_stream_responses_new(init_bytes.as_ptr(), init_bytes.len());
        assert!(id > 0);
        let chunk = b"data: {\"choices\":[{\"delta\":{\"content\":\"hey\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n";
        let ptr = gateway_stream_responses_feed(id, chunk.as_ptr(), chunk.len());
        let out = String::from_utf8(read_output(ptr)).unwrap();
        assert!(out.contains("response.created"));
        assert!(out.contains("response.output_text.delta"));
        assert!(out.contains("response.completed"));
        let ptr = gateway_stream_responses_close(id);
        assert_eq!(gateway_output_len(), 0);
        let _ = ptr;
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