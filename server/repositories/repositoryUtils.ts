export { epochSeconds, sqlBool } from "../dbCompat";

export function clampPositiveInt(value: unknown, fallback: number, max: number) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(n, max);
}

export function addMonthsClamped(date: Date, months: number): Date {
  const next = new Date(date.getTime());
  const day = next.getDate();
  next.setDate(1);
  next.setMonth(next.getMonth() + months);
  const lastDay = new Date(next.getFullYear(), next.getMonth() + 1, 0).getDate();
  next.setDate(Math.min(day, lastDay));
  return next;
}

export function uniquePositiveIds(values: Iterable<unknown> | null | undefined): number[] {
  const seen = new Set<number>();
  if (!values) return [];
  for (const value of values) {
    const id = Number(value);
    if (Number.isInteger(id) && id > 0) seen.add(id);
  }
  return Array.from(seen);
}

export function inChunks<T>(items: readonly T[], size = 500): T[][] {
  const raw = Math.floor(Number(size));
  const safeSize = Number.isFinite(raw) && raw >= 1 ? raw : 1;
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += safeSize) out.push(items.slice(i, i + safeSize));
  return out;
}

export function sqlPlaceholders(count: number) {
  return Array.from({ length: count }, () => "?").join(",");
}

export function rowBool(value: unknown, fallback = false) {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value === 1;
  const s = String(value).trim().toLowerCase();
  return s === "1" || s === "true";
}

export function rowDate(value: unknown) {
  return value instanceof Date ? value : new Date((Number(value) || 0) * 1000);
}
