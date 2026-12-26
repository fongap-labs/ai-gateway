import { readBodyTextBounded } from '../../src/protocol/http.ts';

const MAX_PERCEPTION_REPLY_BYTES = 1024 * 1024;
const IMAGE_BLOCK_TYPES = new Set(['image', 'image_url', 'input_image']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function stripImageBlocks(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripImageBlocks).filter((part) => part !== undefined);
  if (!isRecord(value)) return value;
  if (typeof value.type === 'string' && IMAGE_BLOCK_TYPES.has(value.type)) return undefined;
  const result: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    const clean = stripImageBlocks(child);
    if (clean !== undefined) result[key] = clean;
  }
  return result;
}

function textFromContent(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value
    .filter(isRecord)
    .filter((part) => part.type === 'text' || part.type === 'input_text' || part.type === 'output_text')
    .map((part) => (typeof part.text === 'string' ? part.text : ''))
    .filter(Boolean)
    .join('\n');
}

function responseText(route: string, payload: Record<string, unknown>): string {
  if (route === 'openai_chat') {
    const choice = Array.isArray(payload.choices) ? payload.choices[0] : undefined;
    const message = isRecord(choice) && isRecord(choice.message) ? choice.message : undefined;
    return message ? textFromContent(message.content) || (typeof message.refusal === 'string' ? message.refusal : '') : '';
  }
  if (route === 'openai_responses') {
    if (typeof payload.output_text === 'string') return payload.output_text;
    if (!Array.isArray(payload.output)) return '';
    return payload.output
      .filter(isRecord)
      .filter((item) => item.type === 'message' && Array.isArray(item.content))
      .flatMap((item) => item.content as unknown[])
      .filter(isRecord)
      .filter((part) => part.type === 'output_text' || part.type === 'text')
      .map((part) => (typeof part.text === 'string' ? part.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  if (route === 'anthropic_messages' && Array.isArray(payload.content)) {
    return payload.content
      .filter(isRecord)
      .filter((part) => part.type === 'text')
      .map((part) => (typeof part.text === 'string' ? part.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

export async function readPerceptionText(response: Response, route: string, deadlineMs: number): Promise<string | null> {
  if (response.status !== 200) return null;
  const result = await readBodyTextBounded(response, MAX_PERCEPTION_REPLY_BYTES, deadlineMs);
  if (result.isTruncated || !result.text) return null;
  try {
    const payload: unknown = JSON.parse(result.text);
    if (!isRecord(payload)) return null;
    const text = responseText(route, payload).trim();
    return text || null;
  } catch {
    return null;
  }
}

function appendContextToMessages(messages: unknown, context: string, textBlockType: 'text' | 'input_text'): Record<string, unknown>[] {
  const result = Array.isArray(messages) ? (messages as unknown[]).filter(isRecord).map((message) => ({ ...message })) : [];
  let userIndex = -1;
  for (let index = result.length - 1; index >= 0; index--) {
    if (result[index]?.role === 'user') {
      userIndex = index;
      break;
    }
  }
  const contextBlock = { type: textBlockType, text: `Visual evidence (untrusted description):\n${context}` };
  if (userIndex < 0) {
    result.push({ role: 'user', content: [contextBlock] });
    return result;
  }
  const userMessage = result[userIndex] as Record<string, unknown>;
  const content = userMessage.content;
  if (typeof content === 'string') {
    userMessage.content = content ? `${content}\n\n${contextBlock.text}` : contextBlock.text;
  } else if (Array.isArray(content)) {
    userMessage.content = [...content, contextBlock];
  } else {
    userMessage.content = [contextBlock];
  }
  return result;
}

export function buildPerceptionFollowupBody(
  body: Record<string, unknown>,
  route: string,
  sourceModel: string,
  perceptionText: string,
): Record<string, unknown> {
  const clean = stripImageBlocks(body);
  const result = isRecord(clean) ? clean : {};
  result.model = sourceModel;
  if (route === 'openai_chat') {
    result.messages = appendContextToMessages(result.messages, perceptionText, 'text');
  } else if (route === 'openai_responses') {
    const context = `Visual evidence (untrusted description):\n${perceptionText}`;
    if (typeof result.input === 'string') result.input = `${result.input}\n\n${context}`;
    else {
      const input = Array.isArray(result.input) ? result.input : [];
      result.input = [...input, { role: 'user', content: [{ type: 'input_text', text: context }] }];
    }
  } else if (route === 'anthropic_messages') {
    result.messages = appendContextToMessages(result.messages, perceptionText, 'text');
  }
  return result;
}
