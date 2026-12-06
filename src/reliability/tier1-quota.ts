import type { Tier1AccountRuntime, Tier1QuotaState, Tier1ReleaseToken } from './tier1-definitions.ts';
import { tier1Accounts as accounts, getTier1Account } from './tier1-store.ts';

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
  }
}

export function settleTier1Quota(accountId: string, token: Tier1ReleaseToken | null | undefined, consumedTokens: number = 0): void {
  if (!token || token.accountId !== accountId || token.settled || token.released) return;
  token.settled = true;
  const account = accounts.get(accountId);
  if (!account) return;
  if (token.quotaReserved > 0 && account.quotaReservedInFlight > 0) {
    account.quotaReservedInFlight--;
    if (!token.quotaReported) account.quotaUnreportedInFlight = Math.max(0, account.quotaUnreportedInFlight - 1);
  }
  if (account.quotaRemainingTokens !== null && Number.isFinite(consumedTokens) && consumedTokens > 0) {
    account.quotaRemainingTokens = Math.max(0, account.quotaRemainingTokens - Math.trunc(consumedTokens));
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
  normalizeQuotaWindow(account, now);
  const hasRemainingRequests =
    typeof signal.remainingRequests === 'number' && Number.isSafeInteger(signal.remainingRequests) && signal.remainingRequests >= 0;
  const hasRemainingTokens =
    typeof signal.remainingTokens === 'number' && Number.isSafeInteger(signal.remainingTokens) && signal.remainingTokens >= 0;
  const hasLimitRequests = typeof signal.limitRequests === 'number' && Number.isSafeInteger(signal.limitRequests) && signal.limitRequests > 0;
  const hasLimitTokens = typeof signal.limitTokens === 'number' && Number.isSafeInteger(signal.limitTokens) && signal.limitTokens > 0;
  const hasResetAt = typeof signal.resetAtMs === 'number' && Number.isFinite(signal.resetAtMs) && signal.resetAtMs > now;
  const remainingRequests = hasRemainingRequests ? Math.trunc(signal.remainingRequests as number) : undefined;
  const remainingTokens = hasRemainingTokens ? Math.trunc(signal.remainingTokens as number) : undefined;
  const limitRequests = hasLimitRequests ? signal.limitRequests : undefined;
  const limitTokens = hasLimitTokens ? signal.limitTokens : undefined;
  const knownRequestLimit = limitRequests ?? account.quotaLimitRequests;
  const knownTokenLimit = limitTokens ?? account.quotaLimitTokens;
  if (!hasRemainingRequests && !hasRemainingTokens && !hasLimitRequests && !hasLimitTokens && !hasResetAt) return false;
  if (now < account.quotaLastObservedAt) return false;
  if (
    (remainingRequests !== undefined && knownRequestLimit !== null && knownRequestLimit !== undefined && remainingRequests > knownRequestLimit) ||
    (remainingTokens !== undefined && knownTokenLimit !== null && knownTokenLimit !== undefined && remainingTokens > knownTokenLimit) ||
    (limitRequests !== undefined && account.quotaRemainingRequests !== null && account.quotaRemainingRequests > limitRequests) ||
    (limitTokens !== undefined && account.quotaRemainingTokens !== null && account.quotaRemainingTokens > limitTokens)
  ) {
    return false;
  }
  if (limitRequests !== undefined) account.quotaLimitRequests = limitRequests;
  if (limitTokens !== undefined) account.quotaLimitTokens = limitTokens;
  account.quotaLastObservedAt = now;
  if (remainingRequests !== undefined) {
    const reported = remainingRequests;
    if (
      currentReservation?.accountId === accountId &&
      !currentReservation.released &&
      !currentReservation.settled &&
      !currentReservation.quotaReported &&
      currentReservation.quotaReserved > 0 &&
      account.quotaUnreportedInFlight > 0
    ) {
      currentReservation.quotaReported = true;
      account.quotaUnreportedInFlight--;
    }
    account.quotaRemainingRequests = Math.max(0, reported - account.quotaUnreportedInFlight);
  }
  if (remainingTokens !== undefined) {
    account.quotaRemainingTokens = remainingTokens;
  }
  if (hasResetAt) {
    account.quotaResetAt = signal.resetAtMs as number;
  } else if (account.quotaResetAt <= now && (signal.remainingRequests === 0 || signal.remainingTokens === 0)) {
    account.quotaResetAt = 0;
  }
  if (typeof signal.source === 'string' && signal.source) account.quotaSource = signal.source;

  const remaining = remainingRequests ?? remainingTokens;
  if (remaining === undefined) return true;
  const tails = [quotaTailRatio(remainingRequests, limitRequests), quotaTailRatio(remainingTokens, limitTokens)].filter(
    (tail): tail is number => tail !== null,
  );
  if (tails.length === 0) return true;
  const worstTail = Math.min(...tails);
  const exhausted = tails.some((tail) => tail === 0);
  if (exhausted && account.quotaResetAt > now) {
    account.quotaState = 'exhausted_until';
  } else if (exhausted || worstTail <= 0.1) {
    account.quotaState = 'near_limit';
    if (account.quotaResetAt <= now) {
      if (remainingRequests === 0) account.quotaRemainingRequests = null;
      if (remainingTokens === 0) account.quotaRemainingTokens = null;
    }
  } else {
    account.quotaState = 'normal';
    if (account.quotaResetAt <= now) account.quotaResetAt = 0;
  }
  return true;
}

function quotaTailRatio(remaining: number | undefined, limit: number | undefined): number | null {
  if (typeof remaining !== 'number' || !Number.isFinite(remaining)) return null;
  if (typeof limit === 'number' && Number.isFinite(limit) && limit > 0) return remaining / limit;
  if (remaining <= 0) return 0;
  if (remaining <= 1) return 0.1;
  return 1;
}
