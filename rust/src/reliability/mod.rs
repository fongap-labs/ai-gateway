use crate::config::Limits;
use serde::{Deserialize, Serialize};

#[path = "reliability-retry-budget.rs"]
pub mod retry;
#[path = "reliability-node-state.rs"]
pub mod node_state;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FailureKind {
    RateLimit,
    Auth,
    Client,
    ModelMissing,
    EndpointNotFound,
    Server,
    Network,
    HeadersTimeout,
    FirstEventTimeout,
    ClientAbort,
    RateLimitGlobal,
    InvalidBaseUrl,
    StreamInterrupted,
    NonJsonBody,
    Empty200,
    CancelledAfterPeerCommit,
    Unknown,
}

impl FailureKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::RateLimit => "rate_limit",
            Self::Auth => "auth",
            Self::Client => "client",
            Self::ModelMissing => "model_missing",
            Self::EndpointNotFound => "endpoint_not_found",
            Self::Server => "server",
            Self::Network => "network",
            Self::HeadersTimeout => "headers_timeout",
            Self::FirstEventTimeout => "first_event_timeout",
            Self::ClientAbort => "client_abort",
            Self::RateLimitGlobal => "rate_limit_global",
            Self::InvalidBaseUrl => "invalid_base_url",
            Self::StreamInterrupted => "stream_interrupted",
            Self::NonJsonBody => "upstream_200_non_json_body",
            Self::Empty200 => "upstream_200_no_meaningful_output",
            Self::CancelledAfterPeerCommit => "cancelled_after_peer_commit",
            Self::Unknown => "unknown",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FailureAction {
    Rotate,
    Stop,
    Neutral,
}

impl FailureAction {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Rotate => "rotate",
            Self::Stop => "stop",
            Self::Neutral => "neutral",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FailureClassification {
    pub kind: FailureKind,
    pub action: FailureAction,
    pub cooldown_ms: u32,
    pub counted: bool,
}

impl FailureClassification {
    fn new(kind: FailureKind, action: FailureAction, cooldown_ms: u32, is_counted: bool) -> Self {
        Self { kind, action, cooldown_ms, counted: is_counted }
    }
}

/// Status-driven classification mirroring the production failure contract.
/// Body-driven hints are resolved by the Worker glue before calling this function.
pub fn classify_status_with_limits(status: u16, retry_after_ms: u32, limits: &Limits) -> FailureClassification {
    match status {
        401 | 403 => FailureClassification::new(FailureKind::Auth, FailureAction::Stop, limits.auth_fail_cooldown_ms, false),
        404 => FailureClassification::new(FailureKind::EndpointNotFound, FailureAction::Stop, 0, false),
        408 => FailureClassification::new(FailureKind::HeadersTimeout, FailureAction::Rotate, limits.rate_limit_cooldown_ms, true),
        409 | 410 | 415 | 422 => {
            FailureClassification::new(FailureKind::Client, FailureAction::Stop, 0, false)
        }
        413 => FailureClassification::new(FailureKind::Client, FailureAction::Stop, 0, false),
        429 => {
            let cooldown = if retry_after_ms == 0 { limits.rate_limit_cooldown_ms } else { retry_after_ms };
            FailureClassification::new(FailureKind::RateLimit, FailureAction::Rotate, cooldown, false)
        }
        500..=599 => FailureClassification::new(FailureKind::Server, FailureAction::Rotate, limits.rate_limit_cooldown_ms, true),
        400..=499 => FailureClassification::new(FailureKind::Client, FailureAction::Stop, 0, false),
        200..=299 => FailureClassification::new(FailureKind::Unknown, FailureAction::Neutral, 0, false),
        _ => FailureClassification::new(FailureKind::Unknown, FailureAction::Neutral, 0, false),
    }
}

pub fn classify_status(status: u16, retry_after_ms: u32) -> FailureClassification {
    classify_status_with_limits(status, retry_after_ms, &Limits::default())
}

pub fn classify_with_limits(status: u16, retry_after_ms: u32, limits: &Limits) -> ClassifiedFailure {
    let classification = classify_status_with_limits(status, retry_after_ms, limits);
    let flags = domain_flags(classification.kind, status);
    ClassifiedFailure {
        classification,
        credential_wide: flags.0,
        model_fallback_credential_wide: flags.1,
        provider_wide: flags.2,
    }
}

pub fn classify(status: u16, retry_after_ms: u32) -> ClassifiedFailure {
    classify_with_limits(status, retry_after_ms, &Limits::default())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClassifiedFailure {
    pub classification: FailureClassification,
    pub credential_wide: bool,
    pub model_fallback_credential_wide: bool,
    pub provider_wide: bool,
}

pub fn retry_schedule(max_attempts: u32, classification: &FailureClassification) -> u32 {
    if classification.action != FailureAction::Rotate {
        return 1;
    }
    max_attempts.max(1)
}

pub fn domain_flags(kind: FailureKind, status: u16) -> (bool, bool, bool) {
    let credential_wide = status == 401
        || status == 504
        || matches!(kind, FailureKind::RateLimit | FailureKind::RateLimitGlobal | FailureKind::HeadersTimeout | FailureKind::FirstEventTimeout);
    let model_fallback_credential_wide = credential_wide
        || matches!(
            kind,
            FailureKind::Auth
                | FailureKind::Server
                | FailureKind::Network
                | FailureKind::HeadersTimeout
                | FailureKind::FirstEventTimeout
                | FailureKind::StreamInterrupted
        );
    let provider_wide = matches!(
        kind,
        FailureKind::HeadersTimeout | FailureKind::FirstEventTimeout | FailureKind::Network | FailureKind::StreamInterrupted
    ) || (kind == FailureKind::Server && (500..=599).contains(&status));
    (credential_wide, model_fallback_credential_wide, provider_wide)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_rate_limit_with_explicit_retry_after() {
        let c = classify_status(429, 7_000);
        assert_eq!(c.kind, FailureKind::RateLimit);
        assert_eq!(c.action, FailureAction::Rotate);
        assert_eq!(c.cooldown_ms, 7_000);
        assert!(!c.counted);
    }

    #[test]
    fn classifies_rate_limit_without_hint() {
        let c = classify_status(429, 0);
        assert_eq!(c.cooldown_ms, crate::config::Limits::default().rate_limit_cooldown_ms);
    }

    #[test]
    fn auth_and_client_failures_stop_without_counting() {
        for status in [401, 403, 404, 413, 415, 422] {
            let c = classify_status(status, 0);
            assert_eq!(c.action, FailureAction::Stop);
            assert!(!c.counted);
        }
    }

    #[test]
    fn server_failures_rotate_and_count() {
        for status in [500, 502, 503, 504, 599] {
            let c = classify_status(status, 0);
            assert_eq!(c.kind, FailureKind::Server);
            assert_eq!(c.action, FailureAction::Rotate);
            assert!(c.counted);
        }
    }

    #[test]
    fn headers_timeout_uses_rotate_and_counts() {
        let c = classify_status(408, 0);
        assert_eq!(c.kind, FailureKind::HeadersTimeout);
        assert_eq!(c.action, FailureAction::Rotate);
        assert!(c.counted);
    }

    #[test]
    fn success_and_unknown_statuses_are_neutral() {
        for status in [200, 201, 204, 301, 302, 399] {
            let c = classify_status(status, 0);
            assert_eq!(c.action, FailureAction::Neutral);
            assert!(!c.counted);
        }
    }

    #[test]
    fn retry_schedule_respects_stop_actions() {
        assert_eq!(retry_schedule(8, &classify_status(401, 0)), 1);
        assert_eq!(retry_schedule(8, &classify_status(503, 0)), 8);
        assert_eq!(retry_schedule(0, &classify_status(503, 0)), 1);
    }

    #[test]
    fn failure_domains_match_inventory_contract() {
        let (retry, model, provider) = domain_flags(FailureKind::RateLimit, 429);
        assert!(retry);
        assert!(model);
        assert!(!provider);
        let (retry, model, provider) = domain_flags(FailureKind::Server, 503);
        assert!(!retry);
        assert!(model);
        assert!(provider);
        let (retry, model, provider) = domain_flags(FailureKind::Client, 422);
        assert!(!retry);
        assert!(!model);
        assert!(!provider);
        let (retry, _, _) = domain_flags(FailureKind::Auth, 401);
        assert!(retry);
    }
}
