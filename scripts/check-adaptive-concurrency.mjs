#!/usr/bin/env node
import assert from 'node:assert/strict';
import {
  __resetAdaptiveConcurrencyForTests,
  recordConcurrencyCongestion,
  recordConcurrencyDenial,
  releaseConcurrencySlot,
  snapshotConcurrencyDomain,
  tryAcquireConcurrencySlot,
} from '../src/reliability/adaptive-concurrency.ts';

__resetAdaptiveConcurrencyForTests();
const now = 1_000_000;
const scope = 'credential-domain';
const id = 'credential-a';

for (let index = 0; index < 520; index++) {
  assert.equal(tryAcquireConcurrencySlot(scope, id, now), true, 'unknown capacity remains fail-open');
}
assert.equal(snapshotConcurrencyDomain(scope, id)?.softLimit, null, 'unknown capacity does not create a hard cap');
assert.equal(snapshotConcurrencyDomain(scope, id)?.active, 520);
for (let index = 0; index < 520; index++) releaseConcurrencySlot(scope, id, 'neutral', now + 1);

assert.equal(tryAcquireConcurrencySlot('node', 'configured', now, 2), true);
assert.equal(tryAcquireConcurrencySlot('node', 'configured', now, 2), true);
assert.equal(tryAcquireConcurrencySlot('node', 'configured', now, 2), false, 'configured hard limits remain enforced');
releaseConcurrencySlot('node', 'configured', 'neutral', now + 1);
releaseConcurrencySlot('node', 'configured', 'neutral', now + 1);

for (let index = 0; index < 8; index++) assert.equal(tryAcquireConcurrencySlot(scope, id, now + 2), true);
releaseConcurrencySlot(scope, id, 'failure', now + 3);
recordConcurrencyCongestion(scope, id, now + 3);
assert.equal(snapshotConcurrencyDomain(scope, id)?.softLimit, 4, 'explicit congestion halves the observed in-flight limit');
assert.equal(snapshotConcurrencyDomain(scope, id)?.congestionCount, 1);
assert.equal(snapshotConcurrencyDomain(scope, id)?.recoveryUntilMs, now + 3 + 60_000);
for (let index = 0; index < 7; index++) releaseConcurrencySlot(scope, id, 'neutral', now + 4);
assert.equal(snapshotConcurrencyDomain(scope, id)?.active, 0);
assert.equal(tryAcquireConcurrencySlot(scope, id, now + 5), true, 'recovery admits below the learned limit');
releaseConcurrencySlot(scope, id, 'success', now + 5);
assert.equal(snapshotConcurrencyDomain(scope, id)?.softLimit, 4, 'recovery window prevents immediate increase');

for (let index = 0; index < 8; index++) {
  assert.equal(tryAcquireConcurrencySlot(scope, id, now + 70_000), true);
  releaseConcurrencySlot(scope, id, 'success', now + 70_001);
}
assert.equal(snapshotConcurrencyDomain(scope, id)?.softLimit, 5, 'stable successes increase the limit additively');

assert.equal(tryAcquireConcurrencySlot('model', 'model-a', now + 80_000), true);
releaseConcurrencySlot('model', 'model-a', 'success', now + 80_001, 100);
for (let index = 0; index < 3; index++) {
  assert.equal(tryAcquireConcurrencySlot('model', 'model-a', now + 80_002 + index), true);
  assert.equal(tryAcquireConcurrencySlot('model', 'model-a', now + 80_002 + index), true);
  releaseConcurrencySlot('model', 'model-a', 'success', now + 80_003 + index, 200);
  releaseConcurrencySlot('model', 'model-a', 'neutral', now + 80_003 + index);
}
assert.equal(snapshotConcurrencyDomain('model', 'model-a')?.softLimit, 1, 'sustained latency growth under concurrency reduces the limit');

recordConcurrencyDenial('provider', 'provider-a', now + 90_000);
assert.equal(snapshotConcurrencyDomain('provider', 'provider-a')?.denied, 1);
assert.equal(releaseConcurrencySlot(scope, id, 'failure', now + 90_001), false, 'duplicate release cannot make active negative');
assert.equal(snapshotConcurrencyDomain('provider', 'provider-a')?.active, 0);

console.log('adaptive concurrency regression passed');
