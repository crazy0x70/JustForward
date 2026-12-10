import { t as translateText } from "@/i18n";
import { FORWARD_TYPES, type ForwardRuleProtocol, type ForwardType } from "@shared/forwardTypes";
import { z } from "zod";

export const RULE_TRANSFER_FILE_KIND = "justforward.forward-rules";
export const RULE_TRANSFER_FILE_VERSION = 1;
export const RULE_TRANSFER_MAX_IMPORT_COUNT = 500;
export const RULE_TRANSFER_MAX_FILE_SIZE = 5 * 1024 * 1024;
export const RULE_IMPORT_PORT_TEXT_MAX_LENGTH = 8192;
export const FLUX_RULE_MAX_TARGETS = 21;

const isValidPort = (p: number) => Number.isInteger(p) && p >= 1 && p <= 65535;
const formatHostPort = (host: string, port: number) => {
  const trimmed = String(host || "").trim();
  return `${trimmed.includes(":") && !trimmed.startsWith("[") ? `[${trimmed}]` : trimmed}:${port}`;
};
const isValidBracketedIpv6 = (host: string) => {
  try { new URL(`http://[${host}]/`); return true; }
  catch { return false; }
};

/** Expand in user-supplied order. Reject overlaps instead of silently shifting assignments. */
export function parseRuleImportPorts(text: string): { ok: true; ports: number[] } | { ok: false; error: string } {
  if (!text.trim()) return { ok: true, ports: [] };
  if (text.length > RULE_IMPORT_PORT_TEXT_MAX_LENGTH) return { ok: false, error: translateText("监听端口配置过长") };
  const ports: number[] = [];
  const seen = new Set<number>();
  for (const part of text.split(/[,，]/)) {
    const match = part.trim().match(/^(\d{1,5})(?:\s*-\s*(\d{1,5}))?$/);
    if (!match) return { ok: false, error: translateText("监听端口格式错误，请使用 10000-10020,10025") };
    const start = Number(match[1]), end = Number(match[2] ?? match[1]);
    if (start < 1 || end > 65535 || start > end) return { ok: false, error: translateText("监听端口须在 1-65535 之间，范围起点不能大于终点") };
    for (let port = start; port <= end; port++) {
      if (seen.has(port)) return { ok: false, error: translateText("监听端口 {0} 重复，请检查范围是否重叠", [port]) };
      seen.add(port);
      ports.push(port);
    }
  }
  return { ok: true, ports };
}

export function assignRuleImportPorts<T extends { sourcePort: number }>(rules: readonly T[], ports: readonly number[], onlyUnassigned = false): T[] {
  let portIndex = 0;
  return rules.map(rule => {
    if (onlyUnassigned && rule.sourcePort > 0) return { ...rule };
    return ports.length ? { ...rule, sourcePort: ports[portIndex++] ?? 0 } : { ...rule };
  });
}

/** host:port or listener:host:port; IPv6 targets must be bracketed to avoid ambiguity. */
export function parseManualRuleImportLine(line: string): { sourcePort: number; targetIp: string; targetPort: number } | { error: string } {
  const match = line.trim().replace(/：/g, ":").match(/^(?:(\d+)\s*:\s*)?(\[[^\]]+\]|[^\s:\[\]]+)\s*:\s*(\d+)$/);
  if (!match) return { error: translateText("请按 目标地址:端口 或 监听端口:目标地址:端口 填写，IPv6 地址需加方括号") };
  const sourcePort = match[1] === undefined ? 0 : Number(match[1]);
  const targetPort = Number(match[3]);
  if ((match[1] !== undefined && !isValidPort(sourcePort)) || !isValidPort(targetPort)) {
    return { error: translateText("端口必须在 1-65535 之间") };
  }
  const bracketed = match[2].startsWith("[");
  const targetIp = bracketed ? match[2].slice(1, -1) : match[2];
  if (!targetHostSchema.safeParse(targetIp).success || (bracketed && !isValidBracketedIpv6(targetIp))) {
    return { error: translateText("地址格式不正确") };
  }
  return { sourcePort, targetIp, targetPort };
}

export type ProxyProtocolVersion = 1 | 2;
export type FailoverStrategy = "fallback" | "round_robin" | "random" | "ip_hash";

export type RuleTransferFileRule = {
  name: string; forwardType: ForwardType; protocol: ForwardRuleProtocol;
  sourcePort: number; targetIp: string; targetPort: number; isEnabled: boolean;
  rateLimitMbps?: number; telegramErrorNotifyEnabled?: boolean;
  proxyProtocolReceive: boolean; proxyProtocolSend: boolean;
  proxyProtocolExitReceive: boolean; proxyProtocolExitSend: boolean;
  proxyProtocolVersion: ProxyProtocolVersion;
  tcpFastOpen: boolean; zeroCopy: boolean; udpOverTcp: boolean; udpOverTcpPort: number;
  failoverEnabled: boolean; failoverStrategy: FailoverStrategy;
  failoverTargets: Array<{ targetIp: string; targetPort: number }>;
  failoverSeconds: number; recoverSeconds: number; autoFailback: boolean;
};

export type RuleTransferFile = {
  kind: typeof RULE_TRANSFER_FILE_KIND;
  version: typeof RULE_TRANSFER_FILE_VERSION;
  exportedAt?: string;
  scope?: { type?: string; id?: number; name?: string };
  rules: RuleTransferFileRule[];
};

export type RuleTransferParseResult = { ok: true; file: RuleTransferFile } | { ok: false; error: string };
export type FluxRuleTarget = { targetIp: string; targetPort: number };
export type FluxRuleExportInput = {
  name: string; sourcePort: number; targetIp: string; targetPort: number;
  failoverEnabled?: boolean | number | null;
  failoverTargets?: readonly FluxRuleTarget[] | string | null;
};
export type FluxRuleTransferRule = {
  name: string; sourcePort: number; targetIp: string; targetPort: number;
  failoverEnabled: boolean; failoverTargets: FluxRuleTarget[];
};
export type FluxRuleTransferEntry = FluxRuleTransferRule & { lineNumber: number; rawLine: string };
export type FluxRuleLineParseResult = { ok: true; rule: FluxRuleTransferRule } | { ok: false; error: string };
export type FluxRuleTransferLineResult =
  | { ok: true; lineNumber: number; rawLine: string; rule: FluxRuleTransferRule }
  | { ok: false; lineNumber: number; rawLine: string; error: string };
export type FluxRuleTransferParseResult =
  | { ok: true; items: FluxRuleTransferLineResult[]; validEntries: FluxRuleTransferEntry[]; invalidEntries: Array<{ lineNumber: number; rawLine: string; error: string }> }
  | { ok: false; error: string };

function normalizeFluxFailoverTargets(raw: FluxRuleExportInput["failoverTargets"]): FluxRuleTarget[] {
  if (!raw) return [];
  let list: unknown = raw;
  if (typeof raw === "string") {
    try { list = JSON.parse(raw); } catch { return []; }
  }
  if (!Array.isArray(list)) return [];
  return list
    .map((item: any) => ({ targetIp: String(item?.targetIp || "").trim(), targetPort: Number(item?.targetPort || 0) }))
    .filter((item) => item.targetIp.length > 0 && isValidPort(item.targetPort));
}

function parseFluxTargetToken(token: string): FluxRuleTarget | null {
  const match = token.trim().match(/^(?:\[([^\]]+)\]|([^\s:\[\]/?#]+)):(\d+)$/);
  if (!match) return null;
  const [, bracketed, plain, rawPort] = match;
  const port = Number(rawPort);
  if (!isValidPort(port)) return null;
  if (bracketed !== undefined) {
    const host = bracketed.trim();
    return host.includes(":") && targetHostSchema.safeParse(host).success && isValidBracketedIpv6(host)
      ? { targetIp: host, targetPort: port }
      : null;
  }
  const host = plain.trim();
  if (!targetHostSchema.safeParse(host).success) return null;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) && host.split(".").some((part) => Number(part) > 255)) return null;
  return { targetIp: host, targetPort: port };
}

/** Flux-panel format: `remoteAddr|name|inPort` (comma-joined targets for failover, bracketed IPv6). */
export function serializeFluxRuleTransferText(rules: readonly FluxRuleExportInput[]): string {
  return rules
    .filter((rule) => String(rule?.targetIp || "").trim() && isValidPort(Number(rule?.targetPort)))
    .map((rule) => {
      const targets: FluxRuleTarget[] = [{ targetIp: String(rule.targetIp).trim(), targetPort: Number(rule.targetPort) }];
      if (Boolean(rule.failoverEnabled)) targets.push(...normalizeFluxFailoverTargets(rule.failoverTargets));
      const remoteAddr = targets.map((item) => formatHostPort(item.targetIp, item.targetPort)).join(",");
      const cleanName = String(rule.name || "").replace(/[\r\n|]+/g, " ").trim() || formatHostPort(targets[0].targetIp, targets[0].targetPort);
      const sourcePort = Number(rule.sourcePort || 0);
      return isValidPort(sourcePort) ? `${remoteAddr}|${cleanName}|${sourcePort}` : `${remoteAddr}|${cleanName}`;
    })
    .join("\n");
}

/** Parse one flux-panel line: `remoteAddr|name|inPort` or `remoteAddr|name` (blank inPort => 0). */
export function parseFluxRuleTransferLine(line: string): FluxRuleLineParseResult {
  const trimmed = String(line || "").trim();
  const parts = trimmed ? trimmed.split("|") : [];
  if (parts.length < 2) return { ok: false, error: translateText("格式错误：需要至少包含目标地址和转发名称") };
  if (parts.length > 3) return { ok: false, error: translateText("格式错误：每行格式为 目标地址|转发名称|入口端口") };

  const [remoteAddrText, name, inPortText = ""] = parts.map((p) => p.trim());
  if (!remoteAddrText || !name) return { ok: false, error: translateText("目标地址和转发名称不能为空") };
  if (name.length > 128) return { ok: false, error: translateText("转发名称不能超过 128 个字符") };

  const rawTargets = remoteAddrText.split(",");
  if (rawTargets.length > FLUX_RULE_MAX_TARGETS) return { ok: false, error: translateText("目标地址最多支持 {0} 个", [FLUX_RULE_MAX_TARGETS]) };
  const targets: FluxRuleTarget[] = [];
  for (const token of rawTargets) {
    const parsed = parseFluxTargetToken(token);
    if (!parsed) return { ok: false, error: translateText("目标地址格式错误，应为 地址:端口 或 [IPv6]:端口，多个地址用逗号分隔") };
    targets.push(parsed);
  }

  let sourcePort = 0;
  if (inPortText) {
    const parsedPort = /^\d+$/.test(inPortText) ? Number(inPortText) : 0;
    if (!isValidPort(parsedPort)) return { ok: false, error: translateText("入口端口格式错误，应为 1-65535 之间的数字") };
    sourcePort = parsedPort;
  }

  const [primary, ...failoverTargets] = targets;
  return { ok: true, rule: { name, sourcePort, targetIp: primary.targetIp, targetPort: primary.targetPort, failoverEnabled: failoverTargets.length > 0, failoverTargets } };
}

export function parseFluxRuleTransferText(text: string): FluxRuleTransferParseResult {
  if (new TextEncoder().encode(text).byteLength > RULE_TRANSFER_MAX_FILE_SIZE) return { ok: false, error: translateText("规则文件不能超过 5 MiB") };
  const nonEmpty = text.replace(/^\uFEFF/, "").split(/\r?\n/)
    .map((raw, index) => ({ lineNumber: index + 1, rawLine: raw.trim() }))
    .filter((entry) => entry.rawLine.length > 0);
  if (!nonEmpty.length) return { ok: false, error: translateText("请输入要导入的规则数据") };
  if (nonEmpty.length > RULE_TRANSFER_MAX_IMPORT_COUNT) return { ok: false, error: translateText("单次最多导入 {0} 条规则", [RULE_TRANSFER_MAX_IMPORT_COUNT]) };

  const items: FluxRuleTransferLineResult[] = [];
  const validEntries: FluxRuleTransferEntry[] = [];
  const invalidEntries: Array<{ lineNumber: number; rawLine: string; error: string }> = [];
  for (const { lineNumber, rawLine } of nonEmpty) {
    const parsed = parseFluxRuleTransferLine(rawLine);
    if (parsed.ok) {
      items.push({ ok: true, lineNumber, rawLine, rule: parsed.rule });
      validEntries.push({ lineNumber, rawLine, ...parsed.rule });
    } else {
      items.push({ ok: false, lineNumber, rawLine, error: parsed.error });
      invalidEntries.push({ lineNumber, rawLine, error: parsed.error });
    }
  }
  return { ok: true, items, validEntries, invalidEntries };
}

export function serializeRuleTransferText(rules: readonly Pick<RuleTransferFileRule, "sourcePort" | "targetIp" | "targetPort">[]): string {
  return rules.map(rule => `${rule.sourcePort > 0 ? `${rule.sourcePort}:` : ""}${formatHostPort(rule.targetIp, rule.targetPort)}`).join("\n");
}

export function parseRuleTransferText(text: string): RuleTransferParseResult {
  if (new TextEncoder().encode(text).byteLength > RULE_TRANSFER_MAX_FILE_SIZE) return { ok: false, error: translateText("规则文件不能超过 5 MiB") };
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (!lines.length) return { ok: false, error: translateText("文件中没有可导入的规则") };
  if (lines.length > RULE_TRANSFER_MAX_IMPORT_COUNT) return { ok: false, error: translateText("单次最多导入 {0} 条规则", [RULE_TRANSFER_MAX_IMPORT_COUNT]) };
  const rules = [];
  for (let index = 0; index < lines.length; index++) {
    const parsed = parseManualRuleImportLine(lines[index]);
    if ("error" in parsed) return { ok: false, error: translateText("第 {0} 行：{1}", [index + 1, parsed.error]) };
    rules.push({ ...parsed, name: formatHostPort(parsed.targetIp, parsed.targetPort).slice(0, 128) });
  }
  return parseRuleTransferFile({ kind: RULE_TRANSFER_FILE_KIND, version: RULE_TRANSFER_FILE_VERSION, rules });
}

const targetHostSchema = z.string().trim().min(1).max(253).refine(
  (value) => /^[a-zA-Z0-9]([a-zA-Z0-9\-_.]*[a-zA-Z0-9])?$|^[a-fA-F0-9:.]+$/.test(value),
  "地址格式不正确",
);
const portSchema = z.number().int().min(1).max(65535);
const optBool = (def = false) => z.boolean().optional().default(def);

const ruleTransferRuleSchema = z.object({
  name: z.string().trim().min(1).max(128).optional().default("导入规则"),
  forwardType: z.enum(FORWARD_TYPES).optional().default("iptables"),
  protocol: z.enum(["tcp", "udp", "both"]).optional().default("both"),
  sourcePort: z.number().int().min(0).max(65535),
  targetIp: targetHostSchema,
  targetPort: portSchema,
  isEnabled: optBool(true),
  telegramErrorNotifyEnabled: optBool(),
  proxyProtocolReceive: optBool(),
  proxyProtocolSend: optBool(),
  proxyProtocolExitReceive: optBool(),
  proxyProtocolExitSend: optBool(),
  proxyProtocolVersion: z.union([z.literal(1), z.literal(2)]).optional().default(1),
  tcpFastOpen: optBool(),
  zeroCopy: optBool(),
  udpOverTcp: optBool(),
  udpOverTcpPort: z.number().int().min(0).max(65535).optional().default(0),
  failoverEnabled: optBool(),
  failoverStrategy: z.enum(["fallback", "round_robin", "random", "ip_hash"]).optional().default("fallback"),
  failoverTargets: z.array(z.object({ targetIp: targetHostSchema, targetPort: portSchema })).max(10).optional().default([]),
  failoverSeconds: z.number().int().min(10).max(3600).optional().default(60),
  recoverSeconds: z.number().int().min(10).max(3600).optional().default(120),
  autoFailback: optBool(true),
});

function issueMessage(issue: z.ZodIssue) {
  const message = issue.message ? translateText(issue.message) : "";
  if (issue.path.length > 0) {
    const path = issue.path.join(".");
    return message ? translateText("字段 {0}：{1}", [path, message]) : translateText("字段 {0}格式不正确", [path]);
  }
  return message ? translateText("内容：{0}", [message]) : translateText("内容格式不正确");
}

export function parseRuleTransferFile(raw: unknown): RuleTransferParseResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: translateText("文件内容不是有效的规则对象") };
  const source = raw as Record<string, unknown>;
  if (source.kind !== RULE_TRANSFER_FILE_KIND) return { ok: false, error: translateText("文件不是 JustForward 转发规则导出文件") };
  if (source.version !== RULE_TRANSFER_FILE_VERSION) return { ok: false, error: translateText("不支持该规则文件版本（当前支持 v{0}）", [RULE_TRANSFER_FILE_VERSION]) };
  if (!Array.isArray(source.rules) || source.rules.length === 0) return { ok: false, error: translateText("文件中没有可导入的规则") };
  if (source.rules.length > RULE_TRANSFER_MAX_IMPORT_COUNT) return { ok: false, error: translateText("单次最多导入 {0} 条规则", [RULE_TRANSFER_MAX_IMPORT_COUNT]) };

  const rules: RuleTransferFileRule[] = [];
  for (let index = 0; index < source.rules.length; index += 1) {
    const parsed = ruleTransferRuleSchema.safeParse(source.rules[index]);
    if (!parsed.success) return { ok: false, error: translateText("第 {0} 条规则{1}", [index + 1, issueMessage(parsed.error.issues[0])]) };
    rules.push(parsed.data);
  }

  const scopeSource = source.scope && typeof source.scope === "object" && !Array.isArray(source.scope) ? source.scope as Record<string, unknown> : null;
  return {
    ok: true,
    file: {
      kind: RULE_TRANSFER_FILE_KIND,
      version: RULE_TRANSFER_FILE_VERSION,
      exportedAt: typeof source.exportedAt === "string" ? source.exportedAt : undefined,
      scope: scopeSource
        ? {
            type: typeof scopeSource.type === "string" ? scopeSource.type : undefined,
            id: typeof scopeSource.id === "number" ? scopeSource.id : undefined,
            name: typeof scopeSource.name === "string" ? scopeSource.name : undefined,
          }
        : undefined,
      rules,
    },
  };
}

export function findRuleTransferPortConflict(rules: readonly RuleTransferFileRule[]) {
  const seen = new Map<number, number>();
  for (let index = 0; index < rules.length; index += 1) {
    const { sourcePort } = rules[index];
    if (sourcePort === 0) continue;
    const firstIndex = seen.get(sourcePort);
    if (firstIndex !== undefined) return { port: sourcePort, firstIndex, secondIndex: index };
    seen.set(sourcePort, index);
  }
  return null;
}
