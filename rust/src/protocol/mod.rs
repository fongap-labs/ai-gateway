
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Protocol {
    #[serde(rename = "openai")]
    OpenAI,
    #[serde(rename = "anthropic")]
    Anthropic,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Surface {
    #[serde(rename = "chat_completions")]
    ChatCompletions,
    #[serde(rename = "responses")]
    Responses,
    #[serde(rename = "messages")]
    Messages,
    #[serde(rename = "count_tokens")]
    CountTokens,
    #[serde(rename = "images_generations")]
    ImagesGenerations,
}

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

    pub fn protocol_surface(&self) -> Option<(Protocol, Surface)> {
        match self {
            Self::OpenAIChat => Some((Protocol::OpenAI, Surface::ChatCompletions)),
            Self::OpenAIResponses => Some((Protocol::OpenAI, Surface::Responses)),
            Self::OpenAIImages => Some((Protocol::OpenAI, Surface::ImagesGenerations)),
            Self::AnthropicMessages => Some((Protocol::Anthropic, Surface::Messages)),
            Self::AnthropicCountTokens => Some((Protocol::Anthropic, Surface::CountTokens)),
            _ => None,
        }
    }
}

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

#[derive(Debug, Clone)]
pub struct RequestDescriptor {
    pub route: Route,
    pub model: String,
    pub protocol: Protocol,
    pub surface: Surface,
    pub body_bytes: Option<usize>,
    pub max_output_tokens: Option<u32>,
}

impl RequestDescriptor {
    pub fn new(route: Route, model: String, body_bytes: Option<usize>) -> Option<Self> {
        let (protocol, surface) = route.protocol_surface()?;
        Some(Self {
            route,
            model,
            protocol,
            surface,
            body_bytes,
            max_output_tokens: None,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_protocol_surface_maps_anthropic_count_tokens() {
        assert_eq!(
            Route::AnthropicCountTokens.protocol_surface(),
            Some((Protocol::Anthropic, Surface::CountTokens))
        );
    }

    #[test]
    fn test_protocol_surface_maps_supported_routes() {
        assert_eq!(
            Route::OpenAIChat.protocol_surface(),
            Some((Protocol::OpenAI, Surface::ChatCompletions))
        );
        assert_eq!(
            Route::OpenAIResponses.protocol_surface(),
            Some((Protocol::OpenAI, Surface::Responses))
        );
        assert_eq!(
            Route::OpenAIImages.protocol_surface(),
            Some((Protocol::OpenAI, Surface::ImagesGenerations))
        );
        assert_eq!(
            Route::AnthropicMessages.protocol_surface(),
            Some((Protocol::Anthropic, Surface::Messages))
        );
        assert_eq!(Route::Health.protocol_surface(), None);
    }
}