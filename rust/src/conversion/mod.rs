//! Protocol conversion between OpenAI Chat and Anthropic Messages.
//! Request conversion happens synchronously; SSE stream conversion is incremental.

use serde_json::{json, Map, Value};

/// Convert an OpenAI chat-completions request body into an Anthropic messages request body.
/// The caller must ensure the body contains no tools (tool calling is not convertible yet).
pub fn openai_to_anthropic_request(body: &mut Value) -> Result<(), String> {
    let obj = body.as_object_mut().ok_or("request body must be an object")?;

    // Extract system messages into the Anthropic `system` field.
    let messages = obj.get("messages").and_then(|m| m.as_array()).cloned().unwrap_or_default();
    let mut system_parts: Vec<String> = Vec::new();
    let mut anthropic_messages: Vec<Value> = Vec::new();
    for message in messages {
        let role = message.get("role").and_then(|r| r.as_str()).unwrap_or("");
        if role == "system" {
            if let Some(text) = extract_text(message.get("content")) {
                system_parts.push(text);
            }
            continue;
        }
        let converted = convert_message(&message)?;
        anthropic_messages.push(converted);
    }
    if !system_parts.is_empty() {
        obj.insert("system".to_string(), Value::String(system_parts.join("\n")));
    }
    obj.insert("messages".to_string(), Value::Array(anthropic_messages));

    // Anthropic requires max_tokens.
    let max_tokens = obj
        .get("max_tokens")
        .or_else(|| obj.get("max_completion_tokens"))
        .and_then(|v| v.as_i64())
        .unwrap_or(4096);
    obj.remove("max_completion_tokens");
    obj.insert("max_tokens".to_string(), json!(max_tokens));

    // stop -> stop_sequences
    if let Some(stop) = obj.remove("stop") {
        let sequences = match stop {
            Value::String(s) => vec![Value::String(s)],
            Value::Array(arr) => arr,
            _ => Vec::new(),
        };
        if !sequences.is_empty() {
            obj.insert("stop_sequences".to_string(), Value::Array(sequences));
        }
    }

    // Drop OpenAI-only fields that Anthropic rejects.
    for key in [
        "frequency_penalty",
        "presence_penalty",
        "logprobs",
        "top_logprobs",
        "n",
        "response_format",
        "seed",
        "user",
        "logit_bias",
        "parallel_tool_calls",
    ] {
        obj.remove(key);
    }
    Ok(())
}

fn extract_text(content: Option<&Value>) -> Option<String> {
    match content? {
        Value::String(s) => Some(s.clone()),
        Value::Array(parts) => {
            let text: Vec<&str> = parts
                .iter()
                .filter_map(|p| {
                    if p.get("type").and_then(|t| t.as_str()) == Some("text") {
                        p.get("text").and_then(|t| t.as_str())
                    } else {
                        None
                    }
                })
                .collect();
            if text.is_empty() { None } else { Some(text.join("")) }
        }
        _ => None,
    }
}

fn convert_message(message: &Value) -> Result<Value, String> {
    let role = message.get("role").and_then(|r| r.as_str()).unwrap_or("user");
    let anthropic_role = match role {
        "assistant" => "assistant",
        _ => "user",
    };
    let content = match message.get("content") {
        Some(Value::String(s)) => Value::String(s.clone()),
        Some(Value::Array(parts)) => {
            let mut converted: Vec<Value> = Vec::new();
            for part in parts {
                match part.get("type").and_then(|t| t.as_str()) {
                    Some("text") => converted.push(json!({"type": "text", "text": part.get("text").cloned().unwrap_or(Value::String(String::new()))})),
                    _ => {} // image and other parts are not yet supported in conversion
                }
            }
            Value::Array(converted)
        }
        _ => Value::String(String::new()),
    };
    let mut out = Map::new();
    out.insert("role".to_string(), Value::String(anthropic_role.to_string()));
    out.insert("content".to_string(), content);
    Ok(Value::Object(out))
}

/// Convert an Anthropic messages JSON response into an OpenAI chat.completion JSON response.
pub fn anthropic_to_openai_response(body: &Value, model: &str, request_id: &str, created: u64) -> Value {
    let content: String = body
        .get("content")
        .and_then(|c| c.as_array())
        .map(|parts| {
            parts.iter()
                .filter_map(|p| {
                    if p.get("type").and_then(|t| t.as_str()) == Some("text") {
                        p.get("text").and_then(|t| t.as_str())
                    } else {
                        None
                    }
                })
                .collect::<Vec<&str>>()
                .join("")
        })
        .unwrap_or_default();
    let stop_reason = body.get("stop_reason").and_then(|s| s.as_str()).unwrap_or("end_turn");
    let usage = body.get("usage").cloned().unwrap_or(json!({}));
    let input_tokens = usage.get("input_tokens").and_then(|v| v.as_u64()).unwrap_or(0);
    let output_tokens = usage.get("output_tokens").and_then(|v| v.as_u64()).unwrap_or(0);
    json!({
        "id": request_id,
        "object": "chat.completion",
        "created": created,
        "model": model,
        "choices": [{
            "index": 0,
            "message": { "role": "assistant", "content": content },
            "finish_reason": map_finish_reason(stop_reason),
        }],
        "usage": {
            "prompt_tokens": input_tokens,
            "completion_tokens": output_tokens,
            "total_tokens": input_tokens + output_tokens,
        },
    })
}

fn estimate_text_tokens(text: &str) -> f64 {
    let mut cjk = 0u64;
    let mut other = 0u64;
    for character in text.chars() {
        let code = character as u32;
        let is_cjk = (0x1100..=0x11ff).contains(&code)
            || (0x2e80..=0x31ff).contains(&code)
            || (0x3400..=0x4dbf).contains(&code)
            || (0x4e00..=0x9fff).contains(&code)
            || (0xa960..=0xa97f).contains(&code)
            || (0xac00..=0xd7af).contains(&code)
            || (0xf900..=0xfaff).contains(&code)
            || (0xff66..=0xff9f).contains(&code);
        if is_cjk {
            cjk += 1;
        } else {
            other += 1;
        }
    }
    cjk as f64 + other as f64 / 4.0
}

fn count_content(content: Option<&Value>, tokens: &mut f64) {
    match content {
        Some(Value::String(text)) => *tokens += estimate_text_tokens(text),
        Some(Value::Array(blocks)) => {
            for block in blocks {
                match block.get("type").and_then(|t| t.as_str()) {
                    Some("text") => {
                        *tokens += estimate_text_tokens(
                            block.get("text").and_then(|t| t.as_str()).unwrap_or(""),
                        );
                    }
                    Some("tool_use") => {
                        *tokens += estimate_text_tokens(
                            &block
                                .get("input")
                                .cloned()
                                .unwrap_or(Value::Null)
                                .to_string(),
                        );
                    }
                    Some("tool_result") => {
                        if block.get("is_error").and_then(|v| v.as_bool()).unwrap_or(false) {
                            *tokens += estimate_text_tokens("[Tool execution error]\n");
                        }
                        count_content(block.get("content"), tokens);
                    }
                    Some("image") => *tokens += 1_600.0,
                    _ => *tokens += estimate_text_tokens(&block.to_string()),
                }
            }
        }
        _ => {}
    }
}

/// Local Anthropic-compatible input estimate. It never calls an upstream and never estimates a
/// provider-reported usage value; it only answers the count_tokens compatibility surface.
pub fn estimate_anthropic_input_tokens(body: &Value) -> u64 {
    let mut tokens = 0.0;
    match body.get("system") {
        Some(Value::String(text)) => tokens += estimate_text_tokens(text),
        Some(Value::Array(parts)) => {
            for part in parts {
                if let Some(text) = part.get("text").and_then(|t| t.as_str()) {
                    tokens += estimate_text_tokens(text);
                }
            }
        }
        _ => {}
    }
    if let Some(messages) = body.get("messages").and_then(|m| m.as_array()) {
        for message in messages {
            tokens += 2.0;
            count_content(message.get("content"), &mut tokens);
        }
    }
    if let Some(tools) = body.get("tools").and_then(|t| t.as_array()) {
        tokens += tools.len() as f64 * 64.0;
        let serialized = serde_json::to_string(tools).map(|s| s.len()).unwrap_or(0);
        tokens += serialized as f64 / 3.0;
    }
    tokens.max(1.0).ceil() as u64
}

pub fn map_finish_reason(stop_reason: &str) -> &'static str {
    match stop_reason {
        "end_turn" | "stop_sequence" => "stop",
        "max_tokens" => "length",
        "tool_use" => "tool_calls",
        _ => "stop",
    }
}

/// Incremental converter: Anthropic SSE -> OpenAI chat.completion.chunk SSE.
pub struct AnthropicSseToOpenAiChat {
    buffer: Vec<u8>,
    event_type: String,
    data_lines: Vec<String>,
    model: String,
    request_id: String,
    created: u64,
    role_emitted: bool,
    done_emitted: bool,
}

impl AnthropicSseToOpenAiChat {
    pub fn new(model: String, request_id: String, created: u64) -> Self {
        Self {
            buffer: Vec::new(),
            event_type: String::new(),
            data_lines: Vec::new(),
            model,
            request_id,
            created,
            role_emitted: false,
            done_emitted: false,
        }
    }

    pub fn feed(&mut self, chunk: &[u8]) -> Vec<u8> {
        self.buffer.extend_from_slice(chunk);
        let mut output = Vec::new();
        while let Some(pos) = self.buffer.iter().position(|&b| b == b'\n') {
            let line: Vec<u8> = self.buffer.drain(..=pos).collect();
            let line = String::from_utf8_lossy(&line);
            let line = line.trim_end_matches(['\n', '\r']);
            if line.is_empty() {
                self.flush_event(&mut output);
            } else if let Some(rest) = line.strip_prefix("data:") {
                self.data_lines.push(rest.strip_prefix(' ').unwrap_or(rest).to_string());
            } else if let Some(rest) = line.strip_prefix("event:") {
                self.event_type = rest.strip_prefix(' ').unwrap_or(rest).to_string();
            }
        }
        output
    }

    pub fn close(&mut self) -> Vec<u8> {
        let mut output = Vec::new();
        if !self.buffer.is_empty() {
            let leftover = std::mem::take(&mut self.buffer);
            let line = String::from_utf8_lossy(&leftover).to_string();
            let line = line.trim_end_matches(['\n', '\r']).to_string();
            if let Some(rest) = line.strip_prefix("data:") {
                self.data_lines.push(rest.strip_prefix(' ').unwrap_or(rest).to_string());
            } else if let Some(rest) = line.strip_prefix("event:") {
                self.event_type = rest.strip_prefix(' ').unwrap_or(rest).to_string();
            }
            self.flush_event(&mut output);
        }
        if !self.done_emitted {
            self.done_emitted = true;
            output.extend_from_slice(b"data: [DONE]\n\n");
        }
        output
    }

    fn flush_event(&mut self, output: &mut Vec<u8>) {
        if self.data_lines.is_empty() {
            self.event_type.clear();
            return;
        }
        let data = self.data_lines.join("\n");
        self.data_lines.clear();
        let event = std::mem::take(&mut self.event_type);
        let parsed: Value = match serde_json::from_str(&data) {
            Ok(v) => v,
            Err(_) => return,
        };
        match event.as_str() {
            "content_block_start" => {
                if !self.role_emitted {
                    self.role_emitted = true;
                    self.emit_chunk(output, json!({"role": "assistant"}), None);
                }
            }
            "content_block_delta" => {
                let text = parsed
                    .get("delta")
                    .filter(|d| d.get("type").and_then(|t| t.as_str()) == Some("text_delta"))
                    .and_then(|d| d.get("text"))
                    .and_then(|t| t.as_str());
                if let Some(text) = text {
                    self.emit_chunk(output, json!({"content": text}), None);
                }
            }
            "message_delta" => {
                if let Some(stop) = parsed
                    .get("delta")
                    .and_then(|d| d.get("stop_reason"))
                    .and_then(|s| s.as_str())
                {
                    self.emit_chunk(output, json!({}), Some(map_finish_reason(stop)));
                }
            }
            "message_stop" => {
                if !self.done_emitted {
                    self.done_emitted = true;
                    output.extend_from_slice(b"data: [DONE]\n\n");
                }
            }
            "error" => {
                output.extend_from_slice(format!("data: {}\n\n", data).as_bytes());
                if !self.done_emitted {
                    self.done_emitted = true;
                    output.extend_from_slice(b"data: [DONE]\n\n");
                }
            }
            _ => {}
        }
    }

    fn emit_chunk(&self, output: &mut Vec<u8>, delta: Value, finish_reason: Option<&str>) {
        let chunk = json!({
            "id": self.request_id,
            "object": "chat.completion.chunk",
            "created": self.created,
            "model": self.model,
            "choices": [{
                "index": 0,
                "delta": delta,
                "finish_reason": finish_reason,
            }],
        });
        output.extend_from_slice(format!("data: {}\n\n", chunk).as_bytes());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_request_conversion_system_and_max_tokens() {
        let mut body = json!({
            "model": "gpt-x",
            "messages": [
                {"role": "system", "content": "be helpful"},
                {"role": "user", "content": "hi"},
            ],
            "max_completion_tokens": 128,
            "temperature": 0.5,
        });
        openai_to_anthropic_request(&mut body).unwrap();
        assert_eq!(body["system"], "be helpful");
        assert_eq!(body["max_tokens"], 128);
        assert!(body.get("max_completion_tokens").is_none());
        assert_eq!(body["messages"].as_array().unwrap().len(), 1);
        assert_eq!(body["messages"][0]["role"], "user");
        assert_eq!(body["temperature"], 0.5);
    }

    #[test]
    fn test_request_conversion_stop_string() {
        let mut body = json!({"model": "m", "messages": [], "stop": "END"});
        openai_to_anthropic_request(&mut body).unwrap();
        assert_eq!(body["stop_sequences"], json!(["END"]));
    }

    #[test]
    fn test_response_conversion() {
        let anthropic = json!({
            "content": [{"type": "text", "text": "hello"}],
            "stop_reason": "end_turn",
            "usage": {"input_tokens": 3, "output_tokens": 2},
        });
        let openai = anthropic_to_openai_response(&anthropic, "m", "req-1", 100);
        assert_eq!(openai["choices"][0]["message"]["content"], "hello");
        assert_eq!(openai["choices"][0]["finish_reason"], "stop");
        assert_eq!(openai["usage"]["total_tokens"], 5);
    }

    #[test]
    fn test_sse_delta_conversion() {
        let mut conv = AnthropicSseToOpenAiChat::new("m".to_string(), "req-1".to_string(), 100);
        let input = b"event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n";
        let out = conv.feed(input);
        let text = String::from_utf8(out).unwrap();
        assert!(text.contains("\"role\":\"assistant\""));

        let input = b"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"Hi\"}}\n\n";
        let out = conv.feed(input);
        let text = String::from_utf8(out).unwrap();
        assert!(text.contains("\"content\":\"Hi\""));

        let input = b"event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"}}\n\nevent: message_stop\ndata: {\"type\":\"message_stop\"}\n\n";
        let out = conv.feed(input);
        let text = String::from_utf8(out).unwrap();
        assert!(text.contains("\"finish_reason\":\"stop\""));
        assert!(text.contains("[DONE]"));
    }

    #[test]
    fn test_count_tokens_estimates_messages_and_tools() {
        let empty = json!({"model": "m", "messages": []});
        assert_eq!(estimate_anthropic_input_tokens(&empty), 1);

        let text = json!({
            "model": "m",
            "system": "be helpful",
            "messages": [{"role": "user", "content": "hello world"}],
        });
        assert!(estimate_anthropic_input_tokens(&text) > 1);

        let with_tools = json!({
            "model": "m",
            "messages": [{"role": "user", "content": "hello"}],
            "tools": [{"name": "lookup", "description": "x", "input_schema": {"type": "object"}}],
        });
        assert!(estimate_anthropic_input_tokens(&with_tools) > estimate_anthropic_input_tokens(&text));

        let image = json!({
            "model": "m",
            "messages": [{"role": "user", "content": [{"type": "image", "source": {}}]}],
        });
        assert!(estimate_anthropic_input_tokens(&image) >= 1_600);
    }

    #[test]
    fn test_sse_partial_lines_across_feeds() {
        let mut conv = AnthropicSseToOpenAiChat::new("m".to_string(), "req-1".to_string(), 100);
        let out1 = conv.feed(b"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_del");
        assert!(out1.is_empty());
        let out2 = conv.feed(b"ta\",\"text\":\"ok\"}}\n\n");
        let text = String::from_utf8(out2).unwrap();
        assert!(text.contains("\"content\":\"ok\""));
    }
}
