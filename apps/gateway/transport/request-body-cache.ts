import { patchNativeJsonTopLevel } from '../../../packages/transport/native-json-patch.ts';

const byRequest = new WeakMap<
  object,
  {
    body: Record<string, unknown>;
    raw: string | undefined;
    rawVariant?: { logicalModel: string; model: string; text: string };
    variants: Map<string, string>;
  }
>();

export function releaseRequestBodyCache(requestState: object): void {
  byRequest.delete(requestState);
}

export function requestBodyForAttempt(
  requestState: object,
  body: Record<string, unknown>,
  raw: string | undefined,
  model: string,
  shouldForceStream: boolean,
): string {
  const previous = byRequest.get(requestState);
  const entry = previous?.body === body && previous.raw === raw ? previous : { body, raw, variants: new Map<string, string>() };
  const key = `${shouldForceStream ? 'stream' : 'native'}:${model}`;
  const cached = entry.variants.get(key);
  if (cached !== undefined) return cached;

  if (!shouldForceStream && raw) {
    if (body.model === model) return raw;
    if (typeof body.model === 'string') {
      if (entry.rawVariant?.logicalModel === body.model && entry.rawVariant.model === model) return entry.rawVariant.text;
      const patched = patchNativeJsonTopLevel(raw, body.model, model, false);
      if (patched !== null) {
        entry.rawVariant = { logicalModel: body.model, model, text: patched };
        if (entry !== previous) byRequest.set(requestState, entry);
        return patched;
      }
    }
  }
  const serialized = JSON.stringify(shouldForceStream ? { ...body, model, stream: true } : { ...body, model });
  entry.variants.set(key, serialized);
  if (entry !== previous) byRequest.set(requestState, entry);
  return serialized;
}
