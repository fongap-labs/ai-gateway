pub const RETRY_BUDGET_RATIO: f64 = 0.2;
pub const RETRY_INDEPENDENT_KEY_RATIO: f64 = 0.4;
pub const RETRY_BUDGET_MIN: u32 = 3;
pub const RETRY_DOMAIN_EXPANSION_PER_KEY: u32 = 1;
pub const RETRY_DOMAIN_EXPANSION_MAX: u32 = 8;

pub fn hard_lane_limit(active: u32, is_independent_key: bool) -> u32 {
    let ratio = if is_independent_key {
        RETRY_INDEPENDENT_KEY_RATIO
    } else {
        RETRY_BUDGET_RATIO
    };
    (f64::from(active) * ratio)
        .ceil()
        .max(f64::from(RETRY_BUDGET_MIN)) as u32
}

pub fn domain_expansion(
    active: u32,
    is_independent_key: bool,
    independent_domain_count: u32,
) -> u32 {
    if !is_independent_key {
        return 0;
    }
    let expansion =
        independent_domain_count.min(RETRY_DOMAIN_EXPANSION_MAX) * RETRY_DOMAIN_EXPANSION_PER_KEY;
    expansion.min(active.saturating_sub(hard_lane_limit(active, is_independent_key)))
}

fn clamp01(value: f64) -> f64 {
    if value.is_finite() {
        value.clamp(0.0, 1.0)
    } else {
        0.0
    }
}

fn add_weighted_pressure(
    weighted_sum: &mut f64,
    weight_total: &mut f64,
    weight: f64,
    pressure: f64,
) {
    *weighted_sum += weight * pressure;
    *weight_total += weight;
}

fn adaptive_multiplier(
    active: u32,
    retrying: u32,
    has_signals: bool,
    failure_kind: u32,
    retry_success_probability: f64,
    retry_success_confidence: f64,
    remaining_capacity: f64,
    remaining_deadline_ms: f64,
    expected_attempt_ms: f64,
    dispatch_amplification: f64,
) -> f64 {
    if !has_signals {
        return 1.0;
    }

    let mut weighted_sum = 0.0;
    let mut weight_total = 0.0;
    let failure_pressure = match failure_kind {
        1 => Some(0.2),
        2 => Some(0.35),
        3 | 4 => Some(0.4),
        5 => Some(0.5),
        6 | 7 => Some(0.65),
        _ => None,
    };
    if let Some(pressure) = failure_pressure {
        add_weighted_pressure(&mut weighted_sum, &mut weight_total, 0.2, pressure);
    }

    if retry_success_probability.is_finite() && (0.0..=1.0).contains(&retry_success_probability) {
        let confidence = if retry_success_confidence.is_finite()
            && (0.0..=1.0).contains(&retry_success_confidence)
        {
            retry_success_confidence
        } else {
            1.0
        };
        let effective_probability = 0.5 + (retry_success_probability - 0.5) * confidence;
        add_weighted_pressure(
            &mut weighted_sum,
            &mut weight_total,
            0.25,
            1.0 - effective_probability,
        );
    }

    if remaining_capacity.is_finite() && (0.0..=1.0).contains(&remaining_capacity) {
        add_weighted_pressure(
            &mut weighted_sum,
            &mut weight_total,
            0.2,
            1.0 - remaining_capacity,
        );
    }

    if active > 0 {
        add_weighted_pressure(
            &mut weighted_sum,
            &mut weight_total,
            0.15,
            clamp01(f64::from(retrying) / f64::from(active)),
        );
    }

    if remaining_deadline_ms.is_finite() && remaining_deadline_ms >= 0.0 {
        let expected = if expected_attempt_ms.is_finite() && expected_attempt_ms > 0.0 {
            expected_attempt_ms
        } else {
            500.0
        };
        add_weighted_pressure(
            &mut weighted_sum,
            &mut weight_total,
            0.15,
            clamp01(1.0 - remaining_deadline_ms / expected),
        );
    }

    if dispatch_amplification.is_finite() {
        add_weighted_pressure(
            &mut weighted_sum,
            &mut weight_total,
            0.1,
            clamp01(dispatch_amplification - 1.0),
        );
    }

    if weight_total == 0.0 {
        return 1.0;
    }
    let pressure = weighted_sum / weight_total;
    (1.0 - 0.65 * pressure).max(0.35)
}

pub fn adaptive_limit(
    active: u32,
    retrying: u32,
    is_independent_key: bool,
    independent_domain_count: u32,
    has_signals: bool,
    failure_kind: u32,
    retry_success_probability: f64,
    retry_success_confidence: f64,
    remaining_capacity: f64,
    remaining_deadline_ms: f64,
    expected_attempt_ms: f64,
    dispatch_amplification: f64,
) -> u32 {
    let hard_limit = hard_lane_limit(active, is_independent_key);
    let multiplier = adaptive_multiplier(
        active,
        retrying,
        has_signals,
        failure_kind,
        retry_success_probability,
        retry_success_confidence,
        remaining_capacity,
        remaining_deadline_ms,
        expected_attempt_ms,
        dispatch_amplification,
    );
    let adaptive_limit = (f64::from(hard_limit) * multiplier)
        .ceil()
        .max(f64::from(RETRY_BUDGET_MIN)) as u32;
    let expansion = domain_expansion(active, is_independent_key, independent_domain_count)
        .min(active.saturating_sub(adaptive_limit));
    adaptive_limit.saturating_add(expansion)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lane_limits_use_gateway_ratios_and_floor() {
        assert_eq!(hard_lane_limit(100, false), 20);
        assert_eq!(hard_lane_limit(100, true), 40);
        assert_eq!(hard_lane_limit(1, false), RETRY_BUDGET_MIN);
    }

    #[test]
    fn domain_expansion_is_independent_and_bounded() {
        assert_eq!(domain_expansion(100, false, 8), 0);
        assert_eq!(domain_expansion(100, true, 8), 8);
        assert_eq!(domain_expansion(20, true, 100), 8);
        assert!(domain_expansion(4, true, 8) <= 4);
    }

    #[test]
    fn adaptive_limits_match_signal_weighting_and_capacity_caps() {
        assert_eq!(
            adaptive_limit(100, 0, false, 0, true, 1, 0.9, 1.0, 0.9, 1_000.0, 500.0, 1.0),
            19
        );
        assert_eq!(
            adaptive_limit(100, 0, false, 0, true, 1, 0.1, 1.0, 0.1, 1_000.0, 500.0, 1.0),
            15
        );
        assert_eq!(
            adaptive_limit(
                100,
                0,
                true,
                8,
                true,
                0,
                f64::NAN,
                f64::NAN,
                f64::NAN,
                f64::NAN,
                f64::NAN,
                f64::NAN
            ),
            48
        );
        assert_eq!(
            adaptive_limit(
                10,
                0,
                true,
                8,
                false,
                0,
                f64::NAN,
                f64::NAN,
                f64::NAN,
                f64::NAN,
                f64::NAN,
                f64::NAN
            ),
            10
        );
    }
}
