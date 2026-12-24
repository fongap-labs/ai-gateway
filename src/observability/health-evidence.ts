export type NodeHealthEvidence = Readonly<{
  status: string;
  total_successes: number;
}>;

export function summarizeHealthEvidence(endpoints: ReadonlyArray<NodeHealthEvidence>, configuredEligible: number) {
  let cooling = 0;
  let disabled = 0;
  let observedHealthy = 0;
  let observedResponsive = 0;
  let unknown = 0;
  for (const endpoint of endpoints) {
    const { status, total_successes } = endpoint;
    const isCooling = status === 'cooldown' || status === 'cooling_down';
    const isDisabled = status === 'disabled';
    const isBlocked = isCooling || isDisabled;
    if (isCooling) cooling++;
    if (isDisabled) disabled++;
    if (total_successes > 0 && !isBlocked) observedHealthy++;
    if (status === 'observed_healthy' || (status === 'active' && total_successes > 0)) observedResponsive++;
    if (total_successes === 0 && !isBlocked) unknown++;
  }
  const configuredWithoutAccountBlock = Math.max(0, configuredEligible - cooling - disabled);
  return { cooling, disabled, observedHealthy, observedResponsive, unknown, configuredWithoutAccountBlock };
}
