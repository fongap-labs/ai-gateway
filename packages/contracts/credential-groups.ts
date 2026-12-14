import type { RuntimeNode } from './runtime-node.ts';

// Private center -> Gateway only. This metadata never contains raw credentials.
export const INFERRED_CREDENTIAL_GROUPS_HEADER = 'x-aig-credential-groups';
const MAX_GROUPS_HEADER_LENGTH = 8192;

export function encodeInferredCredentialGroups(nodes: ReadonlyArray<RuntimeNode>): string | null {
  const idsByCredential = new Map<string, string[]>();
  const covered: string[] = [];
  for (const node of nodes) {
    if (!node.credential) continue;
    covered.push(node.id);
    const lookup = JSON.stringify([node.provider, node.credential]);
    const ids = idsByCredential.get(lookup);
    if (ids) ids.push(node.id);
    else idsByCredential.set(lookup, [node.id]);
  }
  const groups = [...idsByCredential.values()]
    .filter((ids) => ids.length > 1)
    .map((ids) => ids.sort())
    .sort((left, right) => (left[0] ?? '').localeCompare(right[0] ?? ''));
  const payload = JSON.stringify({ covered: covered.sort(), groups });
  const bounded = payload.length <= MAX_GROUPS_HEADER_LENGTH ? payload : null;
  return bounded;
}

type ParsedInferredGroups = {
  covered: string[];
  identities: Map<string, string>;
  nodeById: Map<string, RuntimeNode>;
};

// The center returns the same metadata on every response; cache its validation
// per node set and payload so the gateway only applies the derived identities.
const parsedGroupsByNodes = new WeakMap<ReadonlyArray<RuntimeNode>, Map<string, ParsedInferredGroups | null>>();
const MAX_CACHED_GROUP_PAYLOADS = 4;

function parseInferredCredentialGroups(nodes: ReadonlyArray<RuntimeNode>, payload: string): ParsedInferredGroups | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const data = parsed as Record<string, unknown>;
  if (!Array.isArray(data.covered) || !Array.isArray(data.groups)) return null;
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const covered = new Set<string>();
  for (const id of data.covered) {
    if (typeof id !== 'string' || !nodeById.has(id) || covered.has(id)) return null;
    covered.add(id);
  }
  const identities = new Map<string, string>();
  for (const group of data.groups) {
    if (!Array.isArray(group) || group.length < 2 || group.length > nodes.length) return null;
    if (!group.every((id) => typeof id === 'string' && covered.has(id))) return null;
    const sorted = [...group].sort() as string[];
    const first = nodeById.get(sorted[0] as string);
    if (!first) return null;
    for (const id of sorted) {
      const node = nodeById.get(id);
      if (!node || node.provider !== first.provider || identities.has(id)) return null;
      identities.set(id, sorted[0] as string);
    }
  }
  return { covered: [...covered], identities, nodeById };
}

// Authenticate the private center before calling this. Reject malformed or
// mismatched metadata as a whole; never derive key sharing from node names.
export function adoptInferredCredentialGroups(nodes: ReadonlyArray<RuntimeNode>, payload: string): boolean {
  if (!payload || payload.length > MAX_GROUPS_HEADER_LENGTH) return false;
  let cache = parsedGroupsByNodes.get(nodes);
  let parsed: ParsedInferredGroups | null;
  const cachedParsed = cache?.get(payload);
  if (cachedParsed && cachedParsed.nodeById.size === nodes.length) {
    parsed = cachedParsed;
  } else if (cachedParsed === null) {
    parsed = null;
  } else {
    parsed = parseInferredCredentialGroups(nodes, payload);
    if (!cache) {
      cache = new Map();
      parsedGroupsByNodes.set(nodes, cache);
    } else if (cache.size >= MAX_CACHED_GROUP_PAYLOADS) {
      cache.clear();
    }
    cache.set(payload, parsed);
  }
  if (!parsed) return false;
  for (const id of parsed.covered) {
    const node = parsed.nodeById.get(id);
    if (!node) continue;
    node.credentialIdentity = parsed.identities.get(id) ?? id;
    node.credentialShared = parsed.identities.has(id);
  }
  return true;
}
