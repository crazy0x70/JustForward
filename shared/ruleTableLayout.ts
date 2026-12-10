import { z } from "zod";
import type { TableColumn } from "./tableLayout";

export const RULE_TABLE_COLUMNS = [
  { id: "status", label: "状态", width: 92, min: 76, max: 120 },
  { id: "name", label: "规则", width: 180, min: 80, max: 1200, autoMax: 280, required: true },
  { id: "owner", label: "用户", width: 120, min: 72, max: 1200, autoMax: 180, adminOnly: true },
  { id: "resource", label: "所属资源", width: 160, min: 80, max: 1200, autoMax: 240 },
  { id: "entry", label: "转发入口", width: 340, min: 140, max: 1200, autoMax: 400 },
  { id: "exit", label: "转发出口", width: 240, min: 96, max: 1200, autoMax: 320 },
  { id: "route", label: "链路", width: 220, min: 96, max: 1200, autoMax: 320 },
  { id: "protocol", label: "协议", width: 96, min: 64, max: 300, autoMax: 140 },
  { id: "total", label: "累计", width: 150, min: 80, max: 1200, autoMax: 200 },
  { id: "quota", label: "规则额度", width: 200, min: 96, max: 1200, autoMax: 260 },
  { id: "daily", label: "24H", width: 130, min: 80, max: 1200, autoMax: 180 },
  { id: "latency", label: "链路延迟", width: 120, min: 84, max: 1200, autoMax: 160 },
  { id: "enabled", label: "开关", width: 70, min: 64, max: 160, autoMax: 100 },
  { id: "actions", label: "操作", width: 210, min: 180, max: 1200, autoMax: 240, required: true },
] as const;
export type RuleTableColumnId = typeof RULE_TABLE_COLUMNS[number]["id"];
export type RuleTableColumn = TableColumn<RuleTableColumnId>;
const columnId = z.enum(RULE_TABLE_COLUMNS.map(column => column.id) as [RuleTableColumnId, ...RuleTableColumnId[]]);
export const ruleTableLayoutSchema = z.object({
  order: z.array(columnId).max(RULE_TABLE_COLUMNS.length),
  hidden: z.array(columnId).max(RULE_TABLE_COLUMNS.length),
  widths: z.record(columnId, z.number().int().min(48).max(1200)),
}).strict();
export type RuleTableLayout = z.infer<typeof ruleTableLayoutSchema>;

export function defaultRuleTableLayout(): RuleTableLayout {
  return { order: RULE_TABLE_COLUMNS.map(column => column.id), hidden: [], widths: {} };
}

const RETIRED_RULE_TABLE_COLUMNS = new Set(["groups"]);

function stripRetiredRuleTableColumns(input: unknown): unknown {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  const record = input as Record<string, unknown>;
  if (Object.keys(record).some(key => key !== "order" && key !== "hidden" && key !== "widths")) return input;
  const next: Record<string, unknown> = { ...record };
  if (Array.isArray(record.order)) {
    next.order = record.order.filter(id => !(typeof id === "string" && RETIRED_RULE_TABLE_COLUMNS.has(id)));
  }
  if (Array.isArray(record.hidden)) {
    next.hidden = record.hidden.filter(id => !(typeof id === "string" && RETIRED_RULE_TABLE_COLUMNS.has(id)));
  }
  if (record.widths && typeof record.widths === "object" && !Array.isArray(record.widths)) {
    const widths: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(record.widths as Record<string, unknown>)) {
      if (!RETIRED_RULE_TABLE_COLUMNS.has(key)) widths[key] = value;
    }
    next.widths = widths;
  }
  return next;
}

export function normalizeRuleTableLayout(input: unknown): RuleTableLayout {
  if (typeof input === "string") {
    try { input = input.length <= 16_384 ? JSON.parse(input) : null; } catch { input = null; }
  }
  const parsed = ruleTableLayoutSchema.safeParse(stripRetiredRuleTableColumns(input));
  if (!parsed.success) return defaultRuleTableLayout();
  const order = [...new Set([...parsed.data.order, ...RULE_TABLE_COLUMNS.map(column => column.id)])];
  const required = new Set<RuleTableColumnId>(RULE_TABLE_COLUMNS.filter(column => "required" in column).map(column => column.id));
  const widths: RuleTableLayout["widths"] = {};
  for (const column of RULE_TABLE_COLUMNS) {
    const width = parsed.data.widths[column.id];
    if (width !== undefined) widths[column.id] = Math.max(column.min, Math.min(column.max, width));
  }
  return { order, hidden: [...new Set(parsed.data.hidden)].filter(id => !required.has(id)), widths };
}

export function ruleTableColumns(layout: RuleTableLayout, isAdmin: boolean, includeHidden = false): RuleTableColumn[] {
  return layout.order.flatMap(id => {
    const column: RuleTableColumn | undefined = RULE_TABLE_COLUMNS.find(column => column.id === id);
    return !column || column.adminOnly && !isAdmin || !includeHidden && layout.hidden.includes(id) ? [] : [{ ...column, width: layout.widths[id] ?? column.width }];
  });
}
