import crypto from "crypto";

export type LookingGlassMethod = "ping" | "ping6" | "traceroute" | "traceroute6" | "mtr" | "mtr6" | "tcp";
export type LookingGlassTaskState = "queued" | "running" | "success" | "error" | "timeout";

export type LookingGlassAgentTask = {
  taskId: string; method: LookingGlassMethod; target: string;
  resolvedAddress: string; resolvedAddresses: string[]; family: number; port?: number; createdAt: string;
};

export type LookingGlassAgentResult = {
  taskId: string; method: LookingGlassMethod; target: string; port?: number;
  resolvedAddress: string; resolvedAddresses: string[]; output: string;
  exitCode: number | null; timedOut: boolean; durationMs: number; startedAt: string; finishedAt: string; error?: string;
};

export type LookingGlassTaskStatus = LookingGlassAgentResult & { status: LookingGlassTaskState; createdAt: string; updatedAt: string };
type TaskState = Omit<LookingGlassTaskStatus, "taskId" | "method" | "target" | "port" | "resolvedAddress" | "resolvedAddresses" | "createdAt"> & {
  hostId: number; task: LookingGlassAgentTask; timer: NodeJS.Timeout;
};

const queues = new Map<number, LookingGlassAgentTask[]>();
const states = new Map<string, TaskState>();
const TERMINAL_STATES = new Set<LookingGlassTaskState>(["success", "error", "timeout"]);
const TERMINAL_STATE_RETENTION_MS = 15 * 60 * 1000;
const nowIso = () => new Date().toISOString();

function toStatus(state: TaskState): LookingGlassTaskStatus {
  const { task, hostId: _h, timer: _t, ...rest } = state;
  return { taskId: task.taskId, method: task.method, target: task.target, port: task.port, resolvedAddress: task.resolvedAddress, resolvedAddresses: task.resolvedAddresses, createdAt: task.createdAt, ...rest };
}

function scheduleTerminalStateRemoval(taskId: string) {
  const scheduledUpdatedAt = states.get(taskId)?.updatedAt;
  setTimeout(() => {
    const state = states.get(taskId);
    if (state && TERMINAL_STATES.has(state.status) && state.updatedAt === scheduledUpdatedAt) states.delete(taskId);
  }, TERMINAL_STATE_RETENTION_MS).unref?.();
}

function markTimeout(taskId: string) {
  const state = states.get(taskId);
  if (!state || TERMINAL_STATES.has(state.status)) return;
  const finishedAt = nowIso();
  Object.assign(state, { status: "timeout", timedOut: true, exitCode: 1, finishedAt, updatedAt: finishedAt, error: "Agent 执行网络测试超时，请确认目标主机在线" });
  state.output = `${state.output ? `${state.output}\n` : ""}${state.error}`;
  const remaining = (queues.get(state.hostId) || []).filter((t) => t.taskId !== taskId);
  if (remaining.length > 0) queues.set(state.hostId, remaining);
  else queues.delete(state.hostId);
  scheduleTerminalStateRemoval(taskId);
}

export function pruneLookingGlassAgentTaskStates(now = Date.now()) {
  let deleted = 0;
  for (const [taskId, state] of states) {
    if (!TERMINAL_STATES.has(state.status)) continue;
    const updatedAt = new Date(state.updatedAt).getTime();
    if (!Number.isFinite(updatedAt) || now - updatedAt < TERMINAL_STATE_RETENTION_MS) continue;
    states.delete(taskId);
    deleted += 1;
  }
  return deleted;
}

export function enqueueLookingGlassAgentTask(hostId: number, input: Omit<LookingGlassAgentTask, "taskId" | "createdAt">, timeoutMs = 60_000) {
  if (hasActiveLookingGlassTask(hostId)) throw new Error("该测试主机已有网络测试正在执行，请等待完成后再开始新的测试");
  const task: LookingGlassAgentTask = { ...input, taskId: crypto.randomUUID(), createdAt: nowIso() };
  queues.set(hostId, [...(queues.get(hostId) || []), task].slice(-20));
  const timer = setTimeout(() => markTimeout(task.taskId), timeoutMs);
  timer.unref?.();
  const state: TaskState = {
    hostId, task, status: "queued", output: "任务已创建，等待 Agent 拉取执行...", exitCode: null,
    timedOut: false, durationMs: 0, startedAt: task.createdAt, finishedAt: "", updatedAt: task.createdAt, timer,
  };
  states.set(task.taskId, state);
  return { task, status: toStatus(state) };
}

export function takeLookingGlassAgentTasks(hostId: number, limit = 1) {
  const queue = queues.get(hostId) || [];
  const tasks = queue.splice(0, limit);
  if (queue.length > 0) queues.set(hostId, queue); else queues.delete(hostId);
  for (const task of tasks) {
    const state = states.get(task.taskId);
    if (!state || TERMINAL_STATES.has(state.status)) continue;
    const startedAt = nowIso();
    Object.assign(state, { status: "running", startedAt, updatedAt: startedAt, output: "Agent 已拉取任务，正在启动测试命令..." });
  }
  return tasks;
}

export const hasQueuedLookingGlassAgentTasks = (hostId: number) => (queues.get(Number(hostId))?.length || 0) > 0;

export function updateLookingGlassAgentTaskProgress(hostId: number, result: Partial<LookingGlassAgentResult> & { taskId: string }) {
  const state = states.get(result.taskId);
  if (!state || state.hostId !== hostId || TERMINAL_STATES.has(state.status)) return false;
  const updatedAt = nowIso();
  Object.assign(state, {
    status: "running", output: String(result.output ?? state.output), durationMs: Number(result.durationMs ?? state.durationMs) || 0,
    startedAt: String(result.startedAt || state.startedAt || updatedAt), updatedAt,
  });
  if (result.error) state.error = String(result.error);
  return true;
}

export function completeLookingGlassAgentTask(hostId: number, result: LookingGlassAgentResult) {
  const state = states.get(result.taskId);
  if (!state || state.hostId !== hostId) return false;
  clearTimeout(state.timer);
  const updatedAt = nowIso();
  Object.assign(state, {
    status: result.timedOut ? "timeout" : result.exitCode === 0 ? "success" : "error",
    output: String(result.output || ""), exitCode: result.exitCode === undefined ? null : result.exitCode,
    timedOut: !!result.timedOut, durationMs: Number(result.durationMs || 0),
    startedAt: String(result.startedAt || state.startedAt || updatedAt), finishedAt: String(result.finishedAt || updatedAt),
    updatedAt, error: result.error,
  });
  scheduleTerminalStateRemoval(result.taskId);
  return true;
}

export function getLookingGlassAgentTaskStatus(hostId: number, taskId: string) {
  const state = states.get(taskId);
  return state && state.hostId === hostId ? toStatus(state) : null;
}

export function hasActiveLookingGlassTask(hostId: number) {
  for (const state of states.values()) if (state.hostId === hostId && !TERMINAL_STATES.has(state.status)) return true;
  return false;
}

setInterval(() => pruneLookingGlassAgentTaskStates(), 60 * 1000).unref?.();
