import type { RuntimeNode } from '../../packages/contracts/runtime-node.ts';
import { hasConfiguredQuotaGroup, quotaDomainId } from './shared-credential-group.ts';
import type { Tier1AccountRuntime, Tier1QuotaState, Tier1ReleaseToken } from './tier1-definitions.ts';
import { tier1Accounts as accounts, getTier1Account } from './tier1-store.ts';

const QUOTA_DOMAIN_LIMIT = 512;
const QUOTA_DOMAIN_STALE_MS = 5 * 60_000;

type Tier1QuotaDomainRuntime = {
  isAccountFallbackAllowed: boolean;
  hasReport: boolean;
  quotaState: Tier1QuotaState;
  resetAt: number;
  remainingRequests: number | null;
  remainingTokens: number | null;
  limitRequests: number | null;
  limitTokens: number | null;
  lastObservedAt: number;
  source: string | null;
  reservedRequests: number;
  unreportedRequests: number;
};

export type Tier1QuotaDomainSnapshot = {
  isAccountFallbackAllowed: boolean;
  hasReport: boolean;
  quotaDomainId: string;
  quotaState: Tier1QuotaState;
  resetAt: number;
  remainingRequests: number | null;
  remainingTokens: number | null;
  limitRequests: number | null;
  limitTokens: number | null;
  lastObservedAt: number;
  source: string | null;
  reservedRequests: number;
};

export type Tier1QuotaReservation = {
  quotaDomainId: string;
  accountReserved: boolean;
  domainReserved: boolean;
  quotaAccountState: boolean;
};

const quotaDomains = new Map<string, Tier1QuotaDomainRuntime>();
let pendingQuotaReservations = new WeakMap<Tier1AccountRuntime, Tier1QuotaReservation>();

function newDomain(account?: Tier1AccountRuntime, isAccountFallbackAllowed = true): Tier1QuotaDomainRuntime {
  return {
    isAccountFallbackAllowed,
    hasReport: (account?.quotaLastObservedAt ?? 0) > 0,
    quotaState: account?.quotaState ?? 'normal',
    resetAt: account?.quotaResetAt ?? 0,
    remainingRequests: account?.quotaRemainingRequests ?? null,
    remainingTokens: account?.quotaRemainingTokens ?? null,
    limitRequests: account?.quotaLimitRequests ?? null,
    limitTokens: account?.quotaLimitTokens ?? null,
    lastObservedAt: account?.quotaLastObservedAt ?? 0,
    source: account?.quotaSource ?? null,
    reservedRequests: 0,
    unreportedRequests: 0,
  };
}

function allocateDomain(
  domainId: string,
  now: number,
  account?: Tier1AccountRuntime,
  isAccountFallbackAllowed = true,
): Tier1QuotaDomainRuntime | null {
  if (quotaDomains.size >= QUOTA_DOMAIN_LIMIT) {
    let oldestKey: string | null = null;
    let oldestAt = Infinity;
    for (const [key, domain] of quotaDomains) {
      normalizeDomainWindow(domain, now);
      if (domain.reservedRequests === 0 && domain.lastObservedAt === 0 && domain.lastObservedAt < oldestAt) {
        oldestAt = domain.lastObservedAt;
        oldestKey = key;
      }
    }
    if (quotaDomains.size >= QUOTA_DOMAIN_LIMIT) {
      if (oldestKey === null) return null;
      quotaDomains.delete(oldestKey);
    }
  }
  const domain = newDomain(account, isAccountFallbackAllowed);
  quotaDomains.set(domainId, domain);
  return domain;
}

function normalizeDomainWindow(domain: Tier1QuotaDomainRuntime, now: number): void {
  if (domain.resetAt > 0 && domain.resetAt <= now) {
    domain.resetAt = 0;
    domain.quotaState = 'normal';
    domain.remainingRequests = null;
    domain.remainingTokens = null;
    domain.limitRequests = null;
    domain.limitTokens = null;
    domain.lastObservedAt = 0;
    domain.source = null;
    return;
  }
  if (domain.lastObservedAt > 0 && now - domain.lastObservedAt > QUOTA_DOMAIN_STALE_MS && domain.resetAt <= now && domain.reservedRequests === 0) {
    domain.quotaState = 'normal';
    domain.remainingRequests = null;
    domain.remainingTokens = null;
    domain.limitRequests = null;
    domain.limitTokens = null;
    domain.lastObservedAt = 0;
    domain.source = null;
  }
}

function domainForNode(
  node: RuntimeNode,
  logicalModel: string | null,
  now: number,
  account?: Tier1AccountRuntime,
): { id: string; state: Tier1QuotaDomainRuntime | null; configured: boolean } {
  const id = quotaDomainId(node, logicalModel);
  const configured = hasConfiguredQuotaGroup(node, logicalModel);
  let state = quotaDomains.get(id) ?? null;
  if (!state) {
    state = allocateDomain(id, now, configured ? undefined : account, !configured);
  }
  if (state) normalizeDomainWindow(state, now);
  if (
    state &&
    !configured &&
    state.isAccountFallbackAllowed &&
    state.reservedRequests === 0 &&
    account &&
    account.quotaLastObservedAt >= state.lastObservedAt &&
    account.quotaLastObservedAt > 0
  ) {
    state.quotaState = account.quotaState;
    state.resetAt = account.quotaResetAt;
    state.remainingRequests = account.quotaRemainingRequests;
    state.remainingTokens = account.quotaRemainingTokens;
    state.limitRequests = account.quotaLimitRequests;
    state.limitTokens = account.quotaLimitTokens;
    state.lastObservedAt = account.quotaLastObservedAt;
    state.source = account.quotaSource;
    state.hasReport = true;
  }
  return { id, state, configured };
}

export function tier1QuotaDomainId(node: RuntimeNode, logicalModel?: string | null): string {
  return quotaDomainId(node, logicalModel);
}

export function tier1QuotaDomainSnapshot(domainId: string, now: number = Date.now()): Tier1QuotaDomainSnapshot | null {
  const domain = quotaDomains.get(domainId);
  if (!domain) return null;
  normalizeDomainWindow(domain, now);
  return {
    isAccountFallbackAllowed: domain.isAccountFallbackAllowed,
    hasReport: domain.hasReport,
    quotaDomainId: domainId,
    quotaState: domain.quotaState,
    resetAt: domain.resetAt,
    remainingRequests: domain.remainingRequests,
    remainingTokens: domain.remainingTokens,
    limitRequests: domain.limitRequests,
    limitTokens: domain.limitTokens,
    lastObservedAt: domain.lastObservedAt,
    source: domain.source,
    reservedRequests: domain.reservedRequests,
  };
}

export function isTier1QuotaDomainEligible(node: RuntimeNode, logicalModel: string, account: Tier1AccountRuntime | undefined, now: number): boolean {
  if (account) normalizeQuotaWindow(account, now);
  const { state, configured } = domainForNode(node, logicalModel, now, account);
  if (!state) {
    if (configured || !account) return true;
    return account.quotaRemainingRequests !== 0 && account.quotaRemainingTokens !== 0;
  }
  if (state.quotaState === 'exhausted_until' && state.resetAt > now) return false;
  return state.remainingRequests !== 0 && state.remainingTokens !== 0;
}

export function reserveTier1Quota(
  node: RuntimeNode,
  logicalModel: string | null,
  account: Tier1AccountRuntime,
  now: number,
): Tier1QuotaReservation | null {
  normalizeQuotaWindow(account, now);
  const { id, state, configured } = domainForNode(node, logicalModel, now, account);
  if (state) {
    if ((state.quotaState === 'exhausted_until' && state.resetAt > now) || state.remainingRequests === 0 || state.remainingTokens === 0) {
      return null;
    }
  } else if (!configured && (account.quotaRemainingRequests === 0 || account.quotaRemainingTokens === 0)) {
    return null;
  }

  const accountRemainingRequests = account.quotaRemainingRequests;
  const accountReserved = !configured && accountRemainingRequests !== null;
  if (accountReserved) {
    account.quotaRemainingRequests = Math.max(0, accountRemainingRequests - 1);
    account.quotaReservedInFlight++;
    account.quotaUnreportedInFlight++;
  }
  const domainRemainingRequests = state?.remainingRequests;
  const domainReserved = typeof domainRemainingRequests === 'number';
  if (domainReserved && state) {
    state.remainingRequests = Math.max(0, domainRemainingRequests - 1);
    state.reservedRequests++;
    state.unreportedRequests++;
  }
  const reservation = { quotaDomainId: id, accountReserved, domainReserved, quotaAccountState: !configured };
  pendingQuotaReservations.set(account, reservation);
  return reservation;
}

export function recordTier1QuotaRetryAfter(node: RuntimeNode, logicalModel: string, retryAfterMs: number, now: number = Date.now()): boolean {
  if (node.tier !== 'tier-1' || !Number.isFinite(retryAfterMs) || retryAfterMs <= 0) return false;
  const account = accounts.get(node.id);
  if (account) normalizeQuotaWindow(account, now);
  const { state } = domainForNode(node, logicalModel, now, account);
  if (!state) return false;
  const until = now + Math.trunc(retryAfterMs);
  if (!(until > now)) return false;
  const currentExhaustion = state.quotaState === 'exhausted_until' && state.resetAt > now ? state.resetAt : 0;
  state.resetAt = Math.max(currentExhaustion, until);
  state.quotaState = 'exhausted_until';
  state.lastObservedAt = now;
  state.hasReport = true;
  state.source = 'retry-after';
  return true;
}

export function tier1QuotaReservationForToken(
  nodeOrId: RuntimeNode | string,
  logicalModel: string | null,
  account: Tier1AccountRuntime | undefined,
  now: number = Date.now(),
): Tier1QuotaReservation | null {
  const node = typeof nodeOrId === 'string' ? null : nodeOrId;
  const pending = account ? pendingQuotaReservations.get(account) : undefined;
  if (pending && account) {
    const expectedDomainId = node ? quotaDomainId(node, logicalModel) : null;
    if (!expectedDomainId || pending.quotaDomainId === expectedDomainId) {
      pendingQuotaReservations.delete(account);
      return pending;
    }
  }
  if (!node) return null;
  const { id, state, configured } = domainForNode(node, logicalModel, now, account);
  const accountReserved = !configured && account?.quotaRemainingRequests !== null && account?.quotaRemainingRequests !== undefined;
  const domainReserved = state?.remainingRequests !== null && state?.remainingRequests !== undefined;
  return { quotaDomainId: id, accountReserved, domainReserved, quotaAccountState: !configured };
}

export function releaseTier1QuotaReservation(account: Tier1AccountRuntime | undefined, token: Tier1ReleaseToken): void {
  if (token.settled) return;
  const accountReserved = token.accountQuotaReserved ?? token.quotaReserved;
  const accountReported = token.accountQuotaReported ?? token.quotaReported;
  if (account && accountReserved > 0 && account.quotaReservedInFlight > 0) {
    account.quotaReservedInFlight--;
    if (!accountReported) {
      account.quotaUnreportedInFlight = Math.max(0, account.quotaUnreportedInFlight - 1);
      if (account.quotaRemainingRequests !== null) account.quotaRemainingRequests++;
    }
  }
  const domain = token.quotaDomainId ? quotaDomains.get(token.quotaDomainId) : undefined;
  if (domain && (token.domainQuotaReserved ?? 0) > 0 && domain.reservedRequests > 0) {
    domain.reservedRequests--;
    if (!token.domainQuotaReported) {
      domain.unreportedRequests = Math.max(0, domain.unreportedRequests - 1);
      if (domain.remainingRequests !== null) domain.remainingRequests++;
    }
  }
}

export function __resetTier1QuotaDomainsForTests(): void {
  quotaDomains.clear();
  pendingQuotaReservations = new WeakMap<Tier1AccountRuntime, Tier1QuotaReservation>();
}

export function tier1QuotaState(accountId: string, now: number = Date.now()): Tier1QuotaState {
  const account = accounts.get(accountId);
  if (!account) return 'normal';
  if (account.quotaState === 'exhausted_until' && account.quotaResetAt <= now) return 'normal';
  return account.quotaState;
}

export function normalizeQuotaWindow(account: Tier1AccountRuntime, now: number): void {
  if (account.quotaResetAt > 0 && account.quotaResetAt <= now) {
    account.quotaResetAt = 0;
    account.quotaState = 'normal';
    account.quotaRemainingRequests = null;
    account.quotaRemainingTokens = null;
    account.quotaLimitRequests = null;
    account.quotaLimitTokens = null;
    account.quotaLastObservedAt = 0;
    account.quotaSource = null;
    return;
  }
  if (
    account.quotaLastObservedAt > 0 &&
    now - account.quotaLastObservedAt > QUOTA_DOMAIN_STALE_MS &&
    account.quotaResetAt <= now &&
    account.quotaReservedInFlight === 0
  ) {
    account.quotaState = 'normal';
    account.quotaResetAt = 0;
    account.quotaRemainingRequests = null;
    account.quotaRemainingTokens = null;
    account.quotaLimitRequests = null;
    account.quotaLimitTokens = null;
    account.quotaLastObservedAt = 0;
    account.quotaSource = null;
  }
}

export function settleTier1Quota(accountId: string, token: Tier1ReleaseToken | null | undefined, consumedTokens: number = 0): void {
  if (!token || token.accountId !== accountId || token.settled || token.released) return;
  token.settled = true;
  const account = accounts.get(accountId);
  const accountReserved = token.accountQuotaReserved ?? token.quotaReserved;
  const accountReported = token.accountQuotaReported ?? token.quotaReported;
  if (account && accountReserved > 0 && account.quotaReservedInFlight > 0) {
    account.quotaReservedInFlight--;
    if (!accountReported) account.quotaUnreportedInFlight = Math.max(0, account.quotaUnreportedInFlight - 1);
  }
  const domain = token.quotaDomainId ? quotaDomains.get(token.quotaDomainId) : undefined;
  if (domain && (token.domainQuotaReserved ?? 0) > 0 && domain.reservedRequests > 0) {
    domain.reservedRequests--;
    if (!token.domainQuotaReported) domain.unreportedRequests = Math.max(0, domain.unreportedRequests - 1);
  }
  if (
    account &&
    token.quotaAccountState !== false &&
    account.quotaRemainingTokens !== null &&
    Number.isFinite(consumedTokens) &&
    consumedTokens > 0
  ) {
    account.quotaRemainingTokens = Math.max(0, account.quotaRemainingTokens - Math.trunc(consumedTokens));
  }
  if (domain && domain.remainingTokens !== null && Number.isFinite(consumedTokens) && consumedTokens > 0) {
    domain.remainingTokens = Math.max(0, domain.remainingTokens - Math.trunc(consumedTokens));
  }
}

export function recordTier1QuotaSignal(
  accountId: string,
  signal: { remainingRatio?: number; resetAtMs?: number } = {},
  now: number = Date.now(),
): boolean {
  const { remainingRatio, resetAtMs = 0 } = signal;
  if (typeof remainingRatio !== 'number' || !Number.isFinite(remainingRatio) || remainingRatio < 0 || remainingRatio > 1) return false;
  const account = getTier1Account(accountId);
  if (remainingRatio === 0 && resetAtMs > now) {
    account.quotaState = 'exhausted_until';
    account.quotaResetAt = resetAtMs;
  } else if (remainingRatio <= 0.1) {
    account.quotaState = 'near_limit';
  } else {
    account.quotaState = 'normal';
    account.quotaResetAt = 0;
  }
  return true;
}

export function recordTier1QuotaReport(
  accountId: string,
  signal: {
    remainingRequests?: number;
    remainingTokens?: number;
    limitRequests?: number;
    limitTokens?: number;
    resetAtMs?: number;
    source?: string;
  } | null,
  now: number = Date.now(),
  currentReservation?: Tier1ReleaseToken | null,
): boolean {
  if (!signal) return false;
  const account = getTier1Account(accountId);
  let isDomainAccepted = false;
  if (currentReservation?.quotaDomainId) {
    const domain =
      quotaDomains.get(currentReservation.quotaDomainId) ??
      allocateDomain(currentReservation.quotaDomainId, now, undefined, currentReservation.quotaAccountState !== false);
    if (!domain || !applyDomainQuotaReport(domain, currentReservation.quotaDomainId, signal, now, currentReservation)) return false;
    isDomainAccepted = true;
    if (currentReservation.quotaAccountState === false) return true;
  }

  normalizeQuotaWindow(account, now);
  const hasRemainingRequests = isNonNegativeSafeInteger(signal.remainingRequests);
  const hasRemainingTokens = isNonNegativeSafeInteger(signal.remainingTokens);
  const hasLimitRequests = isPositiveSafeInteger(signal.limitRequests);
  const hasLimitTokens = isPositiveSafeInteger(signal.limitTokens);
  const hasResetAt = typeof signal.resetAtMs === 'number' && Number.isFinite(signal.resetAtMs) && signal.resetAtMs > now;
  const remainingRequests = hasRemainingRequests ? Math.trunc(signal.remainingRequests as number) : undefined;
  const remainingTokens = hasRemainingTokens ? Math.trunc(signal.remainingTokens as number) : undefined;
  const limitRequests = hasLimitRequests ? signal.limitRequests : undefined;
  const limitTokens = hasLimitTokens ? signal.limitTokens : undefined;
  const knownRequestLimit = limitRequests ?? account.quotaLimitRequests;
  const knownTokenLimit = limitTokens ?? account.quotaLimitTokens;
  if (!hasRemainingRequests && !hasRemainingTokens && !hasLimitRequests && !hasLimitTokens && !hasResetAt) return isDomainAccepted;
  if (now < account.quotaLastObservedAt) return isDomainAccepted;
  if (
    (remainingRequests !== undefined && knownRequestLimit !== null && knownRequestLimit !== undefined && remainingRequests > knownRequestLimit) ||
    (remainingTokens !== undefined && knownTokenLimit !== null && knownTokenLimit !== undefined && remainingTokens > knownTokenLimit) ||
    (limitRequests !== undefined && account.quotaRemainingRequests !== null && account.quotaRemainingRequests > limitRequests) ||
    (limitTokens !== undefined && account.quotaRemainingTokens !== null && account.quotaRemainingTokens > limitTokens)
  ) {
    return isDomainAccepted;
  }
  if (limitRequests !== undefined) account.quotaLimitRequests = limitRequests;
  if (limitTokens !== undefined) account.quotaLimitTokens = limitTokens;
  account.quotaLastObservedAt = now;
  if (remainingRequests !== undefined) {
    if (
      currentReservation?.accountId === accountId &&
      !currentReservation.released &&
      !currentReservation.settled &&
      (currentReservation.accountQuotaReserved ?? currentReservation.quotaReserved) > 0 &&
      !(currentReservation.accountQuotaReported ?? currentReservation.quotaReported) &&
      account.quotaUnreportedInFlight > 0
    ) {
      currentReservation.accountQuotaReported = true;
      currentReservation.quotaReported = true;
      account.quotaUnreportedInFlight--;
    }
    account.quotaRemainingRequests = Math.max(0, remainingRequests - account.quotaUnreportedInFlight);
  }
  if (remainingTokens !== undefined) account.quotaRemainingTokens = remainingTokens;
  if (hasResetAt) account.quotaResetAt = signal.resetAtMs as number;
  else if (account.quotaResetAt <= now && (signal.remainingRequests === 0 || signal.remainingTokens === 0)) account.quotaResetAt = 0;
  if (typeof signal.source === 'string' && signal.source) account.quotaSource = signal.source;
  applyAccountQuotaState(account, remainingRequests, remainingTokens, limitRequests, limitTokens, now);
  return true;
}

function applyDomainQuotaReport(
  domain: Tier1QuotaDomainRuntime,
  domainId: string,
  signal: NonNullable<Parameters<typeof recordTier1QuotaReport>[1]>,
  now: number,
  currentReservation: Tier1ReleaseToken,
): boolean {
  normalizeDomainWindow(domain, now);
  const hasRemainingRequests = isNonNegativeSafeInteger(signal.remainingRequests);
  const hasRemainingTokens = isNonNegativeSafeInteger(signal.remainingTokens);
  const hasLimitRequests = isPositiveSafeInteger(signal.limitRequests);
  const hasLimitTokens = isPositiveSafeInteger(signal.limitTokens);
  const hasResetAt = typeof signal.resetAtMs === 'number' && Number.isFinite(signal.resetAtMs) && signal.resetAtMs > now;
  const remainingRequests = hasRemainingRequests ? Math.trunc(signal.remainingRequests as number) : undefined;
  const remainingTokens = hasRemainingTokens ? Math.trunc(signal.remainingTokens as number) : undefined;
  const limitRequests = hasLimitRequests ? signal.limitRequests : undefined;
  const limitTokens = hasLimitTokens ? signal.limitTokens : undefined;
  const knownRequestLimit = limitRequests ?? domain.limitRequests;
  const knownTokenLimit = limitTokens ?? domain.limitTokens;
  if (!hasRemainingRequests && !hasRemainingTokens && !hasLimitRequests && !hasLimitTokens && !hasResetAt) return false;
  if (now < domain.lastObservedAt) return false;
  if (
    (remainingRequests !== undefined && knownRequestLimit !== null && knownRequestLimit !== undefined && remainingRequests > knownRequestLimit) ||
    (remainingTokens !== undefined && knownTokenLimit !== null && knownTokenLimit !== undefined && remainingTokens > knownTokenLimit) ||
    (limitRequests !== undefined && domain.remainingRequests !== null && domain.remainingRequests > limitRequests) ||
    (limitTokens !== undefined && domain.remainingTokens !== null && domain.remainingTokens > limitTokens)
  )
    return false;
  if (limitRequests !== undefined) domain.limitRequests = limitRequests;
  if (limitTokens !== undefined) domain.limitTokens = limitTokens;
  domain.lastObservedAt = now;
  domain.hasReport = true;
  if (remainingRequests !== undefined) {
    if (
      currentReservation.quotaDomainId === domainId &&
      !currentReservation.released &&
      !currentReservation.settled &&
      (currentReservation.domainQuotaReserved ?? 0) > 0 &&
      !currentReservation.domainQuotaReported &&
      domain.unreportedRequests > 0
    ) {
      currentReservation.domainQuotaReported = true;
      currentReservation.quotaReported = true;
      domain.unreportedRequests--;
    }
    domain.remainingRequests = Math.max(0, remainingRequests - domain.unreportedRequests);
  }
  if (remainingTokens !== undefined) domain.remainingTokens = remainingTokens;
  if (hasResetAt) domain.resetAt = signal.resetAtMs as number;
  else if (domain.resetAt <= now && (signal.remainingRequests === 0 || signal.remainingTokens === 0)) domain.resetAt = 0;
  if (typeof signal.source === 'string' && signal.source) domain.source = signal.source;
  applyDomainQuotaState(domain, remainingRequests, remainingTokens, limitRequests, limitTokens, now);
  return true;
}

function applyAccountQuotaState(
  account: Tier1AccountRuntime,
  remainingRequests: number | undefined,
  remainingTokens: number | undefined,
  limitRequests: number | undefined,
  limitTokens: number | undefined,
  now: number,
): void {
  const tails = [quotaTailRatio(remainingRequests, limitRequests), quotaTailRatio(remainingTokens, limitTokens)].filter(
    (tail): tail is number => tail !== null,
  );
  if (tails.length === 0) return;
  const exhausted = tails.some((tail) => tail === 0);
  const worstTail = Math.min(...tails);
  if (exhausted && account.quotaResetAt > now) account.quotaState = 'exhausted_until';
  else if (exhausted || worstTail <= 0.1) {
    account.quotaState = 'near_limit';
    if (account.quotaResetAt <= now) {
      if (remainingRequests === 0) account.quotaRemainingRequests = null;
      if (remainingTokens === 0) account.quotaRemainingTokens = null;
    }
  } else {
    account.quotaState = 'normal';
    if (account.quotaResetAt <= now) account.quotaResetAt = 0;
  }
}

function applyDomainQuotaState(
  domain: Tier1QuotaDomainRuntime,
  remainingRequests: number | undefined,
  remainingTokens: number | undefined,
  limitRequests: number | undefined,
  limitTokens: number | undefined,
  now: number,
): void {
  const tails = [quotaTailRatio(remainingRequests, limitRequests), quotaTailRatio(remainingTokens, limitTokens)].filter(
    (tail): tail is number => tail !== null,
  );
  if (tails.length === 0) return;
  const exhausted = tails.some((tail) => tail === 0);
  const worstTail = Math.min(...tails);
  if (exhausted && domain.resetAt > now) domain.quotaState = 'exhausted_until';
  else if (exhausted || worstTail <= 0.1) {
    domain.quotaState = 'near_limit';
    if (domain.resetAt <= now) {
      if (remainingRequests === 0) domain.remainingRequests = null;
      if (remainingTokens === 0) domain.remainingTokens = null;
    }
  } else {
    domain.quotaState = 'normal';
    if (domain.resetAt <= now) domain.resetAt = 0;
  }
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function quotaTailRatio(remaining: number | undefined, limit: number | undefined): number | null {
  if (typeof remaining !== 'number' || !Number.isFinite(remaining)) return null;
  if (typeof limit === 'number' && Number.isFinite(limit) && limit > 0) return remaining / limit;
  if (remaining <= 0) return 0;
  if (remaining <= 1) return 0.1;
  return 1;
}
