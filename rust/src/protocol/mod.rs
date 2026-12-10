//! 统一协议模型：OpenAI Chat / Responses / Anthropic Messages / Images Generations。
//! 与 TypeScript `packages/contracts/protocol.ts` 对齐。

use serde::{Deserialize, Serialize};

/// 协议族
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Protocol {
    #[serde(rename = "openai")]
    OpenAI,
    #[serde(rename = "anthropic")]
    Anthropic,
}

/// 可路由表面（与 `packages/contracts/execution.ts` 对齐）
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Surface {
    #[serde(rename = "chat_completions")]
    ChatCompletions,
    #[serde(rename = "responses")]
    Responses,
    #[serde(rename = "messages")]
    Messages,
    #[serde(rename = "images_generations")]
    ImagesGenerations,
}

/// 逻辑路由（与 `apps/gateway/policy/router.ts` 对齐）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Route {
    OpenAIChat,
    OpenAIResponses,
    AnthropicMessages,
    AnthropicCountTokens,
    OpenAIImages,
    Health,
    Readiness,
    Metrics,
    Models,
    Other,
}

impl Route {
    /// 根据 HTTP 方法与路径识别路由。
    pub fn detect(method: &str, path: &str) -> Self {
        let verb = method.to_uppercase();
        let normalized = normalize_path(path);

        if verb == "GET" {
            return match normalized.as_str() {
                "/health/ready" => Self::Readiness,
                "/health" => Self::Health,
                "/metrics" => Self::Metrics,
                "/v1/models" | "/models" => Self::Models,
                _ => Self::Other,
            };
        }

        if verb != "POST" {
            return Self::Other;
        }

        match normalized.as_str() {
            "/v1/messages/count_tokens" | "/messages/count_tokens" => Self::AnthropicCountTokens,
            "/v1/messages" | "/messages" => Self::AnthropicMessages,
            "/v1/responses" | "/responses" => Self::OpenAIResponses,
            "/v1/images/generations" | "/images/generations" => Self::OpenAIImages,
            "/v1/chat/completions" | "/chat/completions" => Self::OpenAIChat,
            _ => Self::Other,
        }
    }

    /// 路由对应的协议与表面。
    pub fn protocol_surface(&self) -> Option<(Protocol, Surface)> {
        match self {
            Self::OpenAIChat => Some((Protocol::OpenAI, Surface::ChatCompletions)),
            Self::OpenAIResponses => Some((Protocol::OpenAI, Surface::Responses)),
            Self::OpenAIImages => Some((Protocol::OpenAI, Surface::ImagesGenerations)),
            Self::AnthropicMessages => Some((Protocol::Anthropic, Surface::Messages)),
            _ => None,
        }
    }
}

/// 路径归一化：去尾斜杠、统一小写、折叠 /v1/v1/。
pub fn normalize_path(path: &str) -> String {
    let mut p = path.trim().to_lowercase();
    if p.ends_with('/') && p.len() > 1 {
        p.pop();
    }
    if p.starts_with("/v1/v1/") {
        p = p.replacen("/v1/v1/", "/v1/", 1);
    }
    if p.is_empty() {
        "/".to_string()
    } else {
        p
    }
}

/// 客户端请求描述（与 `src/types/request.ts` 对齐）
#[derive(Debug, Clone)]
pub struct RequestDescriptor {
    pub route: Route,
    pub model: String,
    pub protocol: Protocol,
    pub surface: Surface,
    pub body_chars: Option<usize>,
    pub max_output_tokens: Option<u32>,
}

impl RequestDescriptor {
    pub fn new(route: Route, model: String, body_chars: Option<usize>) -> Option<Self> {
        let (protocol, surface) = route.protocol_surface()?;
        Some(Self {
            route,
            model,
            protocol,
            surface,
            body_chars,
            max_output_tokens: None,
        })
    }
}
