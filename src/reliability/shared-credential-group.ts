import type { RuntimeNode } from '../../packages/contracts/runtime-node.ts';
import { TIER1_429_ACCOUNT_ESCALATION_MODELS, TIER1_429_ACCOUNT_ESCALATION_WINDOW_MS } from './tier1-definitions.ts';

type CachedCredentialSlotId = {
  nodeId: string;
  keyGroup?: string;
  credentialIdentity?: string;
  tier: RuntimeNode['tier'];
  provider: string;
  baseUrl: string;
  slotId: string;
};

const credentialSlotIdByNode = new WeakMap<RuntimeNode, CachedCredentialSlotId>();

export function credentialSlotId(node: RuntimeNode): string {
  if (!node.credentialIdentity && !node.keyGroup) return node.id;

  const cached = credentialSlotIdByNode.get(node);
  if (
    cached &&
    cached.nodeId === node.id &&
    cached.keyGroup === node.keyGroup &&
    cached.credentialIdentity === node.credentialIdentity &&
    cached.tier === node.tier &&
    cached.provider === node.provider &&
    cached.baseUrl === node.baseUrl
  ) {
    return cached.slotId;
  }

  const slotId = node.credentialIdentity
    ? JSON.stringify(['inferred-key', node.provider, node.credentialIdentity])
    : JSON.stringify(['shared-key', node.tier, node.provider, node.baseUrl, node.keyGroup]);
  credentialSlotIdByNode.set(node, {
    nodeId: node.id,
    keyGroup: node.keyGroup,
    credentialIdentity: node.credentialIdentity,
    tier: node.tier,
    provider: node.provider,
    baseUrl: node.baseUrl,
    slotId,
  });
  return slotId;
}

export function quotaDomainId(node: RuntimeNode, logicalModel?: string | null): string {
  const physicalModel = logicalModel ? node.models[logicalModel] || logicalModel : undefined;
  const modelGroup = physicalModel ? node.physicalModelQuotaGroups?.[physicalModel] : undefined;
  const configuredGroup = modelGroup ?? node.quotaGroup;
  if (!configuredGroup) return credentialSlotId(node);
  return JSON.stringify(['quota-group', node.tier, node.provider, node.baseUrl, configuredGroup]);
}

export function hasConfiguredQuotaGroup(node: RuntimeNode, logicalModel?: string | null): boolean {
  const physicalModel = logicalModel ? node.models[logicalModel] || logicalModel : undefined;
  return Boolean((physicalModel ? node.physicalModelQuotaGroups?.[physicalModel] : undefined) ?? node.quotaGroup);
}

export function hasSharedCredential(node: RuntimeNode): boolean {
  return node.credentialIdentity ? node.credentialShared === true : !!node.keyGroup;
}

export function credentialPeers(nodes: readonly RuntimeNode[], node: RuntimeNode): RuntimeNode[] {
  if (!hasSharedCredential(node)) return [];
  const identity = credentialSlotId(node);
  return nodes.filter((peer) => peer.id !== node.id && peer.tier === node.tier && credentialSlotId(peer) === identity);
}

const recentModels = new Map<string, Map<string, number>>();
export function noteKeyGroup429(node: RuntimeNode, physicalModel: string, now: number = Date.now()): 'model' | 'account' {
  if (!hasSharedCredential(node)) return 'model';
  const key = credentialSlotId(node);
  const seen = recentModels.get(key) ?? new Map<string, number>();
  for (const [model, at] of seen) if (at <= now - TIER1_429_ACCOUNT_ESCALATION_WINDOW_MS) seen.delete(model);
  seen.set(physicalModel, now);
  recentModels.set(key, seen);
  if (recentModels.size > 512) {
    for (const [id, models] of recentModels) {
      for (const [model, at] of models) if (at <= now - TIER1_429_ACCOUNT_ESCALATION_WINDOW_MS) models.delete(model);
      if (models.size === 0) recentModels.delete(id);
    }
    while (recentModels.size > 512) recentModels.delete(recentModels.keys().next().value as string);
  }
  return seen.size >= TIER1_429_ACCOUNT_ESCALATION_MODELS ? 'account' : 'model';
}
export function __resetKeyGroupForTests(): void {
  recentModels.clear();
}
