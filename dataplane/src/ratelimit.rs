use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, RwLock};
use std::time::{Duration, Instant};

pub const BURST_MIN: i64 = 64 * 1024;
pub const BURST_MAX: i64 = 1024 * 1024;
pub const WAIT_CHUNK: usize = 16 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RateDirection {
    In,
    Out,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct RateKey {
    scope: String,
    direction: RateDirection,
}

pub fn rate_burst(bytes_per_second: i64) -> i64 {
    if bytes_per_second <= 0 {
        return BURST_MIN;
    }
    (bytes_per_second / 10).clamp(BURST_MIN, BURST_MAX)
}

struct BucketState {
    bytes_per_second: i64,
    burst: f64,
    tokens: f64,
    last_refill: Instant,
    generation: u64,
    closed: bool,
    refs: usize,
}

pub struct SharedRateLimiter {
    state: Mutex<BucketState>,
    cv: Condvar,
}

impl SharedRateLimiter {
    fn new(bytes_per_second: i64) -> Self {
        let burst = rate_burst(bytes_per_second) as f64;
        Self {
            state: Mutex::new(BucketState {
                bytes_per_second,
                burst,
                tokens: burst,
                last_refill: Instant::now(),
                generation: 1,
                closed: false,
                refs: 0,
            }),
            cv: Condvar::new(),
        }
    }

    pub fn set_rate(&self, bytes_per_second: i64) {
        let bps = bytes_per_second.max(0);
        let burst = rate_burst(bps) as f64;
        let mut st = self.state.lock().unwrap();
        if st.bytes_per_second == bps && (st.burst - burst).abs() < 0.5 {
            return;
        }
        Self::refill_locked(&mut st, Instant::now());
        st.bytes_per_second = bps;
        st.burst = burst;
        if st.tokens > burst {
            st.tokens = burst;
        }
        st.generation = st.generation.wrapping_add(1);
        self.cv.notify_all();
    }

    fn cancel_waiters(&self) {
        let mut st = self.state.lock().unwrap();
        st.closed = true;
        st.generation = st.generation.wrapping_add(1);
        self.cv.notify_all();
    }

    fn refill_locked(st: &mut BucketState, now: Instant) {
        if now > st.last_refill && st.bytes_per_second > 0 {
            let elapsed = now.duration_since(st.last_refill).as_secs_f64();
            st.tokens = (st.tokens + elapsed * (st.bytes_per_second as f64)).min(st.burst);
            st.last_refill = now;
        } else if now > st.last_refill {
            st.last_refill = now;
        }
    }

    pub fn wait(&self, bytes: usize, stop: &AtomicBool, slot_gen: &AtomicBool) -> Result<(), bool> {
        let mut remaining = bytes;
        while remaining > 0 {
            let chunk = remaining.min(WAIT_CHUNK);
            let need = chunk as f64;
            let mut st = self.state.lock().unwrap();
            loop {
                if stop.load(Ordering::Acquire) {
                    return Err(false);
                }
                if slot_gen.load(Ordering::Acquire) || st.closed {
                    return Err(true);
                }
                if st.bytes_per_second <= 0 {
                    break;
                }
                let now = Instant::now();
                Self::refill_locked(&mut st, now);
                if st.tokens >= need {
                    st.tokens -= need;
                    break;
                }
                let deficit = need - st.tokens;
                let wait_secs = deficit / (st.bytes_per_second as f64);
                let dur = Duration::from_secs_f64(wait_secs.clamp(0.0005, 0.25));
                let (next_st, _) = self.cv.wait_timeout(st, dur).unwrap();
                st = next_st;
            }
            drop(st);
            remaining -= chunk;
        }
        Ok(())
    }
}

#[derive(Default)]
pub struct RateLimiterRegistry {
    map: Mutex<HashMap<RateKey, Arc<SharedRateLimiter>>>,
}

impl RateLimiterRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn acquire(&self, scope: &str, direction: RateDirection, bytes_per_second: i64) -> Option<Arc<SharedRateLimiter>> {
        if bytes_per_second <= 0 {
            return None;
        }
        let key = RateKey {
            scope: scope.to_string(),
            direction,
        };
        let mut guard = self.map.lock().unwrap();
        let entry = guard
            .entry(key)
            .or_insert_with(|| Arc::new(SharedRateLimiter::new(bytes_per_second)))
            .clone();
        entry.set_rate(bytes_per_second);
        {
            let mut st = entry.state.lock().unwrap();
            st.refs += 1;
            st.closed = false;
        }
        Some(entry)
    }

    pub fn release(&self, scope: &str, direction: RateDirection, limiter: Option<Arc<SharedRateLimiter>>) {
        let Some(lim) = limiter else {
            return;
        };
        let key = RateKey {
            scope: scope.to_string(),
            direction,
        };
        let should_cancel = {
            let mut guard = self.map.lock().unwrap();
            let same = guard.get(&key).map(|cur| Arc::ptr_eq(cur, &lim)).unwrap_or(false);
            if !same {
                false
            } else {
                let mut st = lim.state.lock().unwrap();
                if st.refs > 0 {
                    st.refs -= 1;
                }
                let empty = st.refs == 0;
                drop(st);
                if empty {
                    guard.remove(&key);
                }
                empty
            }
        };
        if should_cancel {
            lim.cancel_waiters();
        }
    }
}

struct GuardRateSlots {
    scope: String,
    rate_in: Option<Arc<SharedRateLimiter>>,
    rate_out: Option<Arc<SharedRateLimiter>>,
    changed_flag: Arc<AtomicBool>,
    closed: bool,
}

pub struct GuardRateHandle {
    registry: Arc<RateLimiterRegistry>,
    has_in: AtomicBool,
    has_out: AtomicBool,
    slots: RwLock<GuardRateSlots>,
}

impl GuardRateHandle {
    pub fn new(registry: Arc<RateLimiterRegistry>) -> Self {
        Self {
            registry,
            has_in: AtomicBool::new(false),
            has_out: AtomicBool::new(false),
            slots: RwLock::new(GuardRateSlots {
                scope: String::new(),
                rate_in: None,
                rate_out: None,
                changed_flag: Arc::new(AtomicBool::new(false)),
                closed: false,
            }),
        }
    }

    #[inline]
    pub fn has_limit(&self, dir: RateDirection) -> bool {
        match dir {
            RateDirection::In => self.has_in.load(Ordering::Acquire),
            RateDirection::Out => self.has_out.load(Ordering::Acquire),
        }
    }

    pub fn update(&self, scope: String, limit_in: i64, limit_out: i64) {
        let new_in = self.registry.acquire(&scope, RateDirection::In, limit_in);
        let new_out = self.registry.acquire(&scope, RateDirection::Out, limit_out);
        let (old_scope, old_in, old_out, notify_old) = {
            let mut st = self.slots.write().unwrap();
            if st.closed {
                drop(st);
                self.registry.release(&scope, RateDirection::In, new_in);
                self.registry.release(&scope, RateDirection::Out, new_out);
                return;
            }
            let same_in = match (&st.rate_in, &new_in) {
                (Some(a), Some(b)) => Arc::ptr_eq(a, b),
                (None, None) => true,
                _ => false,
            };
            let same_out = match (&st.rate_out, &new_out) {
                (Some(a), Some(b)) => Arc::ptr_eq(a, b),
                (None, None) => true,
                _ => false,
            };
            let changed = st.scope != scope || !same_in || !same_out;
            let old_flag = if changed {
                let prev = std::mem::replace(&mut st.changed_flag, Arc::new(AtomicBool::new(false)));
                prev.store(true, Ordering::Release);
                Some(prev)
            } else {
                None
            };
            let old_scope = std::mem::replace(&mut st.scope, scope);
            let old_in = std::mem::replace(&mut st.rate_in, new_in);
            let old_out = std::mem::replace(&mut st.rate_out, new_out);
            self.has_in.store(st.rate_in.is_some(), Ordering::Release);
            self.has_out.store(st.rate_out.is_some(), Ordering::Release);
            (old_scope, old_in, old_out, old_flag)
        };
        if let Some(ref lim) = old_in {
            if notify_old.is_some() {
                lim.cv.notify_all();
            }
        }
        if let Some(ref lim) = old_out {
            if notify_old.is_some() {
                lim.cv.notify_all();
            }
        }
        self.registry.release(&old_scope, RateDirection::In, old_in);
        self.registry.release(&old_scope, RateDirection::Out, old_out);
    }

    pub fn close(&self) {
        let (old_scope, old_in, old_out) = {
            let mut st = self.slots.write().unwrap();
            st.closed = true;
            st.changed_flag.store(true, Ordering::Release);
            self.has_in.store(false, Ordering::Release);
            self.has_out.store(false, Ordering::Release);
            (
                std::mem::take(&mut st.scope),
                st.rate_in.take(),
                st.rate_out.take(),
            )
        };
        if let Some(ref lim) = old_in {
            lim.cv.notify_all();
        }
        if let Some(ref lim) = old_out {
            lim.cv.notify_all();
        }
        self.registry.release(&old_scope, RateDirection::In, old_in);
        self.registry.release(&old_scope, RateDirection::Out, old_out);
    }

    pub fn wait(&self, dir: RateDirection, bytes: usize, stop: &AtomicBool) -> bool {
        if bytes == 0 || !self.has_limit(dir) {
            return !stop.load(Ordering::Acquire);
        }
        loop {
            if stop.load(Ordering::Acquire) {
                return false;
            }
            let (limiter, flag, closed) = {
                let st = self.slots.read().unwrap();
                let lim = match dir {
                    RateDirection::In => st.rate_in.clone(),
                    RateDirection::Out => st.rate_out.clone(),
                };
                (lim, st.changed_flag.clone(), st.closed)
            };
            if closed {
                return false;
            }
            let Some(lim) = limiter else {
                return true;
            };
            match lim.wait(bytes, stop, &flag) {
                Ok(()) => return true,
                Err(true) => continue, // rate/scope updated; retry
                Err(false) => return false,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enforces_and_hot_updates_rate_limits() {
        let reg = Arc::new(RateLimiterRegistry::new());
        let handle = GuardRateHandle::new(reg);
        let stop = AtomicBool::new(false);
        assert!(!handle.has_limit(RateDirection::In));
        handle.update("scope:1".to_string(), 256 * 1024, 0);
        assert!(handle.has_limit(RateDirection::In));
        assert!(!handle.has_limit(RateDirection::Out));
        assert!(handle.wait(RateDirection::In, 32 * 1024, &stop));
        handle.update("scope:1".to_string(), 0, 0);
        assert!(!handle.has_limit(RateDirection::In));
        handle.close();
    }
}
