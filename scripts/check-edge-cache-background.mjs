#!/usr/bin/env node
import assert from 'node:assert/strict';
import { callerCacheScope, storeEdgeCacheResponse } from '../apps/gateway/cache/edge-cache.ts';

const previousImportKey = Object.getOwnPropertyDescriptor(crypto.subtle, 'importKey');
const nativeImportKey = crypto.subtle.importKey.bind(crypto.subtle);
let importKeyCalls = 0;
let shouldFailImport = false;
Object.defineProperty(crypto.subtle, 'importKey', {
  configurable: true,
  value(...args) {
    importKeyCalls++;
    if (shouldFailImport) {
      shouldFailImport = false;
      return Promise.reject(new Error('mock key import failure'));
    }
    return nativeImportKey(...args);
  },
});
try {
  const request = new Request('https://gateway.invalid/v1/chat/completions', {
    headers: { authorization: 'Bearer cache-scope-caller' },
  });
  const env = { AIG_EDGE_CACHE_HMAC_KEY: 'a'.repeat(32) };
  const scopes = await Promise.all([callerCacheScope(request, env), callerCacheScope(request, env), callerCacheScope(request, env)]);
  assert.equal(new Set(scopes).size, 1, 'concurrent scopes must remain identical for the same caller and key');
  assert.equal(importKeyCalls, 1, 'concurrent requests in one environment import the HMAC key once');

  const rotatedEnv = { AIG_EDGE_CACHE_HMAC_KEY: 'b'.repeat(32) };
  const rotatedScope = await callerCacheScope(request, rotatedEnv);
  assert.notEqual(rotatedScope, scopes[0], 'a different environment key must produce an isolated cache scope');
  assert.equal(importKeyCalls, 2, 'a different environment imports its own HMAC key');

  const importFailureEnv = { AIG_EDGE_CACHE_HMAC_KEY: 'c'.repeat(32) };
  shouldFailImport = true;
  await assert.rejects(callerCacheScope(request, importFailureEnv), /mock key import failure/);
  assert.ok(await callerCacheScope(request, importFailureEnv), 'failed key import must be retried');
  assert.equal(importKeyCalls, 4, 'a rejected import is evicted so a later cache request can recover');
} finally {
  if (previousImportKey) Object.defineProperty(crypto.subtle, 'importKey', previousImportKey);
  else delete crypto.subtle.importKey;
}

const previousCaches = Object.getOwnPropertyDescriptor(globalThis, 'caches');
const previousClone = Object.getOwnPropertyDescriptor(Response.prototype, 'clone');
const nativeClone = Response.prototype.clone;
let cloneCalls = 0;
Object.defineProperty(Response.prototype, 'clone', {
  configurable: true,
  value(...args) {
    cloneCalls++;
    return nativeClone.apply(this, args);
  },
});
let storedBody;
let resolveStored;
let timeout;
const stored = new Promise((resolve, reject) => {
  resolveStored = resolve;
  timeout = setTimeout(() => reject(new Error('edge cache write did not complete')), 1_000);
});
Object.defineProperty(globalThis, 'caches', {
  configurable: true,
  value: {
    default: {
      async put(_key, response) {
        storedBody = await response.text();
        resolveStored();
      },
    },
  },
});

try {
  Object.defineProperty(globalThis, 'caches', { configurable: true, value: {} });
  await storeEdgeCacheResponse(
    undefined,
    new Request('https://gateway.invalid/__gateway_cache/v3/openai_chat/cache-key'),
    new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } }),
    60,
    false,
    'openai_chat',
  );
  assert.equal(cloneCalls, 0, 'a missing Cache API must not tee the response body');

  Object.defineProperty(globalThis, 'caches', { configurable: true, value: { default: { async put() {} } } });
  await storeEdgeCacheResponse(
    undefined,
    new Request('https://gateway.invalid/__gateway_cache/v3/openai_chat/cache-key'),
    new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } }),
    60,
    true,
    'openai_chat',
  );
  assert.equal(cloneCalls, 0, 'a response with a mismatched cache representation must not tee its body');

  const alreadyAborted = new AbortController();
  alreadyAborted.abort();
  await storeEdgeCacheResponse(
    undefined,
    new Request('https://gateway.invalid/__gateway_cache/v3/openai_chat/cache-key'),
    new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } }),
    60,
    false,
    'openai_chat',
    alreadyAborted.signal,
  );
  assert.equal(cloneCalls, 0, 'an already-cancelled cache task must not tee the response body');

  await storeEdgeCacheResponse(
    undefined,
    new Request('https://gateway.invalid/__gateway_cache/v3/openai_chat/cache-key'),
    new Response('{"ok":true}', { headers: { 'content-type': 'application/json', 'content-length': '10000000' } }),
    60,
    false,
    'openai_chat',
  );
  assert.equal(cloneCalls, 0, 'a response above the cache size limit must not tee its body');

  Object.defineProperty(globalThis, 'caches', {
    configurable: true,
    value: {
      default: {
        async put(_key, response) {
          await response.text();
        },
      },
    },
  });
  const cacheableResponse = new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } });
  await storeEdgeCacheResponse(
    undefined,
    new Request('https://gateway.invalid/__gateway_cache/v3/openai_chat/cache-key'),
    cacheableResponse,
    60,
    false,
    'openai_chat',
  );
  assert.equal(cloneCalls, 1, 'a cacheable response tees its body exactly once for storage');
  assert.equal(await cacheableResponse.text(), '{"ok":true}', 'cache storage must leave the client response readable');

  Object.defineProperty(globalThis, 'caches', {
    configurable: true,
    value: {
      default: {
        async put(_key, response) {
          storedBody = await response.text();
          resolveStored();
        },
      },
    },
  });
  const fallback = storeEdgeCacheResponse(
    {
      waitUntil() {
        throw new Error('background task registration unavailable');
      },
    },
    new Request('https://gateway.invalid/__gateway_cache/v3/openai_chat/cache-key'),
    new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } }),
    60,
    false,
    'openai_chat',
  );
  await fallback;
  await stored;
  assert.equal(storedBody, '{"ok":true}', 'fallback must await the cache write after registration fails');
  assert.equal(cloneCalls, 2, 'the cache fallback also clones only after accepting the response');
} finally {
  clearTimeout(timeout);
  if (previousCaches) Object.defineProperty(globalThis, 'caches', previousCaches);
  else delete globalThis.caches;
  if (previousClone) Object.defineProperty(Response.prototype, 'clone', previousClone);
  else delete Response.prototype.clone;
}

console.log('Edge-cache scope reuse, cache-route and background registration contracts passed.');
