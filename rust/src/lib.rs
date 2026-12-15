pub mod reliability;
pub mod stream;

const KIND_SERVER: u32 = 6;
const ACTION_ROTATE: u32 = 1;
const COUNTED: u32 = 1 << 16;

#[no_mangle]
pub extern "C" fn gateway_classify(status: u16) -> u32 {
    if (500..=599).contains(&status) {
        KIND_SERVER | (ACTION_ROTATE << 8) | COUNTED
    } else {
        0
    }
}

#[no_mangle]
pub extern "C" fn gateway_retry_limit(
    active: u32,
    retrying: u32,
    independent_key_flag: u32,
    independent_domain_count: u32,
    has_signals_flag: u32,
    failure_kind: u32,
    retry_success_probability: f64,
    retry_success_confidence: f64,
    remaining_capacity: f64,
    remaining_deadline_ms: f64,
    expected_attempt_ms: f64,
    dispatch_amplification: f64,
) -> u32 {
    reliability::retry::adaptive_limit(
        active,
        retrying,
        independent_key_flag != 0,
        independent_domain_count,
        has_signals_flag != 0,
        failure_kind,
        retry_success_probability,
        retry_success_confidence,
        remaining_capacity,
        remaining_deadline_ms,
        expected_attempt_ms,
        dispatch_amplification,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn server_status_returns_compact_classification_flags() {
        let code = gateway_classify(503);
        assert_eq!(code & 0xff, KIND_SERVER);
        assert_eq!((code >> 8) & 0xff, ACTION_ROTATE);
        assert_ne!(code & COUNTED, 0);
    }

    #[test]
    fn other_statuses_do_not_claim_server_failure() {
        for status in [200, 400, 429, 499, 600] {
            assert_eq!(gateway_classify(status), 0);
        }
    }

    #[test]
    fn retry_budget_matches_gateway_limits() {
        let missing = f64::NAN;
        assert_eq!(
            gateway_retry_limit(
                100, 0, 0, 0, 0, 0, missing, missing, missing, missing, missing, missing
            ),
            20
        );
        assert_eq!(
            gateway_retry_limit(
                100, 20, 1, 8, 0, 0, missing, missing, missing, missing, missing, missing
            ),
            48
        );
    }

    #[test]
    fn adaptive_retry_budget_uses_gateway_observation_signals() {
        let missing = f64::NAN;
        let favorable = gateway_retry_limit(100, 0, 0, 0, 1, 1, 0.9, 1.0, 0.9, 1_000.0, 500.0, 1.0);
        let unfavorable =
            gateway_retry_limit(100, 0, 0, 0, 1, 1, 0.1, 1.0, 0.1, 1_000.0, 500.0, 1.0);
        let absent_observations = gateway_retry_limit(
            100, 0, 0, 0, 1, 0, missing, missing, missing, missing, missing, missing,
        );
        assert!(favorable > unfavorable);
        assert_eq!(absent_observations, 20);
    }
}
