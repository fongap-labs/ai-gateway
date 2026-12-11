use std::collections::HashMap;

pub const CIRCUIT_FAILURE_THRESHOLD: u32 = 3;
pub const CIRCUIT_OPEN_MS: u64 = 30_000;
pub const COOLDOWN_JITTER_FACTOR: f64 = 0.1;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CircuitState {
    Closed,
    Open,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Availability {
    Available,
    Cooling,
    Probe,
}

#[derive(Debug, Clone)]
pub struct NodeState {
    pub active_requests: u32,
    pub consecutive_failures: u32,
    pub circuit_state: CircuitState,
    pub cooldown_until_ms: u64,
}

impl Default for NodeState {
    fn default() -> Self {
        Self {
            active_requests: 0,
            consecutive_failures: 0,
            circuit_state: CircuitState::Closed,
            cooldown_until_ms: 0,
        }
    }
}

pub fn jitter_cooldown_ms(cooldown_ms: u32, random_unit: f64) -> u32 {
    if cooldown_ms == 0 {
        return 0;
    }
    let unit = random_unit.clamp(0.0, 1.0);
    let delta = f64::from(cooldown_ms) * COOLDOWN_JITTER_FACTOR;
    (f64::from(cooldown_ms) + (unit * 2.0 - 1.0) * delta).round().max(0.0) as u32
}

#[derive(Debug, Default)]
pub struct NodeStateStore {
    states: HashMap<String, NodeState>,
}

impl NodeStateStore {
    pub fn availability(&self, node_id: &str, now_ms: u64) -> Availability {
        let Some(state) = self.states.get(node_id) else {
            return Availability::Available;
        };
        if state.cooldown_until_ms > now_ms {
            return Availability::Cooling;
        }
        if state.circuit_state == CircuitState::Open {
            return Availability::Probe;
        }
        Availability::Available
    }

    pub fn acquire_slot(&mut self, node_id: &str, now_ms: u64) -> bool {
        if self.availability(node_id, now_ms) == Availability::Cooling {
            return false;
        }
        let state = self.states.entry(node_id.to_string()).or_default();
        if state.circuit_state == CircuitState::Open {
            state.circuit_state = CircuitState::Closed;
        }
        state.active_requests += 1;
        true
    }

    pub fn release_slot(&mut self, node_id: &str) {
        if let Some(state) = self.states.get_mut(node_id) {
            state.active_requests = state.active_requests.saturating_sub(1);
        }
    }

    pub fn record_success(&mut self, node_id: &str, now_ms: u64) {
        let state = self.states.entry(node_id.to_string()).or_default();
        state.active_requests = state.active_requests.saturating_sub(1);
        state.consecutive_failures = 0;
        state.circuit_state = CircuitState::Closed;
        state.cooldown_until_ms = 0;
        let _ = now_ms;
    }

    pub fn record_failure(
        &mut self,
        node_id: &str,
        cooldown_ms: u32,
        has_explicit_retry_after: bool,
        is_counted: bool,
        random_unit: f64,
        now_ms: u64,
    ) {
        let state = self.states.entry(node_id.to_string()).or_default();
        state.active_requests = state.active_requests.saturating_sub(1);
        if cooldown_ms > 0 {
            let effective = if has_explicit_retry_after {
                cooldown_ms
            } else {
                jitter_cooldown_ms(cooldown_ms, random_unit)
            };
            state.cooldown_until_ms = now_ms + u64::from(effective);
        }
        if is_counted {
            state.consecutive_failures += 1;
            if state.consecutive_failures >= CIRCUIT_FAILURE_THRESHOLD {
                state.circuit_state = CircuitState::Open;
                state.cooldown_until_ms = now_ms + CIRCUIT_OPEN_MS;
            }
        }
    }

    pub fn cooldown_remaining_ms(&self, node_id: &str, now_ms: u64) -> u32 {
        let Some(state) = self.states.get(node_id) else {
            return 0;
        };
        state.cooldown_until_ms.saturating_sub(now_ms) as u32
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn jitter_stays_within_ten_percent() {
        assert_eq!(jitter_cooldown_ms(0, 0.5), 0);
        assert!(jitter_cooldown_ms(1_000, 0.0) >= 900);
        assert!(jitter_cooldown_ms(1_000, 1.0) <= 1_100);
    }

    #[test]
    fn cooling_node_refuses_slot_until_deadline() {
        let mut store = NodeStateStore::default();
        assert!(store.acquire_slot("n1", 1_000));
        store.record_failure("n1", 5_000, true, false, 0.5, 1_000);
        assert_eq!(store.availability("n1", 1_000), Availability::Cooling);
        assert!(!store.acquire_slot("n1", 1_000));
        assert_eq!(store.availability("n1", 6_001), Availability::Available);
        assert!(store.acquire_slot("n1", 6_001));
    }

    #[test]
    fn counted_failures_open_circuit_then_success_closes() {
        let mut store = NodeStateStore::default();
        for now in [100, 200, 300] {
            assert!(store.acquire_slot("n2", now));
            store.record_failure("n2", 0, false, true, 0.5, now);
        }
        assert_eq!(store.availability("n2", 301), Availability::Cooling);
        assert_eq!(store.availability("n2", 30_301), Availability::Probe);
        assert!(store.acquire_slot("n2", 30_301));
        store.record_success("n2", 30_302);
        assert_eq!(store.availability("n2", 30_303), Availability::Available);
    }

    #[test]
    fn uncounted_failures_do_not_open_circuit() {
        let mut store = NodeStateStore::default();
        for now in [100, 200, 300, 400] {
            assert!(store.acquire_slot("n3", now));
            store.record_failure("n3", 0, false, false, 0.5, now);
        }
        assert_eq!(store.availability("n3", 401), Availability::Available);
    }

    #[test]
    fn cooldown_remaining_is_bounded() {
        let mut store = NodeStateStore::default();
        store.record_failure("n4", 7_000, true, false, 0.5, 1_000);
        assert_eq!(store.cooldown_remaining_ms("n4", 1_000), 7_000);
        assert_eq!(store.cooldown_remaining_ms("n4", 9_000), 0);
        assert_eq!(store.cooldown_remaining_ms("missing", 1_000), 0);
    }
}
