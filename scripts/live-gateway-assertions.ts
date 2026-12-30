const imageMimeTypes = new Set(['png', 'jpeg', 'webp', 'gif']);

function hasImageSignature(mimeType, bytes) {
  if (mimeType === 'png') {
    return bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  }
  if (mimeType === 'jpeg') {
    return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (mimeType === 'webp') {
    return bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
  }
  return bytes.length >= 6 && ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6));
}

function decodeImageBase64(value) {
  if (typeof value !== 'string' || value.length < 16 || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return null;
  return Buffer.from(value, 'base64');
}

export function hasGeneratedImageBase64(value) {
  const bytes = decodeImageBase64(value);
  return bytes !== null && [...imageMimeTypes].some((mimeType) => hasImageSignature(mimeType, bytes));
}

export function hasGeneratedImageDataUri(reply) {
  const content = reply?.choices?.[0]?.message?.content;
  if (typeof content !== 'string') return false;
  const prefix = '![Generated image](data:image/';
  if (!content.startsWith(prefix) || !content.endsWith(')')) return false;
  const separator = content.indexOf(';base64,', prefix.length);
  if (separator < 0) return false;
  const mimeType = content.slice(prefix.length, separator);
  if (!imageMimeTypes.has(mimeType)) return false;
  const bytes = decodeImageBase64(content.slice(separator + ';base64,'.length, -1));
  return bytes !== null && hasImageSignature(mimeType, bytes);
}

export function hasResponsesOutputText(reply) {
  return (
    Array.isArray(reply?.output) &&
    reply.output.some(
      (item) =>
        item?.type === 'message' &&
        item.role === 'assistant' &&
        Array.isArray(item.content) &&
        item.content.some((part) => part?.type === 'output_text' && typeof part.text === 'string' && part.text.trim().length > 0),
    )
  );
}

export function hasAnthropicMessageText(reply) {
  return (
    Array.isArray(reply?.content) &&
    reply.content.some((part) => part?.type === 'text' && typeof part.text === 'string' && part.text.trim().length > 0)
  );
}

const visionColorNames = new Set(['red', 'blue', 'green', 'yellow']);

function matchesExpectedVisionColor(value, expectedColor) {
  if (typeof value !== 'string' || !visionColorNames.has(expectedColor)) return false;
  const answer = /^(red|blue|green|yellow)[.!]?$/i.exec(value.trim());
  return answer?.[1].toLowerCase() === expectedColor;
}

export function hasChatVisionColor(reply, expectedColor) {
  return matchesExpectedVisionColor(reply?.choices?.[0]?.message?.content, expectedColor);
}
