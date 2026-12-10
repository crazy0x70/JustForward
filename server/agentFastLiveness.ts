import { supportsAgentFeature } from "./agentRouteUtils";
import { clearAuthenticatedAgentActivity } from "./agentActivity";

export const AGENT_FAST_LIVENESS_MIN_VERSION = "2.2.171";
export const AGENT_FAST_LIVENESS_SILENCE_MS = 90_000;
export const AGENT_FAST_LIVENESS_STARTUP_GRACE_MS = 90_000;

type TimerHandle = ReturnType<typeof setTimeout>;
type SetTimer = (callback: () => void, delayMs: number) => TimerHandle;
type ClearTimer = (timer: TimerHandle) => void;
type LivenessListener = (event: AgentFastLivenessTransition) => void | Promise<void>;

export type AgentFastLivenessHost = {
  id?: unknown;
  hostId?: unknown;
  agentVersion?: unknown;
  version?: unknown;
  isOnline?: unknown;
  lastHeartbeat?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
};

export type AgentFastLivenessState = {
  hostId: number;
  agentVersion: string;
  transitionEpoch: number;
  lastSeenAt: number | null;
  deadlineAt: number;
  offlineAt: number | null;
  lastOfflineAt: number | null;
  confirmedOffline: boolean;
};

export type AgentFastLivenessTransitionKind = "confirmed-offline" | "activity-restored";
export type AgentFastLivenessTransition = AgentFastLivenessState & { kind: AgentFastLivenessTransitionKind; isCurrent: () => boolean };
export type AgentFastLivenessTrackerOptions = {
  silenceMs?: number;
  startupGraceMs?: number;
  now?: () => number;
  setTimer?: SetTimer;
  clearTimer?: ClearTimer;
  onError?: (error: unknown, event: AgentFastLivenessTransition) => void;
};
type MutableState = AgentFastLivenessState & { timerGeneration: number; timer: TimerHandle | null };

const positiveHostId = (value: unknown) => {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
};

function normalizedTimestamp(value: unknown, now: number) {
  const ts = value instanceof Date
    ? value.getTime()
    : Number.isFinite(Number(value)) && Number(value) > 0
      ? Number(value)
      : new Date(String(value || "")).getTime();
  return Number.isFinite(ts) && ts > 0 ? Math.min(ts, now) : null;
}

const nextGeneration = (current: number) => (current >= Number.MAX_SAFE_INTEGER ? 1 : current + 1);
const snapshot = ({ timer: _t, timerGeneration: _g, ...state }: MutableState): AgentFastLivenessState => state;
export const supportsAgentFastLiveness = (agentVersion: unknown) => supportsAgentFeature(String(agentVersion || ""), AGENT_FAST_LIVENESS_MIN_VERSION);

export class AgentFastLivenessTracker {
  private readonly silenceMs: number;
  private readonly startupGraceMs: number;
  private readonly now: () => number;
  private readonly setTimer: SetTimer;
  private readonly clearTimer: ClearTimer;
  private readonly onError: (error: unknown, event: AgentFastLivenessTransition) => void;
  private readonly hosts = new Map<number, MutableState>();
  private readonly listeners = new Set<LivenessListener>();
  private transitionEpochCounter = 0;

  constructor(options: AgentFastLivenessTrackerOptions = {}) {
    this.silenceMs = Math.max(1, Number(options.silenceMs ?? AGENT_FAST_LIVENESS_SILENCE_MS));
    this.startupGraceMs = Math.max(0, Number(options.startupGraceMs ?? AGENT_FAST_LIVENESS_STARTUP_GRACE_MS));
    this.now = options.now ?? Date.now;
    this.setTimer = options.setTimer ?? setTimeout;
    this.clearTimer = options.clearTimer ?? clearTimeout;
    this.onError = options.onError ?? (() => {});
  }

  subscribe(listener: LivenessListener) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  subscribeOffline(listener: LivenessListener) {
    return this.subscribe((event) => (event.kind === "confirmed-offline" ? listener(event) : undefined));
  }

  registerHost(host: AgentFastLivenessHost, options: { startupGrace?: boolean; activityAt?: unknown } = {}) {
    const hostId = positiveHostId(host?.hostId ?? host?.id);
    if (!hostId) return false;
    const agentVersion = String(host?.agentVersion ?? host?.version ?? "").trim();
    if (!supportsAgentFastLiveness(agentVersion)) { this.removeHost(hostId); return false; }

    const existing = this.hosts.get(hostId);
    if (existing) {
      existing.agentVersion = agentVersion;
      if (options.activityAt !== undefined) this.observeActivity(hostId, options.activityAt);
      return true;
    }

    const now = this.now();
    const activityAt = options.activityAt === undefined ? null : normalizedTimestamp(options.activityAt, now) ?? now;
    const persistedOffline = options.startupGrace && (host?.isOnline === false || host?.isOnline === 0 || host?.isOnline === "0");
    const state: MutableState = {
      hostId,
      agentVersion,
      transitionEpoch: 0,
      lastSeenAt: activityAt ?? normalizedTimestamp(host?.lastHeartbeat, now),
      deadlineAt: now + (options.startupGrace && activityAt === null ? this.startupGraceMs : this.silenceMs),
      offlineAt: null,
      lastOfflineAt: persistedOffline ? now : null,
      confirmedOffline: false,
      timerGeneration: 1,
      timer: null,
    };
    this.hosts.set(hostId, state);
    this.arm(state);
    return true;
  }

  primeHosts(hosts: Iterable<AgentFastLivenessHost>) {
    let eligible = 0;
    for (const host of hosts) if (this.registerHost(host, { startupGrace: true })) eligible += 1;
    return eligible;
  }

  registerPresenceCapableHost(hostIdValue: unknown, seenAtValue: unknown = this.now()) {
    const hostId = positiveHostId(hostIdValue);
    if (!hostId) return false;
    if (this.hosts.has(hostId)) return this.observeActivity(hostId, seenAtValue);
    return this.registerHost({ hostId, agentVersion: AGENT_FAST_LIVENESS_MIN_VERSION }, { activityAt: seenAtValue });
  }

  observeActivity(hostIdValue: unknown, seenAtValue: unknown = this.now()) {
    const hostId = positiveHostId(hostIdValue);
    const state = hostId ? this.hosts.get(hostId) : null;
    if (!state) return false;

    const now = this.now();
    const seenAt = normalizedTimestamp(seenAtValue, now) ?? now;
    const wasOffline = state.confirmedOffline;
    if (state.timer) this.clearTimer(state.timer);
    state.timer = null;
    state.timerGeneration = nextGeneration(state.timerGeneration);
    state.lastSeenAt = Math.max(state.lastSeenAt ?? 0, seenAt);
    state.deadlineAt = now + this.silenceMs;
    state.confirmedOffline = false;
    state.offlineAt = null;
    if (wasOffline) state.transitionEpoch = this.nextTransitionEpoch();
    this.arm(state);
    if (wasOffline) this.emit("activity-restored", state);
    return true;
  }

  removeHost(hostIdValue: unknown) {
    const hostId = positiveHostId(hostIdValue);
    const state = hostId ? this.hosts.get(hostId) : null;
    if (!hostId || !state) return false;
    if (state.timer) this.clearTimer(state.timer);
    this.hosts.delete(hostId);
    return true;
  }

  clear() {
    for (const state of this.hosts.values()) if (state.timer) this.clearTimer(state.timer);
    this.hosts.clear();
  }

  hasHost(hostIdValue: unknown) {
    const hostId = positiveHostId(hostIdValue);
    return !!hostId && this.hosts.has(hostId);
  }

  isConfirmedOffline(hostIdValue: unknown) {
    const hostId = positiveHostId(hostIdValue);
    return !!hostId && this.hosts.get(hostId)?.confirmedOffline === true;
  }

  confirmedOfflineHostIds() {
    return Array.from(this.hosts.values()).filter((s) => s.confirmedOffline).map((s) => s.hostId);
  }

  isCurrentTransition(hostIdValue: unknown, transitionEpochValue: unknown, confirmedOffline?: boolean) {
    const hostId = positiveHostId(hostIdValue);
    const transitionEpoch = Number(transitionEpochValue);
    if (!hostId || !Number.isSafeInteger(transitionEpoch) || transitionEpoch <= 0) return false;
    const state = this.hosts.get(hostId);
    return Boolean(state && state.transitionEpoch === transitionEpoch && (confirmedOffline === undefined || state.confirmedOffline === confirmedOffline));
  }

  state(hostIdValue: unknown) {
    const hostId = positiveHostId(hostIdValue);
    const state = hostId ? this.hosts.get(hostId) : null;
    return state ? snapshot(state) : null;
  }

  registeredHostIds() { return Array.from(this.hosts.keys()); }

  private arm(state: MutableState) {
    const timerGeneration = state.timerGeneration;
    const timer = this.setTimer(() => {
      const current = this.hosts.get(state.hostId);
      if (!current || current.timerGeneration !== timerGeneration || current.timer !== timer) return;
      current.timer = null;
      if (this.now() < current.deadlineAt) { this.arm(current); return; }
      if (current.confirmedOffline) return;
      current.confirmedOffline = true;
      current.offlineAt = this.now();
      current.lastOfflineAt = current.offlineAt;
      current.transitionEpoch = this.nextTransitionEpoch();
      this.emit("confirmed-offline", current);
    }, Math.max(0, state.deadlineAt - this.now()));
    timer.unref?.();
    state.timer = timer;
  }

  private emit(kind: AgentFastLivenessTransitionKind, state: MutableState) {
    const expectedOffline = kind === "confirmed-offline";
    const { transitionEpoch } = state;
    const event: AgentFastLivenessTransition = {
      ...snapshot(state),
      kind,
      isCurrent: () => this.isCurrentTransition(state.hostId, transitionEpoch, expectedOffline),
    };
    for (const listener of this.listeners) {
      try {
        const result = listener(event);
        if (result && typeof (result as Promise<void>).then === "function") {
          void Promise.resolve(result).catch((error) => this.reportError(error, event));
        }
      } catch (error) {
        this.reportError(error, event);
      }
    }
  }

  private reportError(error: unknown, event: AgentFastLivenessTransition) {
    try { this.onError(error, event); } catch {}
  }

  private nextTransitionEpoch() {
    this.transitionEpochCounter = nextGeneration(this.transitionEpochCounter);
    return this.transitionEpochCounter;
  }
}

export const agentFastLivenessTracker = new AgentFastLivenessTracker();
export const registerPresenceCapableHost = (hostId: unknown, seenAt: unknown = Date.now()) => agentFastLivenessTracker.registerPresenceCapableHost(hostId, seenAt);
export const observePresenceCapableHostActivity = (hostId: unknown, seenAt: unknown = Date.now()) => agentFastLivenessTracker.observeActivity(hostId, seenAt);
export const primePresenceCapableHosts = (hosts: Iterable<AgentFastLivenessHost>) => agentFastLivenessTracker.primeHosts(hosts);
export const removePresenceCapableHost = (hostId: unknown) => { clearAuthenticatedAgentActivity(hostId); return agentFastLivenessTracker.removeHost(hostId); };
export const subscribeAgentFastLivenessOffline = (listener: LivenessListener) => agentFastLivenessTracker.subscribeOffline(listener);
export const isAgentFastLivenessConfirmedOffline = (hostId: unknown) => agentFastLivenessTracker.isConfirmedOffline(hostId);
export const getConfirmedOfflineHostIds = () => agentFastLivenessTracker.confirmedOfflineHostIds();
export const getAgentFastLivenessState = (hostId: unknown) => agentFastLivenessTracker.state(hostId);
export const getPresenceCapableHostLivenessSnapshot = getAgentFastLivenessState;
export const isPresenceCapableHostConfirmedOffline = isAgentFastLivenessConfirmedOffline;
export const subscribePresenceCapableHostOffline = subscribeAgentFastLivenessOffline;
