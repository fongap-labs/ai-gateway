import type { Protocol, Surface } from './protocol.ts';
import type { RuntimeNode } from './runtime-node.ts';

export type Tier = 1 | 2;

export type TierMap<T> = Record<Tier, T>;

export type RoutableRequest = {
  model: string;
  protocol: Protocol;
  surface: Surface;
  bodyChars?: number;
};

export type PickedCandidate = {
  node?: RuntimeNode;
  raceLost?: boolean;
  raceLostNodeId?: string;
  releaseToken?: {
    accountId: string;
    modelId: string | null;
    released: boolean;
    settled: boolean;
    quotaReserved: number;
    quotaReported: boolean;
    accountQuotaReserved?: number;
    domainQuotaReserved?: number;
    accountQuotaReported?: boolean;
    domainQuotaReported?: boolean;
    quotaDomainId?: string;
    quotaAccountState?: boolean;
    concurrencyScopes?: Array<{
      scope: 'isolate' | 'provider' | 'credential-domain' | 'node' | 'model';
      id: string;
    }>;
  } | null;
  updateAffinity?: boolean;
  escapedFromAffinity?: boolean;
  affinityHit?: boolean;
};
