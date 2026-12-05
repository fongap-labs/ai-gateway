export class ConversionError extends Error {
  code: string;
  requestField: string | null;
  constructor(code: string, message?: string, options: { requestField?: string } = {}) {
    super(message || code);
    this.name = 'ConversionError';
    this.code = code;
    this.requestField = options.requestField ?? null;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function assertFields(value: Record<string, unknown>, allowed: readonly string[], context: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key) && value[key] !== undefined) {
      throw new ConversionError(`conversion_not_supported: ${context}.${key}`);
    }
  }
}

export function parseToolArguments(value: unknown): Record<string, unknown> {
  if (value === undefined || value === '') return {};
  let parsed: unknown = value;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch {
      throw new ConversionError('conversion_not_supported: tool arguments must be a JSON object');
    }
  }
  if (!isRecord(parsed)) throw new ConversionError('conversion_not_supported: tool arguments must be a JSON object');
  return parsed;
}
