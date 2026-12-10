//! 可靠性：失败分类、冷却、重试预算（与 `src/reliability/classify.ts` 对齐）。

use serde::{Deserialize, Serialize};

/// 失败类型
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum FailureKind {
    #[serde(rename = "rate_limit")]
    RateLimit,
    #[serde(rename = "auth")]
    Auth,
    #[serde(rename = "client")]
    Client,
    #[serde(rename = "model_missing")]
    ModelMissing,
    #[serde(rename = "endpoint_not_found")]
    EndpointNotFound,
    #[serde(rename = "server")]
    Server,
    #[serde(rename = "network")]
    Network,
    #[serde(rename = "headers_timeout")]
    HeadersTimeout,
    #[serde(rename = "first_event_timeout")]
    FirstEventTimeout,
    #[serde(rename = "stream_interrupted")]
    StreamInterrupted,
    #[serde(rename = "client_abort")]
    ClientAbort,
    #[serde(rename = "invalid_base_url")]
    InvalidBaseUrl,
    #[serde(rename = "upstream_200_non_json_body")]
    NonJsonBody,
    #[serde(rename = "upstream_200_no_meaningful_output")]
    Empty200,
    #[serde(rename = "cancelled_after_peer_commit")]
    CancelledAfterPeerCommit,
    #[serde(rename = "unknown")]
    Unknown,
}

/// 失败分类结果
#[derive(Debug, Clone)]
pub struct FailureClassification {
    pub kind: FailureKind,
    pub action: Action,
    pub cooldown_ms: u32,
    pub counted: bool,
    pub retry_after_ms: Option<u32>,
    pub model_scoped: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    Rotate,
    Stop,
    Neutral,
}

impl FailureKind {
    /// 根据 HTTP 状态码分类。
    pub fn from_status(status: u16) -> FailureClassification {
        match status {
            429 => FailureClassification {
                kind: Self::RateLimit,
                action: Action::Rotate,
                cooldown_ms: 30_000,
                counted: false,
                retry_after_ms: None,
                model_scoped: false,
            },
            401 | 403 => FailureClassification {
                kind: Self::Auth,
                action: Action::Rotate,
                cooldown_ms: 60_000,
                counted: false,
                retry_after_ms: None,
                model_scoped: false,
            },
            400 | 422 => FailureClassification {
                kind: Self::Client,
                action: Action::Stop,
                cooldown_ms: 0,
                counted: false,
                retry_after_ms: None,
                model_scoped: false,
            },
            404 => FailureClassification {
                kind: Self::ModelMissing,
                action: Action::Rotate,
                cooldown_ms: 5_000,
                counted: false,
                retry_after_ms: None,
                model_scoped: true,
            },
            408 | 425 | 500..=599 => FailureClassification {
                kind: Self::Server,
                action: Action::Rotate,
                cooldown_ms: 0,
                counted: true,
                retry_after_ms: None,
                model_scoped: false,
            },
            _ => FailureClassification {
                kind: Self::Unknown,
                action: Action::Stop,
                cooldown_ms: 0,
                counted: false,
                retry_after_ms: None,
                model_scoped: false,
            },
        }
    }

    /// 网络/超时错误。
    pub fn from_network_error(is_headers_timeout: bool) -> FailureClassification {
        FailureClassification {
            kind: if is_headers_timeout {
                Self::HeadersTimeout
            } else {
                Self::Network
            },
            action: Action::Rotate,
            cooldown_ms: 0,
            counted: true,
            retry_after_ms: None,
            model_scoped: false,
        }
    }
}

/// 重试预算（isolate 本地）
pub struct RetryBudget {
    pub max_concurrent_retries: usize,
    pub current_retries: usize,
}

impl RetryBudget {
    pub fn new(max_concurrent_retries: usize) -> Self {
        Self {
            max_concurrent_retries,
            current_retries: 0,
        }
    }

    pub fn try_acquire(&mut self) -> bool {
        if self.current_retries >= self.max_concurrent_retries {
            return false;
        }
        self.current_retries += 1;
        true
    }

    pub fn release(&mut self) {
        self.current_retries = self.current_retries.saturating_sub(1);
    }
}
