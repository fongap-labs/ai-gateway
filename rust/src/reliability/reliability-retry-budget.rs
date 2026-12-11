use super::FailureKind;

pub const RETRY_BUDGET_RATIO: f64 = 0.2;
pub const RETRY_INDEPENDENT_KEY_RATIO: f64 = 0.4;
pub const RETRY_BUDGET_MIN: u32 = 3;
pub const RETRY_DOMAIN_EXPANSION_PER_KEY: u32 = 1;
pub const RETRY_DOMAIN_EXPANSION_MAX: u32 = 8;

const SPECULATIVE_RETRY_AFTER: [FailureKind; 7] = [
    FailureKind::Server,
    FailureKind::Network,
    FailureKind::HeadersTimeout,
    FailureKind::FirstEventTimeout,
    FailureKind::StreamInterrupted,
    FailureKind::NonJsonBody,
    FailureKind::Empty200,
];

const FAILURE_PRESSURE: [(FailureKind, f64); 7] = [
    (FailureKind::Server, 0.2),
    (FailureKind::Network, 0.35),
    (FailureKind::HeadersTimeout, 0.4),
    (FailureKind::FirstEventTimeout, 0.4),
    (FailureKind::StreamInterrupted, 0.5),
    (FailureKind::NonJsonBody, 0.65),
    (FailureKind::Empty200, 0.65),
];

#[derive(Debug, Clone, Default)]
pub struct RetryBudgetSignals {
    pub failure_kind: Option<FailureKind>,
    pub remaining_free_capacity_fraction: Option<f64>,
    pub retry_success_probability: Option<f64>,
    pub retry_success_confidence: Option<f64>,
    pub remaining_deadline_ms: Option<u32>,
    pub expected_attempt_ms: Option<u32>,
    pub dispatch_amplification: Option<f64>,
}

fn clamp01(value: f64) -> f64 {
    if value.is_finite() {
        value.max(0.0).min(1.0)
    } else {
        0.0
    }
}

fn valid_unit(value: Option<f64>) -> Option<f64> {
    value.filter(|v| v.is_finite() && (0.0..=1.0).contains(v))
}

fn pressure_of_kind(kind: FailureKind) -> f64 {
    FAILURE_PRESSURE
        .iter()
        .find(|(candidate, _)| *candidate == kind)
        .map(|(_, pressure)| *pressure)
        .unwrap_or(0.5)
}

pub fn is_speculative_retry_after(kind: FailureKind) -> bool {
    SPECULATIVE_RETRY_AFTER.contains(&kind)
}

pub fn retry_budget_multiplier(signals: &RetryBudgetSignals, active: u32, retrying: u32) -> f64 {
    let mut weighted: Vec<(f64, f64)> = Vec::new();
    if let Some(kind) = signals.failure_kind.filter(|kind| is_speculative_retry_after(*kind)) {
        weighted.push((0.2, pressure_of_kind(kind)));
    }
    if let Some(probability) = valid_unit(signals.retry_success_probability) {
        let confidence = valid_unit(signals.retry_success_confidence).unwrap_or(1.0);
        let effective = 0.5 + (probability - 0.5) * confidence;
        weighted.push((0.25, 1.0 - effective));
    }
    if let Some(free) = valid_unit(signals.remaining_free_capacity_fraction) {
        weighted.push((0.2, 1.0 - free));
    }
    if active > 0 {
        weighted.push((0.15, clamp01(f64::from(retrying) / f64::from(active))));
    }
    if let Some(deadline) = signals.remaining_deadline_ms.filter(|ms| *ms > 0) {
        let expected = signals.expected_attempt_ms.filter(|ms| *ms > 0).unwrap_or(500);
        weighted.push((0.15, clamp01(1.0 - f64::from(deadline) / f64::from(expected))));
    }
    if let Some(amplification) = signals.dispatch_amplification.filter(|value| value.is_finite()) {
        weighted.push((0.1, clamp01(amplification - 1.0)));
    }
    let weight_total: f64 = weighted.iter().map(|(weight, _)| weight).sum();
    if weight_total == 0.0 {
        return 1.0;
    }
    let pressure: f64 = weighted.iter().map(|(weight, value)| weight * value).sum::<f64>() / weight_total;
    (1.0 - 0.65 * pressure).max(0.35)
}

pub fn hard_lane_limit(active: u32, is_independent_key: bool) -> u32 {
    let ratio = if is_independent_key { RETRY_INDEPENDENT_KEY_RATIO } else { RETRY_BUDGET_RATIO };
    (f64::from(active) * ratio).ceil().max(f64::from(RETRY_BUDGET_MIN)) as u32
}

pub fn domain_expansion(active: u32, is_independent_key: bool, independent_domain_count: u32) -> u32 {
    if !is_independent_key {
        return 0;
    }
    let count = independent_domain_count.min(RETRY_DOMAIN_EXPANSION_MAX);
    let expansion = count * RETRY_DOMAIN_EXPANSION_PER_KEY;
    expansion
        .min(active.saturating_sub(hard_lane_limit(active, false)))
        .min(active.saturating_sub(max_retrying(active, 0, &RetryBudgetSignals::default(), false)))
}

pub fn max_retrying(active: u32, retrying: u32, signals: &RetryBudgetSignals, is_independent_key: bool) -> u32 {
    let lane = hard_lane_limit(active, is_independent_key);
    let scale = retry_budget_multiplier(signals, active, retrying);
    (f64::from(lane) * scale).ceil().max(f64::from(RETRY_BUDGET_MIN)) as u32
}

pub fn can_acquire(
    active: u32,
    retrying: u32,
    signals: &RetryBudgetSignals,
    is_independent_key: bool,
    independent_domain_count: u32,
) -> bool {
    let limit = max_retrying(active, retrying, signals, is_independent_key);
    let expansion = domain_expansion(active, is_independent_key, independent_domain_count);
    retrying < limit.saturating_add(expansion)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn no_signals_keep_neutral_multiplier() {
        assert_eq!(retry_budget_multiplier(&RetryBudgetSignals::default(), 0, 0), 1.0);
        assert_eq!(retry_budget_multiplier(&RetryBudgetSignals::default(), 10, 0), 1.0);
    }

    #[test]
    fn speculative_pressure_reduces_budget_by_kind() {
        let mut signals = RetryBudgetSignals::default();
        signals.failure_kind = Some(FailureKind::Server);
        let server = retry_budget_multiplier(&signals, 100, 10);
        signals.failure_kind = Some(FailureKind::NonJsonBody);
        let non_json = retry_budget_multiplier(&signals, 100, 10);
        assert!(server > non_json);
        assert!(server < 1.0);
    }

    #[test]
    fn low_success_probability_reduces_budget() {
        let mut signals = RetryBudgetSignals::default();
        signals.retry_success_probability = Some(0.05);
        signals.retry_success_confidence = Some(1.0);
        let low = retry_budget_multiplier(&signals, 100, 10);
        signals.retry_success_probability = Some(0.95);
        let high = retry_budget_multiplier(&signals, 100, 10);
        assert!(low < high);
    }

    #[test]
    fn capacity_deadline_and_amplification_add_pressure() {
        let mut signals = RetryBudgetSignals::default();
        let baseline = retry_budget_multiplier(&signals, 100, 10);
        signals.remaining_free_capacity_fraction = Some(0.0);
        assert!(retry_budget_multiplier(&signals, 100, 10) < baseline);
        signals.remaining_free_capacity_fraction = None;
        signals.remaining_deadline_ms = Some(10);
        signals.expected_attempt_ms = Some(500);
        assert!(retry_budget_multiplier(&signals, 100, 10) < baseline);
        signals.remaining_deadline_ms = None;
        signals.dispatch_amplification = Some(2.0);
        assert!(retry_budget_multiplier(&signals, 100, 10) < baseline);
    }

    #[test]
    fn multiplier_has_hard_floor() {
        let mut signals = RetryBudgetSignals::default();
        signals.failure_kind = Some(FailureKind::NonJsonBody);
        signals.remaining_free_capacity_fraction = Some(0.0);
        signals.retry_success_probability = Some(0.0);
        signals.dispatch_amplification = Some(4.0);
        assert!(retry_budget_multiplier(&signals, 100, 100) >= 0.35);
    }

    #[test]
    fn lane_limits_use_different_ratios() {
        assert_eq!(hard_lane_limit(100, false), 20);
        assert_eq!(hard_lane_limit(100, true), 40);
        assert_eq!(hard_lane_limit(1, false), 3);
    }

    #[test]
    fn independent_domain_expansion_is_bounded() {
        assert_eq!(domain_expansion(100, false, 8), 0);
        assert_eq!(domain_expansion(100, true, 8), 8);
        assert!(domain_expansion(20, true, 8) <= 20);
    }

    #[test]
    fn slot_admission_stops_at_dynamic_limit() {
        let signals = RetryBudgetSignals::default();
        assert!(can_acquire(100, 0, &signals, false, 0));
        assert!(!can_acquire(100, 20, &signals, false, 0));
        assert!(can_acquire(100, 20, &signals, true, 8));
    }
}
