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

    // Convert OpenAI function tools into Anthropic tool definitions.
    if let Some(tools) = obj.remove("tools") {
        let tools = tools
            .as_array()
            .ok_or("tools must be an array")?
            .iter()
            .map(|tool| {
                if tool.get("type").and_then(|value| value.as_str()) != Some("function") {
                    return Err("only function tools are convertible".to_string());
                }
                let function = tool
                    .get("function")
                    .ok_or_else(|| "function tool definition is required".to_string())?;
                let name = function
                    .get("name")
                    .and_then(|value| value.as_str())
                    .ok_or_else(|| "function tool name is required".to_string())?;
                let mut converted = Map::new();
                converted.insert("name".to_string(), json!(name));
                if let Some(description) = function.get("description") {
                    converted.insert("description".to_string(), description.clone());
                }
                if let Some(parameters) = function.get("parameters") {
                    converted.insert("input_schema".to_string(), parameters.clone());
                } else {
                    converted.insert("input_schema".to_string(), json!({"type": "object"}));
                }
                Ok(Value::Object(converted))
            })
            .collect::<Result<Vec<_>, String>>()?;
        obj.insert("tools".to_string(), Value::Array(tools));
    }

    // Convert OpenAI tool_choice values into Anthropic tool_choice values.
    if let Some(choice) = obj.remove("tool_choice") {
        let mapped = match &choice {
            Value::String(value) => match value.as_str() {
                "auto" => json!({"type": "auto"}),
                "required" => json!({"type": "any"}),
                "none" => json!({"type": "none"}),
                _ => return Err("unsupported tool_choice".to_string()),
            },
            Value::Object(record) => {
                let name = record
                    .get("function")
                    .and_then(|function| function.get("name"))
                    .and_then(|value| value.as_str())
                    .ok_or("tool_choice function name is required")?;
                json!({"type": "tool", "name": name})
            }
            _ => return Err("tool_choice must be a string or object".to_string()),
        };
        obj.insert("tool_choice".to_string(), mapped);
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
        "stream_options",
    ] {
        obj.remove(key);
    }
    Ok(())
}

fn anthropic_system_text(system: Option<&Value>) -> Result<Option<String>, String> {
    match system {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => Ok(Some(text.clone())),
        Some(Value::Array(parts)) => {
            let mut values = Vec::new();
            for part in parts {
                match part.get("type").and_then(|t| t.as_str()) {
                    Some("text") => {
                        values.push(
                            part.get("text")
                                .and_then(|t| t.as_str())
                                .unwrap_or("")
                                .to_string(),
                        );
                    }
                    _ => return Err("unsupported system content block".to_string()),
                }
            }
            Ok((!values.is_empty()).then(|| values.join("\n")))
        }
        _ => Err("system must be a string or an array".to_string()),
    }
}

fn anthropic_image_url(block: &Value) -> Result<String, String> {
    let source = block
        .get("source")
        .ok_or_else(|| "image source is required".to_string())?;
    match source.get("type").and_then(|t| t.as_str()) {
        Some("base64") => {
            let media_type = source
                .get("media_type")
                .and_then(|m| m.as_str())
                .unwrap_or("image/jpeg");
            let data = source
                .get("data")
                .and_then(|d| d.as_str())
                .ok_or_else(|| "image data is required".to_string())?;
            Ok(format!("data:{};base64,{}", media_type, data))
        }
        Some("url") => source
            .get("url")
            .and_then(|u| u.as_str())
            .map(str::to_string)
            .ok_or_else(|| "image url is required".to_string()),
        _ => Err("unsupported image source".to_string()),
    }
}

fn anthropic_tool_result_text(content: Option<&Value>) -> Result<String, String> {
    match content {
        Some(Value::String(text)) => Ok(text.clone()),
        Some(Value::Array(parts)) => {
            let mut values = Vec::new();
            for part in parts {
                match part.get("type").and_then(|t| t.as_str()) {
                    Some("text") => values.push(
                        part.get("text")
                            .and_then(|t| t.as_str())
                            .unwrap_or("")
                            .to_string(),
                    ),
                    _ => return Err("unsupported tool_result block".to_string()),
                }
            }
            Ok(values.join("\n"))
        }
        Some(Value::Null) | None => Ok(String::new()),
        _ => Err("tool_result content must be text".to_string()),
    }
}

/// Convert an Anthropic Messages body into an OpenAI Chat Completions body.
/// The portable subset covers system text, text/image user content, assistant text and tool calls,
/// tool results, function tools, tool choice, stop sequences and common generation parameters.
pub fn anthropic_messages_to_openai_chat_request(body: &mut Value) -> Result<(), String> {
    let obj = body
        .as_object_mut()
        .ok_or("request body must be an object")?;
    let system = anthropic_system_text(obj.get("system"))?;
    let messages = obj
        .get("messages")
        .and_then(|m| m.as_array())
        .cloned()
        .unwrap_or_default();
    let mut converted = Vec::new();
    if let Some(system) = system {
        converted.push(json!({"role": "system", "content": system}));
    }

    for message in messages {
        let role = message.get("role").and_then(|r| r.as_str()).unwrap_or("user");
        let content = message.get("content");
        if role == "assistant" {
            let mut text_parts = Vec::new();
            let mut tool_calls = Vec::new();
            match content {
                Some(Value::String(text)) => text_parts.push(text.clone()),
                Some(Value::Array(blocks)) => {
                    for block in blocks {
                        match block.get("type").and_then(|t| t.as_str()) {
                            Some("text") => text_parts.push(
                                block.get("text").and_then(|t| t.as_str()).unwrap_or("").to_string(),
                            ),
                            Some("tool_use") => {
                                let id = block
                                    .get("id")
                                    .and_then(|v| v.as_str())
                                    .ok_or("tool_use id is required")?;
                                let name = block
                                    .get("name")
                                    .and_then(|v| v.as_str())
                                    .ok_or("tool_use name is required")?;
                                let arguments = block
                                    .get("input")
                                    .cloned()
                                    .unwrap_or_else(|| json!({}))
                                    .to_string();
                                tool_calls.push(json!({
                                    "id": id,
                                    "type": "function",
                                    "function": { "name": name, "arguments": arguments },
                                }));
                            }
                            Some("thinking") => {}
                            _ => return Err("unsupported assistant content block".to_string()),
                        }
                    }
                }
                Some(Value::Null) | None => {}
                _ => return Err("assistant content must be a string or array".to_string()),
            }
            let mut message = serde_json::Map::new();
            message.insert("role".to_string(), json!("assistant"));
            if !text_parts.is_empty() {
                message.insert("content".to_string(), json!(text_parts.join("")));
            } else if tool_calls.is_empty() {
                message.insert("content".to_string(), json!(""));
            }
            if !tool_calls.is_empty() {
                message.insert("tool_calls".to_string(), Value::Array(tool_calls));
            }
            converted.push(Value::Object(message));
        } else {
            let mut tool_messages = Vec::new();
            let mut parts = Vec::new();
            match content {
                Some(Value::String(text)) => parts.push(json!({"type": "text", "text": text})),
                Some(Value::Array(blocks)) => {
                    for block in blocks {
                        match block.get("type").and_then(|t| t.as_str()) {
                            Some("text") => parts.push(json!({
                                "type": "text",
                                "text": block.get("text").and_then(|t| t.as_str()).unwrap_or(""),
                            })),
                            Some("image") => parts.push(json!({
                                "type": "image_url",
                                "image_url": { "url": anthropic_image_url(block)? },
                            })),
                            Some("tool_result") => {
                                let tool_use_id = block
                                    .get("tool_use_id")
                                    .and_then(|v| v.as_str())
                                    .ok_or("tool_result tool_use_id is required")?;
                                tool_messages.push(json!({
                                    "role": "tool",
                                    "tool_call_id": tool_use_id,
                                    "content": anthropic_tool_result_text(block.get("content"))?,
                                }));
                            }
                            _ => return Err("unsupported user content block".to_string()),
                        }
                    }
                }
                Some(Value::Null) | None => {}
                _ => return Err("user content must be a string or array".to_string()),
            }
            converted.extend(tool_messages);
            if !parts.is_empty() {
                let only_text = parts
                    .iter()
                    .all(|part| part.get("type").and_then(|t| t.as_str()) == Some("text"));
                let content = if only_text {
                    Value::String(
                        parts
                            .iter()
                            .filter_map(|part| part.get("text").and_then(|t| t.as_str()))
                            .collect::<Vec<_>>()
                            .join(""),
                    )
                } else {
                    Value::Array(parts)
                };
                converted.push(json!({"role": "user", "content": content}));
            }
        }
    }

    obj.insert("messages".to_string(), Value::Array(converted));
    obj.remove("system");

    if let Some(stop) = obj.remove("stop_sequences") {
        obj.insert("stop".to_string(), stop);
    }
    if let Some(tools) = obj.remove("tools") {
        let tools = tools
            .as_array()
            .ok_or("tools must be an array")?
            .iter()
            .map(|tool| {
                let name = tool
                    .get("name")
                    .and_then(|v| v.as_str())
                    .ok_or("tool name is required")?;
                let mut function = serde_json::Map::new();
                function.insert("name".to_string(), json!(name));
                if let Some(description) = tool.get("description") {
                    function.insert("description".to_string(), description.clone());
                }
                if let Some(schema) = tool.get("input_schema") {
                    function.insert("parameters".to_string(), schema.clone());
                }
                Ok(json!({"type": "function", "function": Value::Object(function)}))
            })
            .collect::<Result<Vec<_>, String>>()?;
        obj.insert("tools".to_string(), Value::Array(tools));
    }
    if let Some(choice) = obj.remove("tool_choice") {
        let choice_type = choice
            .get("type")
            .and_then(|v| v.as_str())
            .ok_or("tool_choice type is required")?;
        let mapped = match choice_type {
            "auto" => json!("auto"),
            "any" => json!("required"),
            "none" => json!("none"),
            "tool" => {
                let name = choice
                    .get("name")
                    .and_then(|v| v.as_str())
                    .ok_or("tool_choice name is required")?;
                json!({"type": "function", "function": {"name": name}})
            }
            _ => return Err("unsupported tool_choice".to_string()),
        };
        obj.insert("tool_choice".to_string(), mapped);
    }
    for key in [
        "anthropic_version",
        "metadata",
        "thinking",
        "output_config",
        "service_tier",
        "container",
        "mcp_servers",
        "top_k",
    ] {
        obj.remove(key);
    }
    Ok(())
}

pub fn openai_chat_response_to_anthropic(body: &Value, model: &str, request_id: &str) -> Value {
    let choice = body
        .get("choices")
        .and_then(|c| c.as_array())
        .and_then(|c| c.first());
    let message = choice.and_then(|c| c.get("message"));
    let mut content = Vec::new();
    if let Some(text) = message
        .and_then(|m| m.get("content"))
        .and_then(|c| c.as_str())
        .filter(|text| !text.is_empty())
    {
        content.push(json!({"type": "text", "text": text}));
    }
    let mut has_tool_use = false;
    if let Some(tool_calls) = message
        .and_then(|m| m.get("tool_calls"))
        .and_then(|c| c.as_array())
    {
        for call in tool_calls {
            let id = call.get("id").and_then(|v| v.as_str()).unwrap_or("toolu_call");
            let name = call
                .get("function")
                .and_then(|f| f.get("name"))
                .and_then(|v| v.as_str())
                .unwrap_or("tool");
            let input = call
                .get("function")
                .and_then(|f| f.get("arguments"))
                .and_then(|v| v.as_str())
                .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
                .unwrap_or_else(|| json!({}));
            content.push(json!({"type": "tool_use", "id": id, "name": name, "input": input}));
            has_tool_use = true;
        }
    }
    let finish_reason = choice
        .and_then(|c| c.get("finish_reason"))
        .and_then(|v| v.as_str())
        .unwrap_or("stop");
    let stop_reason = match finish_reason {
        "length" => "max_tokens",
        "tool_calls" => "tool_use",
        "stop" if has_tool_use => "tool_use",
        _ => "end_turn",
    };
    let usage = body.get("usage").cloned().unwrap_or_else(|| json!({}));
    let input_tokens = usage
        .get("prompt_tokens")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let output_tokens = usage
        .get("completion_tokens")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    json!({
        "id": request_id,
        "type": "message",
        "role": "assistant",
        "model": model,
        "content": content,
        "stop_reason": stop_reason,
        "stop_sequence": null,
        "usage": {
            "input_tokens": input_tokens,
            "output_tokens": output_tokens,
        },
    })
}

fn responses_content_to_chat(content: Option<&Value>) -> Result<Value, String> {
    match content {
        Some(Value::String(text)) => Ok(Value::String(text.clone())),
        Some(Value::Array(parts)) => {
            let mut converted = Vec::new();
            for part in parts {
                match part.get("type").and_then(|t| t.as_str()) {
                    Some("input_text" | "output_text" | "text") => converted.push(json!({
                        "type": "text",
                        "text": part.get("text").and_then(|t| t.as_str()).unwrap_or(""),
                    })),
                    Some("input_image") => {
                        let url = part
                            .get("image_url")
                            .and_then(|v| v.as_str())
                            .ok_or("input_image image_url is required")?;
                        converted.push(json!({
                            "type": "image_url",
                            "image_url": { "url": url },
                        }));
                    }
                    Some("refusal") => converted.push(json!({
                        "type": "text",
                        "text": part.get("refusal").and_then(|t| t.as_str()).unwrap_or(""),
                    })),
                    _ => return Err("unsupported responses content part".to_string()),
                }
            }
            let only_text = converted
                .iter()
                .all(|part| part.get("type").and_then(|t| t.as_str()) == Some("text"));
            if only_text {
                Ok(Value::String(
                    converted
                        .iter()
                        .filter_map(|part| part.get("text").and_then(|t| t.as_str()))
                        .collect::<Vec<_>>()
                        .join(""),
                ))
            } else {
                Ok(Value::Array(converted))
            }
        }
        Some(Value::Null) | None => Ok(Value::String(String::new())),
        _ => Err("responses content must be a string or array".to_string()),
    }
}

/// Convert a non-streaming OpenAI Responses body to an OpenAI Chat Completions body.
pub fn responses_to_chat_request(body: &mut Value) -> Result<(), String> {
    let obj = body
        .as_object_mut()
        .ok_or("request body must be an object")?;
    let mut messages = Vec::new();
    if let Some(instructions) = obj.get("instructions").and_then(|v| v.as_str()) {
        if !instructions.is_empty() {
            messages.push(json!({"role": "system", "content": instructions}));
        }
    }
    match obj.get("input") {
        Some(Value::String(text)) => messages.push(json!({"role": "user", "content": text})),
        Some(Value::Array(items)) => {
            for item in items {
                let item_type = item.get("type").and_then(|t| t.as_str()).unwrap_or("message");
                match item_type {
                    "message" => {
                        let role = item.get("role").and_then(|r| r.as_str()).unwrap_or("user");
                        messages.push(json!({
                            "role": role,
                            "content": responses_content_to_chat(item.get("content"))?,
                        }));
                    }
                    "function_call" => {
                        let call_id = item
                            .get("call_id")
                            .and_then(|v| v.as_str())
                            .ok_or("function_call call_id is required")?;
                        let name = item
                            .get("name")
                            .and_then(|v| v.as_str())
                            .ok_or("function_call name is required")?;
                        let arguments = item
                            .get("arguments")
                            .and_then(|v| v.as_str())
                            .unwrap_or("{}");
                        messages.push(json!({
                            "role": "assistant",
                            "tool_calls": [{
                                "id": call_id,
                                "type": "function",
                                "function": { "name": name, "arguments": arguments },
                            }],
                        }));
                    }
                    "function_call_output" => {
                        let call_id = item
                            .get("call_id")
                            .and_then(|v| v.as_str())
                            .ok_or("function_call_output call_id is required")?;
                        let output = match item.get("output") {
                            Some(Value::String(text)) => text.clone(),
                            Some(value) => value.to_string(),
                            None => String::new(),
                        };
                        messages.push(json!({
                            "role": "tool",
                            "tool_call_id": call_id,
                            "content": output,
                        }));
                    }
                    "reasoning" => {}
                    _ => return Err("unsupported responses input item".to_string()),
                }
            }
        }
        Some(Value::Null) | None => return Err("input is required".to_string()),
        _ => return Err("input must be a string or array".to_string()),
    }
    obj.insert("messages".to_string(), Value::Array(messages));
    if let Some(tokens) = obj.remove("max_output_tokens") {
        obj.insert("max_tokens".to_string(), tokens);
    }
    obj.remove("instructions");
    obj.remove("input");
    if let Some(tools) = obj.remove("tools") {
        let tools = tools
            .as_array()
            .ok_or("tools must be an array")?
            .iter()
            .map(|tool| {
                if tool.get("type").and_then(|t| t.as_str()) != Some("function") {
                    return Err("only function tools are convertible".to_string());
                }
                let name = tool
                    .get("name")
                    .and_then(|v| v.as_str())
                    .ok_or("tool name is required")?;
                let mut function = serde_json::Map::new();
                function.insert("name".to_string(), json!(name));
                if let Some(description) = tool.get("description") {
                    function.insert("description".to_string(), description.clone());
                }
                if let Some(parameters) = tool.get("parameters") {
                    function.insert("parameters".to_string(), parameters.clone());
                }
                if let Some(strict) = tool.get("strict") {
                    function.insert("strict".to_string(), strict.clone());
                }
                Ok(json!({"type": "function", "function": Value::Object(function)}))
            })
            .collect::<Result<Vec<_>, String>>()?;
        obj.insert("tools".to_string(), Value::Array(tools));
    }
    if let Some(choice) = obj.remove("tool_choice") {
        let mapped = match &choice {
            Value::String(value) => json!(value),
            Value::Object(map) => {
                if map.get("type").and_then(|t| t.as_str()) != Some("function") {
                    return Err("unsupported responses tool_choice".to_string());
                }
                let name = map
                    .get("name")
                    .and_then(|v| v.as_str())
                    .ok_or("tool_choice name is required")?;
                json!({"type": "function", "function": {"name": name}})
            }
            _ => return Err("unsupported responses tool_choice".to_string()),
        };
        obj.insert("tool_choice".to_string(), mapped);
    }
    if let Some(text) = obj.remove("text") {
        let format = text.get("format").cloned().unwrap_or(Value::Null);
        match format.get("type").and_then(|t| t.as_str()) {
            Some("json_schema") => {
                let mut schema = serde_json::Map::new();
                if let Some(name) = format.get("name") {
                    schema.insert("name".to_string(), name.clone());
                }
                if let Some(schema_value) = format.get("schema") {
                    schema.insert("schema".to_string(), schema_value.clone());
                }
                if let Some(strict) = format.get("strict") {
                    schema.insert("strict".to_string(), strict.clone());
                }
                obj.insert(
                    "response_format".to_string(),
                    json!({"type": "json_schema", "json_schema": Value::Object(schema)}),
                );
            }
            Some("json_object") => {
                obj.insert("response_format".to_string(), json!({"type": "json_object"}));
            }
            Some("text") | None => {}
            _ => return Err("unsupported responses text format".to_string()),
        }
    }
    for key in [
        "previous_response_id",
        "store",
        "include",
        "reasoning",
        "truncation",
        "parallel_tool_calls",
    ] {
        obj.remove(key);
    }
    Ok(())
}

pub fn chat_response_to_responses(
    body: &Value,
    model: &str,
    request_id: &str,
    created_ms: u64,
) -> Value {
    let choice = body
        .get("choices")
        .and_then(|c| c.as_array())
        .and_then(|c| c.first());
    let message = choice.and_then(|c| c.get("message"));
    let mut output = Vec::new();
    let mut output_text = String::new();
    if let Some(text) = message
        .and_then(|m| m.get("content"))
        .and_then(|c| c.as_str())
        .filter(|text| !text.is_empty())
    {
        output_text.push_str(text);
        output.push(json!({
            "id": format!("msg_{}", request_id),
            "type": "message",
            "status": "completed",
            "role": "assistant",
            "content": [{ "type": "output_text", "text": text, "annotations": [] }],
        }));
    }
    if let Some(tool_calls) = message
        .and_then(|m| m.get("tool_calls"))
        .and_then(|c| c.as_array())
    {
        for call in tool_calls {
            output.push(json!({
                "id": call.get("id").and_then(|v| v.as_str()).unwrap_or("call"),
                "type": "function_call",
                "status": "completed",
                "call_id": call.get("id").and_then(|v| v.as_str()).unwrap_or("call"),
                "name": call.get("function").and_then(|f| f.get("name")).and_then(|v| v.as_str()).unwrap_or("tool"),
                "arguments": call.get("function").and_then(|f| f.get("arguments")).and_then(|v| v.as_str()).unwrap_or("{}"),
            }));
        }
    }
    let finish_reason = choice
        .and_then(|c| c.get("finish_reason"))
        .and_then(|v| v.as_str())
        .unwrap_or("stop");
    let incomplete = finish_reason == "length";
    let usage = body.get("usage").cloned().unwrap_or_else(|| json!({}));
    let input_tokens = usage
        .get("prompt_tokens")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let output_tokens = usage
        .get("completion_tokens")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    json!({
        "id": request_id,
        "object": "response",
        "created_at": created_ms / 1_000,
        "status": if incomplete { "incomplete" } else { "completed" },
        "model": model,
        "output": output,
        "output_text": output_text,
        "incomplete_details": if incomplete { json!({"reason": "max_output_tokens"}) } else { Value::Null },
        "usage": {
            "input_tokens": input_tokens,
            "output_tokens": output_tokens,
            "total_tokens": input_tokens + output_tokens,
        },
    })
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

fn openai_image_source(part: &Value) -> Result<Value, String> {
    let url = match part.get("image_url") {
        Some(Value::String(url)) => url.clone(),
        Some(Value::Object(record)) => record
            .get("url")
            .and_then(|value| value.as_str())
            .ok_or("image_url.url is required")?
            .to_string(),
        _ => return Err("image_url is required".to_string()),
    };
    if let Some(rest) = url.strip_prefix("data:") {
        let (metadata, data) = rest
            .split_once(',')
            .ok_or("data URL is malformed")?;
        let media_type = metadata
            .strip_suffix(";base64")
            .ok_or("only base64 data URLs are supported")?;
        if data.is_empty() {
            return Err("data URL payload is empty".to_string());
        }
        return Ok(json!({
            "type": "image",
            "source": { "type": "base64", "media_type": media_type, "data": data },
        }));
    }
    Ok(json!({
        "type": "image",
        "source": { "type": "url", "url": url },
    }))
}

fn openai_content_blocks(content: Option<&Value>, is_images_allowed: bool) -> Result<Vec<Value>, String> {
    let mut blocks = Vec::new();
    match content {
        Some(Value::String(text)) => {
            if !text.is_empty() {
                blocks.push(json!({"type": "text", "text": text}));
            }
        }
        Some(Value::Array(parts)) => {
            for part in parts {
                match part.get("type").and_then(|value| value.as_str()) {
                    Some("text" | "input_text" | "output_text") => blocks.push(json!({
                        "type": "text",
                        "text": part.get("text").and_then(|value| value.as_str()).unwrap_or(""),
                    })),
                    Some("image_url") if is_images_allowed => blocks.push(openai_image_source(part)?),
                    Some("image_url") => return Err("images are not valid in this message".to_string()),
                    Some(_) => return Err("unsupported OpenAI content part".to_string()),
                    None => return Err("OpenAI content part type is required".to_string()),
                }
            }
        }
        Some(Value::Null) | None => {}
        _ => return Err("message content must be a string or array".to_string()),
    }
    Ok(blocks)
}

fn openai_tool_arguments(call: &Value) -> Result<Value, String> {
    let raw = call
        .get("function")
        .and_then(|function| function.get("arguments"))
        .and_then(|value| value.as_str())
        .unwrap_or("{}");
    if raw.trim().is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_str(raw).map_err(|_| "tool arguments must be valid JSON".to_string())
}

fn convert_message(message: &Value) -> Result<Value, String> {
    let role = message.get("role").and_then(|r| r.as_str()).unwrap_or("user");
    if role == "tool" {
        let tool_use_id = message
            .get("tool_call_id")
            .and_then(|value| value.as_str())
            .ok_or("tool message tool_call_id is required")?;
        let content = extract_text(message.get("content")).unwrap_or_default();
        return Ok(json!({
            "role": "user",
            "content": [{
                "type": "tool_result",
                "tool_use_id": tool_use_id,
                "content": content,
            }],
        }));
    }

    let anthropic_role = if role == "assistant" { "assistant" } else { "user" };
    let mut content = openai_content_blocks(message.get("content"), role != "assistant")?;
    if role == "assistant" {
        if let Some(tool_calls) = message.get("tool_calls").and_then(|value| value.as_array()) {
            for call in tool_calls {
                let id = call
                    .get("id")
                    .and_then(|value| value.as_str())
                    .ok_or("tool call id is required")?;
                let name = call
                    .get("function")
                    .and_then(|function| function.get("name"))
                    .and_then(|value| value.as_str())
                    .ok_or("tool call name is required")?;
                content.push(json!({
                    "type": "tool_use",
                    "id": id,
                    "name": name,
                    "input": openai_tool_arguments(call)?,
                }));
            }
        }
    }
    let content = if content.is_empty() {
        Value::String(String::new())
    } else {
        Value::Array(content)
    };
    let mut out = Map::new();
    out.insert("role".to_string(), Value::String(anthropic_role.to_string()));
    out.insert("content".to_string(), content);
    Ok(Value::Object(out))
}

/// Convert an Anthropic messages JSON response into an OpenAI chat.completion JSON response.
pub fn anthropic_to_openai_response(body: &Value, model: &str, request_id: &str, created: u64) -> Value {
    let parts = body
        .get("content")
        .and_then(|c| c.as_array())
        .cloned()
        .unwrap_or_default();
    let text = parts
        .iter()
        .filter_map(|part| {
            if part.get("type").and_then(|value| value.as_str()) == Some("text") {
                part.get("text").and_then(|value| value.as_str())
            } else {
                None
            }
        })
        .collect::<Vec<&str>>()
        .join("");
    let tool_calls: Vec<Value> = parts
        .iter()
        .filter(|part| part.get("type").and_then(|value| value.as_str()) == Some("tool_use"))
        .filter_map(|part| {
            let id = part.get("id").and_then(|value| value.as_str())?;
            let name = part.get("name").and_then(|value| value.as_str())?;
            let arguments = part
                .get("input")
                .cloned()
                .unwrap_or_else(|| json!({}))
                .to_string();
            Some(json!({
                "id": id,
                "type": "function",
                "function": { "name": name, "arguments": arguments },
            }))
        })
        .collect();
    let stop_reason = body.get("stop_reason").and_then(|s| s.as_str()).unwrap_or("end_turn");
    let usage = body.get("usage").cloned().unwrap_or(json!({}));
    let input_tokens = usage.get("input_tokens").and_then(|v| v.as_u64()).unwrap_or(0);
    let output_tokens = usage.get("output_tokens").and_then(|v| v.as_u64()).unwrap_or(0);
    let cache_creation = usage
        .get("cache_creation_input_tokens")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let cache_read = usage
        .get("cache_read_input_tokens")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let prompt_tokens = input_tokens + cache_creation + cache_read;
    let mut message = Map::new();
    message.insert("role".to_string(), json!("assistant"));
    message.insert("content".to_string(), json!(text));
    if !tool_calls.is_empty() {
        message.insert("tool_calls".to_string(), Value::Array(tool_calls));
    }
    let mut usage_json = json!({
        "prompt_tokens": prompt_tokens,
        "completion_tokens": output_tokens,
        "total_tokens": prompt_tokens + output_tokens,
    });
    if cache_read > 0 {
        usage_json["prompt_tokens_details"] = json!({ "cached_tokens": cache_read });
    }
    json!({
        "id": request_id,
        "object": "chat.completion",
        "created": created,
        "model": model,
        "choices": [{
            "index": 0,
            "message": Value::Object(message),
            "finish_reason": map_finish_reason(stop_reason),
        }],
        "usage": usage_json,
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

/// Incremental converter: OpenAI Chat SSE -> Anthropic Messages SSE.
pub struct OpenAiChatSseToAnthropic {
    buffer: Vec<u8>,
    data_lines: Vec<String>,
    model: String,
    request_id: String,
    started: bool,
    text_open: bool,
    block_index: u32,
    tool_blocks: std::collections::HashMap<u64, u32>,
    input_tokens: u64,
    output_tokens: u64,
    stopped: bool,
}

impl OpenAiChatSseToAnthropic {
    pub fn new(model: String, request_id: String) -> Self {
        Self {
            buffer: Vec::new(),
            data_lines: Vec::new(),
            model,
            request_id,
            started: false,
            text_open: false,
            block_index: 0,
            tool_blocks: std::collections::HashMap::new(),
            input_tokens: 0,
            output_tokens: 0,
            stopped: false,
        }
    }

    pub fn feed(&mut self, chunk: &[u8]) -> Vec<u8> {
        self.buffer.extend_from_slice(chunk);
        let mut output = Vec::new();
        while let Some(position) = self.buffer.iter().position(|&byte| byte == b'\n') {
            let line: Vec<u8> = self.buffer.drain(..=position).collect();
            let line = String::from_utf8_lossy(&line);
            let line = line.trim_end_matches(['\n', '\r']);
            if line.is_empty() {
                self.flush_event(&mut output);
            } else if let Some(rest) = line.strip_prefix("data:") {
                self.data_lines
                    .push(rest.strip_prefix(' ').unwrap_or(rest).to_string());
            }
        }
        output
    }

    pub fn close(&mut self) -> Vec<u8> {
        let mut output = Vec::new();
        if !self.buffer.is_empty() {
            let leftover = std::mem::take(&mut self.buffer);
            let line = String::from_utf8_lossy(&leftover);
            let line = line.trim_end_matches(['\n', '\r']);
            if let Some(rest) = line.strip_prefix("data:") {
                self.data_lines
                    .push(rest.strip_prefix(' ').unwrap_or(rest).to_string());
            }
            self.flush_event(&mut output);
        }
        self.finish(&mut output);
        output
    }

    fn flush_event(&mut self, output: &mut Vec<u8>) {
        if self.data_lines.is_empty() {
            return;
        }
        let data = self.data_lines.join("\n");
        self.data_lines.clear();
        if data == "[DONE]" {
            self.finish(output);
            return;
        }
        let parsed: Value = match serde_json::from_str(&data) {
            Ok(value) => value,
            Err(_) => return,
        };
        if parsed.get("error").is_some() {
            self.start(output);
            let error = parsed.get("error").cloned().unwrap_or_else(|| json!({"type": "api_error"}));
            push_event(
                output,
                "error",
                json!({"type": "error", "error": error}),
            );
            self.stopped = true;
            return;
        }
        self.start(output);
        if let Some(usage) = parsed.get("usage") {
            self.input_tokens = usage
                .get("prompt_tokens")
                .and_then(|value| value.as_u64())
                .unwrap_or(self.input_tokens);
            self.output_tokens = usage
                .get("completion_tokens")
                .and_then(|value| value.as_u64())
                .unwrap_or(self.output_tokens);
        }
        let Some(choice) = parsed
            .get("choices")
            .and_then(|value| value.as_array())
            .and_then(|value| value.first())
        else {
            return;
        };
        if let Some(delta) = choice.get("delta") {
            if let Some(text) = delta.get("content").and_then(|value| value.as_str()) {
                if !text.is_empty() {
                    self.start_text_block(output);
                    push_event(
                        output,
                        "content_block_delta",
                        json!({
                            "type": "content_block_delta",
                            "index": self.block_index,
                            "delta": { "type": "text_delta", "text": text },
                        }),
                    );
                }
            }
            if let Some(reasoning) = delta
                .get("reasoning_content")
                .and_then(|value| value.as_str())
            {
                if !reasoning.is_empty() {
                    self.start_text_block(output);
                    push_event(
                        output,
                        "content_block_delta",
                        json!({
                            "type": "content_block_delta",
                            "index": self.block_index,
                            "delta": { "type": "text_delta", "text": reasoning },
                        }),
                    );
                }
            }
            if let Some(tool_calls) = delta.get("tool_calls").and_then(|value| value.as_array()) {
                for call in tool_calls {
                    let tool_index = call.get("index").and_then(|value| value.as_u64()).unwrap_or(0);
                    let block_index = if let Some(index) = self.tool_blocks.get(&tool_index) {
                        *index
                    } else {
                        self.close_text_block(output);
                        let index = self.block_index;
                        self.block_index += 1;
                        self.tool_blocks.insert(tool_index, index);
                        let id = call
                            .get("id")
                            .and_then(|value| value.as_str())
                            .unwrap_or("toolu_call");
                        let name = call
                            .get("function")
                            .and_then(|function| function.get("name"))
                            .and_then(|value| value.as_str())
                            .unwrap_or("tool");
                        push_event(
                            output,
                            "content_block_start",
                            json!({
                                "type": "content_block_start",
                                "index": index,
                                "content_block": {
                                    "type": "tool_use",
                                    "id": id,
                                    "name": name,
                                    "input": {},
                                },
                            }),
                        );
                        index
                    };
                    if let Some(arguments) = call
                        .get("function")
                        .and_then(|function| function.get("arguments"))
                        .and_then(|value| value.as_str())
                    {
                        if !arguments.is_empty() {
                            push_event(
                                output,
                                "content_block_delta",
                                json!({
                                    "type": "content_block_delta",
                                    "index": block_index,
                                    "delta": {
                                        "type": "input_json_delta",
                                        "partial_json": arguments,
                                    },
                                }),
                            );
                        }
                    }
                }
            }
        }
        if let Some(reason) = choice.get("finish_reason").and_then(|value| value.as_str()) {
            let stop_reason = match reason {
                "length" => "max_tokens",
                "tool_calls" => "tool_use",
                _ => "end_turn",
            };
            self.finish_with_reason(output, stop_reason);
        }
    }

    fn start(&mut self, output: &mut Vec<u8>) {
        if self.started {
            return;
        }
        self.started = true;
        push_event(
            output,
            "message_start",
            json!({
                "type": "message_start",
                "message": {
                    "id": self.request_id.clone(),
                    "type": "message",
                    "role": "assistant",
                    "model": self.model.clone(),
                    "content": [],
                    "stop_reason": null,
                    "stop_sequence": null,
                    "usage": { "input_tokens": 0, "output_tokens": 0 },
                },
            }),
        );
    }

    fn start_text_block(&mut self, output: &mut Vec<u8>) {
        if self.text_open {
            return;
        }
        self.text_open = true;
        push_event(
            output,
            "content_block_start",
            json!({
                "type": "content_block_start",
                "index": self.block_index,
                "content_block": { "type": "text", "text": "" },
            }),
        );
    }

    fn close_text_block(&mut self, output: &mut Vec<u8>) {
        if !self.text_open {
            return;
        }
        push_event(
            output,
            "content_block_stop",
            json!({ "type": "content_block_stop", "index": self.block_index }),
        );
        self.text_open = false;
        self.block_index += 1;
    }

    fn finish(&mut self, output: &mut Vec<u8>) {
        if !self.stopped {
            self.finish_with_reason(output, "end_turn");
        }
    }

    fn finish_with_reason(&mut self, output: &mut Vec<u8>, stop_reason: &str) {
        if self.stopped {
            return;
        }
        self.stopped = true;
        self.start(output);
        self.close_text_block(output);
        for index in self.tool_blocks.values() {
            push_event(
                output,
                "content_block_stop",
                json!({ "type": "content_block_stop", "index": index }),
            );
        }
        push_event(
            output,
            "message_delta",
            json!({
                "type": "message_delta",
                "delta": { "stop_reason": stop_reason, "stop_sequence": null },
                "usage": {
                    "input_tokens": self.input_tokens,
                    "output_tokens": self.output_tokens,
                },
            }),
        );
        push_event(
            output,
            "message_stop",
            json!({ "type": "message_stop" }),
        );
    }
}

struct ResponsesToolState {
    output_index: u32,
    item_id: String,
    name: String,
    arguments: String,
}

/// Incremental converter: OpenAI Chat SSE -> OpenAI Responses SSE.
pub struct OpenAiChatSseToResponses {
    buffer: Vec<u8>,
    data_lines: Vec<String>,
    model: String,
    request_id: String,
    created: u64,
    started: bool,
    message_open: bool,
    message_index: u32,
    text: String,
    output: Vec<Value>,
    tool_calls: std::collections::HashMap<u64, ResponsesToolState>,
    finish_reason: Option<String>,
    input_tokens: u64,
    output_tokens: u64,
    completed: bool,
}

impl OpenAiChatSseToResponses {
    pub fn new(model: String, request_id: String, created: u64) -> Self {
        Self {
            buffer: Vec::new(),
            data_lines: Vec::new(),
            model,
            request_id,
            created,
            started: false,
            message_open: false,
            message_index: 0,
            text: String::new(),
            output: Vec::new(),
            tool_calls: std::collections::HashMap::new(),
            finish_reason: None,
            input_tokens: 0,
            output_tokens: 0,
            completed: false,
        }
    }

    pub fn feed(&mut self, chunk: &[u8]) -> Vec<u8> {
        self.buffer.extend_from_slice(chunk);
        let mut output = Vec::new();
        while let Some(position) = self.buffer.iter().position(|&byte| byte == b'\n') {
            let line: Vec<u8> = self.buffer.drain(..=position).collect();
            let line = String::from_utf8_lossy(&line);
            let line = line.trim_end_matches(['\n', '\r']);
            if line.is_empty() {
                self.flush_event(&mut output);
            } else if let Some(rest) = line.strip_prefix("data:") {
                self.data_lines
                    .push(rest.strip_prefix(' ').unwrap_or(rest).to_string());
            }
        }
        output
    }

    pub fn close(&mut self) -> Vec<u8> {
        let mut output = Vec::new();
        if !self.buffer.is_empty() {
            let leftover = std::mem::take(&mut self.buffer);
            let line = String::from_utf8_lossy(&leftover);
            let line = line.trim_end_matches(['\n', '\r']);
            if let Some(rest) = line.strip_prefix("data:") {
                self.data_lines
                    .push(rest.strip_prefix(' ').unwrap_or(rest).to_string());
            }
            self.flush_event(&mut output);
        }
        self.finish(&mut output);
        output
    }

    fn flush_event(&mut self, output: &mut Vec<u8>) {
        if self.data_lines.is_empty() {
            return;
        }
        let data = self.data_lines.join("\n");
        self.data_lines.clear();
        if data == "[DONE]" {
            self.finish(output);
            return;
        }
        let parsed: Value = match serde_json::from_str(&data) {
            Ok(value) => value,
            Err(_) => return,
        };
        self.start(output);
        if let Some(error) = parsed.get("error") {
            self.fail(output, error.clone());
            return;
        }
        if let Some(usage) = parsed.get("usage") {
            self.input_tokens = usage
                .get("prompt_tokens")
                .and_then(|value| value.as_u64())
                .unwrap_or(self.input_tokens);
            self.output_tokens = usage
                .get("completion_tokens")
                .and_then(|value| value.as_u64())
                .unwrap_or(self.output_tokens);
        }
        let Some(choice) = parsed
            .get("choices")
            .and_then(|value| value.as_array())
            .and_then(|value| value.first())
        else {
            return;
        };
        if let Some(delta) = choice.get("delta") {
            if let Some(text) = delta.get("content").and_then(|value| value.as_str()) {
                if !text.is_empty() {
                    self.start_message(output);
                    self.text.push_str(text);
                    push_event(
                        output,
                        "response.output_text.delta",
                        json!({
                            "type": "response.output_text.delta",
                            "item_id": self.message_item_id(),
                            "output_index": self.message_index,
                            "content_index": 0,
                            "delta": text,
                        }),
                    );
                }
            }
            if let Some(tool_calls) = delta.get("tool_calls").and_then(|value| value.as_array()) {
                for call in tool_calls {
                    self.handle_tool_call(output, call);
                }
            }
        }
        if let Some(reason) = choice.get("finish_reason").and_then(|value| value.as_str()) {
            self.finish_reason = Some(reason.to_string());
        }
    }

    fn start(&mut self, output: &mut Vec<u8>) {
        if self.started {
            return;
        }
        self.started = true;
        push_event(
            output,
            "response.created",
            json!({
                "type": "response.created",
                "response": {
                    "id": self.request_id,
                    "object": "response",
                    "created_at": self.created / 1_000,
                    "status": "in_progress",
                    "model": self.model,
                    "output": [],
                },
            }),
        );
    }

    fn message_item_id(&self) -> String {
        format!("msg_{}", self.request_id)
    }

    fn start_message(&mut self, output: &mut Vec<u8>) {
        if self.message_open {
            return;
        }
        self.message_open = true;
        self.message_index = self.output.len() as u32;
        self.output.push(json!({
            "id": self.message_item_id(),
            "type": "message",
            "status": "in_progress",
            "role": "assistant",
            "content": [{ "type": "output_text", "text": "", "annotations": [] }],
        }));
        push_event(
            output,
            "response.output_item.added",
            json!({
                "type": "response.output_item.added",
                "output_index": self.message_index,
                "item": self.output[self.message_index as usize],
            }),
        );
        push_event(
            output,
            "response.content_part.added",
            json!({
                "type": "response.content_part.added",
                "item_id": self.message_item_id(),
                "output_index": self.message_index,
                "content_index": 0,
                "part": { "type": "output_text", "text": "", "annotations": [] },
            }),
        );
    }

    fn handle_tool_call(&mut self, output: &mut Vec<u8>, call: &Value) {
        let tool_index = call.get("index").and_then(|value| value.as_u64()).unwrap_or(0);
        let state = self.tool_calls.entry(tool_index).or_insert_with(|| {
            let output_index = self.output.len() as u32;
            let call_id = call
                .get("id")
                .and_then(|value| value.as_str())
                .unwrap_or("call");
            let name = call
                .get("function")
                .and_then(|function| function.get("name"))
                .and_then(|value| value.as_str())
                .unwrap_or("tool");
            let item_id = format!("fc_{}", call_id);
            self.output.push(json!({
                "id": item_id,
                "type": "function_call",
                "status": "in_progress",
                "call_id": call_id,
                "name": name,
                "arguments": "",
            }));
            push_event(
                output,
                "response.output_item.added",
                json!({
                    "type": "response.output_item.added",
                    "output_index": output_index,
                    "item": self.output[output_index as usize],
                }),
            );
            ResponsesToolState {
                output_index,
                item_id,
                name: name.to_string(),
                arguments: String::new(),
            }
        });
        if let Some(arguments) = call
            .get("function")
            .and_then(|function| function.get("arguments"))
            .and_then(|value| value.as_str())
        {
            if !arguments.is_empty() {
                state.arguments.push_str(arguments);
                push_event(
                    output,
                    "response.function_call_arguments.delta",
                    json!({
                        "type": "response.function_call_arguments.delta",
                        "item_id": state.item_id,
                        "output_index": state.output_index,
                        "delta": arguments,
                    }),
                );
            }
        }
    }

    fn fail(&mut self, output: &mut Vec<u8>, error: Value) {
        if self.completed {
            return;
        }
        self.completed = true;
        push_event(
            output,
            "response.failed",
            json!({
                "type": "response.failed",
                "response": {
                    "id": self.request_id,
                    "object": "response",
                    "status": "failed",
                    "model": self.model,
                    "error": error,
                },
            }),
        );
    }

    fn finish(&mut self, output: &mut Vec<u8>) {
        if self.completed {
            return;
        }
        self.completed = true;
        self.start(output);
        if self.message_open {
            let item = json!({
                "id": self.message_item_id(),
                "type": "message",
                "status": "completed",
                "role": "assistant",
                "content": [{ "type": "output_text", "text": self.text, "annotations": [] }],
            });
            self.output[self.message_index as usize] = item.clone();
            push_event(
                output,
                "response.output_text.done",
                json!({
                    "type": "response.output_text.done",
                    "item_id": self.message_item_id(),
                    "output_index": self.message_index,
                    "content_index": 0,
                    "text": self.text,
                }),
            );
            push_event(
                output,
                "response.content_part.done",
                json!({
                    "type": "response.content_part.done",
                    "item_id": self.message_item_id(),
                    "output_index": self.message_index,
                    "content_index": 0,
                    "part": { "type": "output_text", "text": self.text, "annotations": [] },
                }),
            );
            push_event(
                output,
                "response.output_item.done",
                json!({
                    "type": "response.output_item.done",
                    "output_index": self.message_index,
                    "item": item,
                }),
            );
        }
        for state in self.tool_calls.values() {
            let item = json!({
                "id": state.item_id,
                "type": "function_call",
                "status": "completed",
                "call_id": state.item_id.trim_start_matches("fc_"),
                "name": state.name,
                "arguments": state.arguments,
            });
            self.output[state.output_index as usize] = item.clone();
            push_event(
                output,
                "response.function_call_arguments.done",
                json!({
                    "type": "response.function_call_arguments.done",
                    "item_id": state.item_id,
                    "output_index": state.output_index,
                    "arguments": state.arguments,
                }),
            );
            push_event(
                output,
                "response.output_item.done",
                json!({
                    "type": "response.output_item.done",
                    "output_index": state.output_index,
                    "item": item,
                }),
            );
        }
        let incomplete = self.finish_reason.as_deref() == Some("length");
        push_event(
            output,
            "response.completed",
            json!({
                "type": "response.completed",
                "response": {
                    "id": self.request_id,
                    "object": "response",
                    "created_at": self.created / 1_000,
                    "status": if incomplete { "incomplete" } else { "completed" },
                    "model": self.model,
                    "output": self.output,
                    "output_text": self.text,
                    "incomplete_details": if incomplete {
                        json!({"reason": "max_output_tokens"})
                    } else {
                        Value::Null
                    },
                    "usage": {
                        "input_tokens": self.input_tokens,
                        "output_tokens": self.output_tokens,
                        "total_tokens": self.input_tokens + self.output_tokens,
                    },
                },
            }),
        );
    }
}

fn push_event(output: &mut Vec<u8>, event: &str, data: Value) {
    output.extend_from_slice(format!("event: {}\n", event).as_bytes());
    output.extend_from_slice(format!("data: {}\n\n", data).as_bytes());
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
    fn test_request_conversion_openai_tools_and_vision() {
        let mut body = json!({
            "model": "gpt-x",
            "messages": [
                {"role": "system", "content": "be helpful"},
                {"role": "user", "content": [
                    {"type": "text", "text": "what is this?"},
                    {"type": "image_url", "image_url": {"url": "data:image/png;base64,AAAA"}}
                ]},
                {"role": "assistant", "content": [{"type": "text", "text": "checking"}], "tool_calls": [
                    {"id": "call_1", "type": "function", "function": {"name": "lookup", "arguments": "{\"q\":\"x\"}"}}
                ]},
                {"role": "tool", "tool_call_id": "call_1", "content": "result"}
            ],
            "tools": [{"type": "function", "function": {
                "name": "lookup", "description": "find", "parameters": {"type": "object"}
            }}],
            "tool_choice": {"type": "function", "function": {"name": "lookup"}},
            "max_tokens": 64,
        });
        openai_to_anthropic_request(&mut body).unwrap();
        assert_eq!(body["system"], "be helpful");
        assert_eq!(body["messages"][0]["content"][0]["type"], "text");
        assert_eq!(body["messages"][0]["content"][1]["type"], "image");
        assert_eq!(body["messages"][0]["content"][1]["source"]["type"], "base64");
        assert_eq!(body["messages"][0]["content"][1]["source"]["media_type"], "image/png");
        assert_eq!(body["messages"][1]["content"][0]["type"], "text");
        assert_eq!(body["messages"][1]["content"][1]["type"], "tool_use");
        assert_eq!(body["messages"][1]["content"][1]["input"]["q"], "x");
        assert_eq!(body["messages"][2]["content"][0]["type"], "tool_result");
        assert_eq!(body["messages"][2]["content"][0]["tool_use_id"], "call_1");
        assert_eq!(body["tools"][0]["name"], "lookup");
        assert_eq!(body["tools"][0]["input_schema"]["type"], "object");
        assert_eq!(body["tool_choice"]["type"], "tool");
        assert_eq!(body["tool_choice"]["name"], "lookup");
    }

    #[test]
    fn test_request_conversion_rejects_invalid_tool_arguments() {
        let mut body = json!({
            "model": "gpt-x",
            "messages": [
                {"role": "assistant", "tool_calls": [
                    {"id": "call_1", "type": "function", "function": {"name": "lookup", "arguments": "not-json"}}
                ]}
            ]
        });
        assert!(openai_to_anthropic_request(&mut body).is_err());
    }

    #[test]
    fn test_response_conversion_tool_calls_and_cache_usage() {
        let anthropic = json!({
            "content": [
                {"type": "text", "text": "calling"},
                {"type": "tool_use", "id": "toolu_1", "name": "lookup", "input": {"q": "x"}}
            ],
            "stop_reason": "tool_use",
            "usage": {
                "input_tokens": 3,
                "output_tokens": 2,
                "cache_creation_input_tokens": 2,
                "cache_read_input_tokens": 4
            },
        });
        let openai = anthropic_to_openai_response(&anthropic, "m", "req-1", 100);
        assert_eq!(openai["choices"][0]["message"]["content"], "calling");
        assert_eq!(openai["choices"][0]["message"]["tool_calls"][0]["id"], "toolu_1");
        assert_eq!(
            openai["choices"][0]["message"]["tool_calls"][0]["function"]["arguments"],
            "{\"q\":\"x\"}"
        );
        assert_eq!(openai["choices"][0]["finish_reason"], "tool_calls");
        assert_eq!(openai["usage"]["prompt_tokens"], 9);
        assert_eq!(openai["usage"]["prompt_tokens_details"]["cached_tokens"], 4);
        assert_eq!(openai["usage"]["total_tokens"], 11);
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
    fn test_anthropic_request_to_openai_chat() {
        let mut body = json!({
            "model": "m",
            "max_tokens": 128,
            "system": "be helpful",
            "messages": [
                {"role": "user", "content": "hello"},
                {"role": "assistant", "content": [
                    {"type": "text", "text": "calling"},
                    {"type": "tool_use", "id": "toolu_1", "name": "lookup", "input": {"q": "x"}}
                ]},
                {"role": "user", "content": [
                    {"type": "tool_result", "tool_use_id": "toolu_1", "content": "result"},
                    {"type": "text", "text": "continue"}
                ]}
            ],
            "tools": [{"name": "lookup", "description": "x", "input_schema": {"type": "object"}}],
            "tool_choice": {"type": "auto"},
            "stop_sequences": ["END"],
        });
        anthropic_messages_to_openai_chat_request(&mut body).unwrap();
        assert!(body.get("system").is_none());
        assert_eq!(body["messages"][0]["role"], "system");
        assert_eq!(body["messages"][1]["content"], "hello");
        assert_eq!(body["messages"][2]["tool_calls"][0]["function"]["name"], "lookup");
        assert_eq!(body["messages"][3]["role"], "tool");
        assert_eq!(body["messages"][3]["tool_call_id"], "toolu_1");
        assert_eq!(body["messages"][4]["content"], "continue");
        assert_eq!(body["tools"][0]["type"], "function");
        assert_eq!(body["tool_choice"], "auto");
        assert_eq!(body["stop"], json!(["END"]));
        assert_eq!(body["max_tokens"], 128);
    }

    #[test]
    fn test_anthropic_image_and_tool_choice_mapping() {
        let mut body = json!({
            "model": "m",
            "messages": [{"role": "user", "content": [
                {"type": "text", "text": "look"},
                {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": "AAA"}}
            ]}],
            "tool_choice": {"type": "tool", "name": "lookup"},
        });
        anthropic_messages_to_openai_chat_request(&mut body).unwrap();
        assert_eq!(body["messages"][0]["content"][1]["type"], "image_url");
        assert_eq!(
            body["messages"][0]["content"][1]["image_url"]["url"],
            "data:image/png;base64,AAA"
        );
        assert_eq!(body["tool_choice"]["function"]["name"], "lookup");
    }

    #[test]
    fn test_openai_response_to_anthropic_message() {
        let body = json!({
            "choices": [{
                "message": {
                    "content": "hello",
                    "tool_calls": [{
                        "id": "call_1",
                        "type": "function",
                        "function": {"name": "lookup", "arguments": "{\"q\":\"x\"}"}
                    }]
                },
                "finish_reason": "tool_calls"
            }],
            "usage": {"prompt_tokens": 3, "completion_tokens": 2}
        });
        let converted = openai_chat_response_to_anthropic(&body, "m", "req-1");
        assert_eq!(converted["type"], "message");
        assert_eq!(converted["content"][0]["text"], "hello");
        assert_eq!(converted["content"][1]["type"], "tool_use");
        assert_eq!(converted["content"][1]["input"]["q"], "x");
        assert_eq!(converted["stop_reason"], "tool_use");
        assert_eq!(converted["usage"]["input_tokens"], 3);
        assert_eq!(converted["usage"]["output_tokens"], 2);
    }

    #[test]
    fn test_responses_request_to_chat() {
        let mut body = json!({
            "model": "m",
            "instructions": "be helpful",
            "max_output_tokens": 64,
            "input": [
                {"role": "user", "content": [{"type": "input_text", "text": "hi"}]},
                {"type": "function_call", "call_id": "call_1", "name": "lookup", "arguments": "{\"q\":\"x\"}"},
                {"type": "function_call_output", "call_id": "call_1", "output": "ok"}
            ],
            "tools": [{"type": "function", "name": "lookup", "description": "x", "parameters": {"type": "object"}}],
            "tool_choice": "auto",
            "text": {"format": {"type": "json_object"}},
        });
        responses_to_chat_request(&mut body).unwrap();
        assert_eq!(body["messages"][0]["role"], "system");
        assert_eq!(body["messages"][1]["content"], "hi");
        assert_eq!(body["messages"][2]["tool_calls"][0]["function"]["name"], "lookup");
        assert_eq!(body["messages"][3]["role"], "tool");
        assert_eq!(body["max_tokens"], 64);
        assert_eq!(body["tools"][0]["type"], "function");
        assert_eq!(body["tool_choice"], "auto");
        assert_eq!(body["response_format"]["type"], "json_object");
        assert!(body.get("input").is_none());
        assert!(body.get("instructions").is_none());
    }

    #[test]
    fn test_responses_image_and_json_schema() {
        let mut body = json!({
            "model": "m",
            "input": [{"role": "user", "content": [
                {"type": "input_text", "text": "look"},
                {"type": "input_image", "image_url": "https://example.com/a.png"}
            ]}],
            "text": {"format": {"type": "json_schema", "name": "shape", "schema": {"type": "object"}, "strict": true}},
        });
        responses_to_chat_request(&mut body).unwrap();
        assert_eq!(body["messages"][0]["content"][1]["type"], "image_url");
        assert_eq!(body["messages"][0]["content"][1]["image_url"]["url"], "https://example.com/a.png");
        assert_eq!(body["response_format"]["type"], "json_schema");
        assert_eq!(body["response_format"]["json_schema"]["name"], "shape");
    }

    #[test]
    fn test_chat_response_to_responses() {
        let body = json!({
            "choices": [{
                "message": {
                    "content": "hello",
                    "tool_calls": [{"id": "call_1", "type": "function", "function": {"name": "lookup", "arguments": "{\"q\":\"x\"}"}}]
                },
                "finish_reason": "tool_calls"
            }],
            "usage": {"prompt_tokens": 3, "completion_tokens": 2}
        });
        let converted = chat_response_to_responses(&body, "m", "resp-1", 1_700_000_000_000);
        assert_eq!(converted["object"], "response");
        assert_eq!(converted["status"], "completed");
        assert_eq!(converted["output_text"], "hello");
        assert_eq!(converted["output"][0]["content"][0]["type"], "output_text");
        assert_eq!(converted["output"][1]["type"], "function_call");
        assert_eq!(converted["usage"]["total_tokens"], 5);
    }

    #[test]
    fn test_chat_length_response_is_incomplete() {
        let body = json!({
            "choices": [{"message": {"content": ""}, "finish_reason": "length"}],
            "usage": {"prompt_tokens": 1, "completion_tokens": 2}
        });
        let converted = chat_response_to_responses(&body, "m", "resp-1", 0);
        assert_eq!(converted["status"], "incomplete");
        assert_eq!(converted["incomplete_details"]["reason"], "max_output_tokens");
    }

    #[test]
    fn test_openai_sse_to_anthropic_text() {
        let mut conv = OpenAiChatSseToAnthropic::new("m".to_string(), "req-1".to_string());
        let first = conv.feed(b"data: {\"choices\":[{\"delta\":{\"role\":\"assistant\"}}]}\n\n");
        assert!(String::from_utf8(first).unwrap().contains("message_start"));
        let second = conv.feed(
            b"data: {\"choices\":[{\"delta\":{\"content\":\"hello\"}}]}\n\ndata: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n",
        );
        let text = String::from_utf8(second).unwrap();
        assert!(text.contains("\"text_delta\""));
        assert!(text.contains("\"text\":\"hello\""));
        assert!(text.contains("\"stop_reason\":\"end_turn\""));
        assert!(text.contains("message_stop"));
        assert!(!text.contains("[DONE]"));
    }

    #[test]
    fn test_openai_sse_to_anthropic_tool_call() {
        let mut conv = OpenAiChatSseToAnthropic::new("m".to_string(), "req-1".to_string());
        let output = conv.feed(
            b"data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_1\",\"function\":{\"name\":\"lookup\",\"arguments\":\"{\\\"q\\\":\"}}]}}]}\n\ndata: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\"\\\"x\\\"}\"}}]},\"finish_reason\":\"tool_calls\"}]}\n\n",
        );
        let text = String::from_utf8(output).unwrap();
        assert!(text.contains("\"type\":\"tool_use\""));
        assert!(text.contains("\"name\":\"lookup\""));
        assert!(text.contains("\"type\":\"input_json_delta\""));
        assert!(text.contains("\"stop_reason\":\"tool_use\""));
    }

    #[test]
    fn test_openai_sse_to_responses_text() {
        let mut conv = OpenAiChatSseToResponses::new("m".to_string(), "resp-1".to_string(), 1_700_000_000_000);
        let output = conv.feed(
            b"data: {\"choices\":[{\"delta\":{\"content\":\"hello\"}}]}\n\ndata: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":2,\"completion_tokens\":3}}\n\ndata: [DONE]\n\n",
        );
        let text = String::from_utf8(output).unwrap();
        assert!(text.contains("response.created"));
        assert!(text.contains("response.output_text.delta"));
        assert!(text.contains("\"delta\":\"hello\""));
        assert!(text.contains("response.completed"));
        assert!(text.contains("\"input_tokens\":2"));
        assert!(text.contains("\"output_text\":\"hello\""));
    }

    #[test]
    fn test_openai_sse_to_responses_tool_call() {
        let mut conv = OpenAiChatSseToResponses::new("m".to_string(), "resp-1".to_string(), 0);
        let output = conv.feed(
            b"data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_1\",\"function\":{\"name\":\"lookup\",\"arguments\":\"{\\\"q\\\":\\\"x\\\"}\"}}]},\"finish_reason\":\"tool_calls\"}]}\n\ndata: [DONE]\n\n",
        );
        let text = String::from_utf8(output).unwrap();
        assert!(text.contains("\"type\":\"function_call\""));
        assert!(text.contains("response.function_call_arguments.delta"));
        assert!(text.contains("response.function_call_arguments.done"));
        assert!(text.contains("response.completed"));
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
