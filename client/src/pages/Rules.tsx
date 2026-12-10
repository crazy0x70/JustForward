import { getFormatLocale, t as translateText, useLanguage } from "@/i18n";
import { translateErrorNotificationText } from "@/i18n/messages";
import { useAuth } from "@/_core/hooks/useAuth";
import AnimatedStatValue from "@/components/AnimatedStatValue";
import { RuleLimitsForm, newRuleLimitsForm, ruleLimitsPayload, type RuleLimitsFormValue } from "@/components/rules/RuleLimitsForm";
import { RuleUsageSummary } from "@/components/rules/RuleUsageSummary";
import { RuleCardControls } from "@/components/rules/RuleCardControls";
import { RuleBatchHostSummary } from "@/components/rules/RuleBatchHostSummary";
import { RuleCardMetadata } from "@/components/rules/RuleCardMetadata";
import ListSettings from "@/components/ListSettings";
import ColumnResizeHandle from "@/components/ColumnResizeHandle";
import { useAutoFitTableColumns } from "@/hooks/useAutoFitTableColumns";
import { useRuleTableLayout } from "@/hooks/useRuleTableLayout";
import type { RuleTableColumnId } from "@shared/ruleTableLayout";
import { isAdminManagedRule } from "../../../shared/ruleLimits";
import { forwardGroupRouteMembers } from "../../../shared/forwardGroup";
import AutoAnimateContainer from "@/components/AutoAnimateContainer";
import DashboardLayout from "@/components/DashboardLayout";
import HostViewSelect from "@/components/hosts/HostViewSelect";
import UserSelect from "@/components/UserSelect";
import { MobileFilterToggle, mobileFilterPanelClass } from "@/components/MobileFilterToggle";
import { ruleOwnerOptionIds } from "@/lib/userSelection";
import { isCompleteRuleSortScope } from "@/lib/ruleSortScope";
import { portEntryProbeHosts } from "@/lib/portEntryProbePlan";
import { LatencyRating } from "@/components/LatencyRating";
import { type LinkTestPlannedSegment } from "@/components/LinkTestLatencySummary";
import { PersistentPagination, usePersistentPageRequest, useServerPagination } from "@/components/PersistentPagination";
import { SortableDragHandle, SortableItem, SortableReorderContext, useOptimisticSortableOrder, useSortableReorder } from "@/components/SortableDragHandle";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useConfirmDialog } from "@/components/ui/confirm-dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { OptimisticSwitch, Switch } from "@/components/ui/switch";
import { Tabs } from "@/components/ui/tabs";
import { SlidingTabsList, type SlidingTabItem } from "@/components/ui/sliding-tabs";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import DataSectionLoading from "@/components/DataSectionLoading";
import { trpc } from "@/lib/trpc";
import { copyTextToClipboard } from "@/lib/clipboard";
import { downloadTextFile } from "@/lib/fileDownload";
import { pollingInterval } from "@/lib/polling";
import { adaptivePollingInterval } from "@/lib/queryPolicy";
import { buildStableRuleProbeMap, clearRuleProbeCache, hasRuleProbeAfterInvalidation, updateRuleProbeCache } from "@/lib/ruleProbeCache";
import { clearRuleStatusSnapshots, readRuleStatusSnapshots, writeRuleStatusSnapshots, type RuleVisualStatusSnapshot } from "@/lib/ruleStatusCache";
import { batchOperationErrorMessage, type BatchOperationResult } from "@/lib/batchOperations";
import { submitRuleTask } from "@/lib/ruleTaskTracker";
import type { RuleTaskAction, RuleTaskResult } from "@shared/ruleTaskQueue";
import { RULE_TRANSFER_MAX_FILE_SIZE, parseFluxRuleTransferText, serializeFluxRuleTransferText, type FluxRuleTransferEntry } from "@/lib/ruleTransfer";
import { appendRuleEntryIpv6Addresses, filterRuleEntryAddressesForDisplay, getEntryAddressFamily as addressFamily, resolveRuleEntryHost, type EntryAddressFamily } from "@/lib/ruleEntryDisplay";
import { cn } from "@/lib/utils";
import { MAX_RULE_BATCH_SELECTION, deselectPageRuleIds, ruleBatchCanAdvance, ruleBatchModeAvailable, ruleBatchModes, ruleBatchStages, selectPageRuleIds, type RuleBatchManageMode } from "@/lib/ruleBatchFlow";
import { getRuleBatchEntryHosts, matchesRuleBatchHost, ruleBatchHostLabel, ruleBatchHostOptions } from "@/lib/ruleBatchHosts";
import {
  PlusIcon, TrashIcon, PencilSimpleIcon, ArrowsLeftRightIcon, ArrowRightIcon, LightningIcon, ShieldIcon, FunnelIcon,
  PulseIcon, ArrowLineDownIcon, ArrowLineUpIcon, StethoscopeIcon, CheckCircleIcon, CaretRightIcon, XCircleIcon,
  SpinnerGapIcon, ShuffleIcon, WarningCircleIcon, CopyIcon, DownloadSimpleIcon, UploadSimpleIcon, MagnifyingGlassIcon,
  GraphIcon, HardDrivesIcon, ClipboardTextIcon, StackIcon, GridFourIcon, GitBranchIcon, ArrowCounterClockwiseIcon, PlayIcon, PauseIcon,
} from "@phosphor-icons/react";
import { FORWARD_TYPE_LABELS, FORWARD_PROTOCOL_LABELS, TUNNEL_PROTOCOLS, formatForwardRuleProtocol, isRealmTunnelProtocol, normalizeForwardProtocolSettings, type ForwardType, type ForwardProtocolKey } from "@shared/forwardTypes";
import { formatTrafficMultiplier } from "@shared/trafficMultiplier";
import { isUdpOnlyProtocol } from "@shared/latencyProbe";
import { Fragment, useState, useMemo, useEffect, useCallback, useRef, type ReactNode, type CSSProperties } from "react";
import { ContentTransition } from "@/components/ui/content-transition";
import { useMotionEnabled } from "@/components/MotionPolicy";
import { toast } from "@/lib/localizedToast";
import { useLocation, useSearch } from "wouter";
import { TcpingDetailDialog } from "@/components/rules/TcpingDetailDialog";
import { addHostNodeMeta, addTunnelHostNodeMeta, addNodeMetaAliases, findHostByAddress, hostDisplayName, hostNodeMeta, targetGeoNodeMeta } from "@/lib/linkTestNodeMeta";
import { getTunnelExitNames, getTunnelHopIds, getTunnelRouteText, tunnelHopHostName } from "@/lib/tunnelDisplay";
import { preferLastKnownForwardRuleVisualStatus, resolveForwardRuleVisualStatus } from "@/lib/forwardRuleStatus";
import { formatAddressWithPort, isValidRuleTargetHost as isValidTargetHost } from "@/lib/ruleTargetAddress";
import { buildLinkAvailabilityIndex } from "@/lib/linkAvailability";
import { useUrlTab } from "@/hooks/useUrlTab";
import { useIsMobile } from "@/hooks/useMobile";
import { formatBytesTabular as formatBytes } from "@/lib/formatBytes";
import { SelfTestDialog } from "@/components/rules/RuleSelfTestDialog";
import {
  EMPTY_RULE_CATEGORY_COUNTS, RULE_CATEGORIES, RULE_CATEGORY_STORAGE_KEY, RULE_FILTER_RESOURCE_STORAGE_KEY,
  clearRuleTrafficStatCaches, formatRuleRemoteAddressesText, getDesktopRuleTypeLabels, getRuleTypeDescriptions, getStoredRuleCardSize,
  getStoredRuleGroupCollapsed, getStoredRulePageSize, getStoredRuleViewMode, getStoredString,
  isForwardRuleVisibleByFilters, isTunnelRuleProtocolSupported, isValidPort, localizePortPolicyRangeText,
  normalizePositiveRuleNumber, normalizeRuleCategoryCounts, normalizeRuleForwardType, normalizeRuleProtocol,
  normalizeRuleResourceFilter, parseRemoteAddressesInput, parseRuleFailoverTargets, parseRuleResourceFilter,
  readCachedRuleCategoryCounts, resolveAllowedForwardTypes, resolveEditRuleRouteState, resolveResetTrafficAffectedRuleIds,
  ruleCategoryCountsEqual, ruleFilterStorageKey, sanitizeRuleTransferFilePart, storeRuleCardSize,
  storeRuleGroupCollapsed, storeRulePageSize, storeRuleViewMode, storeString, tunnelRuleForwardType, writeCachedRuleCategoryCounts,
  type RuleCardSize, type RuleCategory, type RuleCategoryCounts, type RuleDisplayMode, type RuleFilterState,
  type RuleGroupCollapsedState, type RuleGroupType, type RulePageSize, type RuleProtocol, type RuleResourceFilter,
  type RuleTransferScopeType, type RuleViewMode,
} from "@/lib/rulePageHelpers";

type RuleRouteMode = "local" | "tunnel" | "chain" | "group";
type ProxyProtocolVersion = 1 | 2;
type FailoverStrategy = "fallback" | "round_robin" | "random" | "ip_hash";
type RuleFormData = {
  limits: RuleLimitsFormValue; hostId: number | null; name: string; routeMode: RuleRouteMode;
  forwardType: ForwardType; protocol: "tcp" | "udp" | "both"; tunnelId: number | null; forwardGroupId: number | null;
  sourcePort: number; targetIp: string; targetPort: number; remoteAddressesText: string;
  failoverEnabled: boolean; failoverStrategy: FailoverStrategy; failoverSeconds: number; recoverSeconds: number; autoFailback: boolean;
};
type BatchEditFormData = Pick<RuleFormData, "routeMode" | "forwardType" | "tunnelId" | "forwardGroupId" | "targetIp" | "targetPort">;
type FluxImportLineResult = { lineNumber: number; line: string; success: boolean; message: string };
type RuleSortableRenderState = { itemProps: any; handleProps: any; isDragging: boolean; isDropTarget: boolean };
type EntryAddress = { label: string; value: string };
type LiteralAddressFamily = "ipv4" | "ipv6";
type KernelForwardWarningInput = { rule: any; host?: any | null; group?: any | null; hosts?: any[]; hostById?: Map<number, any>; forwardGroupById?: Map<number, any> };
type RuleTargetGeo = { address: string; resolvedAddress: string; geoCountryCode: string; geoCountryName: string | null; geoRegion: string | null; geoEmoji: string | null; geoLatitudeMicro: number | null; geoLongitudeMicro: number | null };

const isForwardGroupBackedRouteModeValue = (mode: RuleRouteMode, forwardGroupId?: number | null) =>
  mode === "chain" || mode === "group" || (mode === "local" && Number(forwardGroupId || 0) > 0);
const normalizeFailoverStrategy = (v: unknown): FailoverStrategy =>
  v === "round_robin" || v === "random" || v === "ip_hash" || v === "fallback" ? v : "fallback";
const defaultForm: RuleFormData = {
  limits: newRuleLimitsForm(), hostId: null, name: "", routeMode: "local", forwardType: "iptables",
  protocol: "both", tunnelId: null, forwardGroupId: null, sourcePort: 0, targetIp: "", targetPort: 0,
  remoteAddressesText: "", failoverEnabled: false, failoverStrategy: "fallback", failoverSeconds: 60, recoverSeconds: 120, autoFailback: true,
};
const gostTunnelModes = new Set(["tls", "wss", "tcp", "mtls", "mwss", "mtcp", "realm_tls", "realm_wss", "realm_ws", "realm_tcp"]);
const RULE_SORT_CATEGORY_RANK = new Map<RuleTransferScopeType, number>((["local", "tunnel", "chain", "group"] as const).map((c, i) => [c, i]));
const RULE_PAGE_SIZE_OPTIONS: RulePageSize[] = [12, 24, 36, 48];
const AVAILABILITY_DOT_CLASS: Record<string, string> = {
  available: "bg-chart-2", degraded: "bg-amber-400", pending: "bg-amber-400", unavailable: "bg-destructive/70", disabled: "bg-muted-foreground/30",
};
const RULE_VISUAL_STYLE = {
  running: { dot: "bg-emerald-500", tableDot: "bg-emerald-500", pill: "border-emerald-500/25 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400" },
  error: { dot: "bg-destructive/80", tableDot: "bg-destructive", pill: "border-destructive/25 bg-destructive/10 text-destructive" },
  pending: { dot: "bg-amber-400", tableDot: "bg-amber-400", pill: "border-amber-500/25 bg-amber-500/10 text-amber-600 dark:text-amber-400" },
  disabled: { dot: "bg-muted-foreground/35", tableDot: "bg-muted-foreground/45", pill: "border-kumo-hairline bg-kumo-recessed text-muted-foreground" },
} as const;

const indexById = <T extends { id?: any }>(items: readonly T[] | undefined) => new Map<number, T>((items || []).map((i) => [Number(i.id), i]));
const availabilityLabel = (status: string | undefined, fallback?: string) =>
  status === "available" ? translateText("可用") : status === "degraded" ? translateText("部分可用")
  : status === "pending" ? translateText("等待检测") : status === "unavailable" ? translateText("不可用")
  : fallback || translateText("已停用");
function pushUniqueEntryAddress(rows: EntryAddress[], label: string, value: unknown) {
  const text = String(value || "").trim();
  if (text && !rows.some((r) => r.value === text)) rows.push({ label, value: text });
}
function hostDdnsDomain(host: any | null | undefined) { return host?.ddnsEnabled ? String(host?.ddnsDomain || "").trim() : ""; }
function hostAutoIpv4(host: any | null | undefined) { const v = String(host?.ipv4 || "").trim(); if (v) return v; const ip = String(host?.ip || "").trim(); return ip && !ip.includes(":") ? ip : ""; }
function hostAutoIpv6(host: any | null | undefined) { const v = String(host?.ipv6 || "").trim(); if (v) return v; const ip = String(host?.ip || "").trim(); return ip && ip.includes(":") ? ip : ""; }
function getHostEntryAddresses(host: any | null | undefined): EntryAddress[] {
  const rows: EntryAddress[] = [];
  const manualEntry = String(host?.entryIp || "").trim();
  const ddnsDomain = hostDdnsDomain(host);
  const ipv4 = hostAutoIpv4(host), ipv6 = hostAutoIpv6(host);
  const manualIsDomain = addressFamily(manualEntry) === "hostname";
  if (manualEntry && manualIsDomain) pushUniqueEntryAddress(rows, "自定义", manualEntry);
  if (ddnsDomain) pushUniqueEntryAddress(rows, "DDNS", ddnsDomain);
  if (manualEntry && !manualIsDomain) pushUniqueEntryAddress(rows, "入口", manualEntry);
  if (!manualEntry && !ddnsDomain) pushUniqueEntryAddress(rows, ipv4 ? "IPv4" : ipv6 ? "IPv6" : "IP", ipv4 || ipv6 || host?.ip);
  if (ipv6) pushUniqueEntryAddress(rows, "IPv6", ipv6);
  return rows;
}
function getHostEntryAddress(host: any | null | undefined): string { return getHostEntryAddresses(host)[0]?.value || ""; }
function normalizeForwardGroupModeForRule(group: any | null | undefined) {
  const mode = String(group?.groupMode || "failover");
  return mode === "port" || mode === "chain" || mode === "entry" || mode === "exit" ? mode : "failover";
}
function isForwardChainGroup(group: any | null | undefined) { return normalizeForwardGroupModeForRule(group) === "chain"; }
function getForwardGroupRouteLabel(group: any | null | undefined) {
  const mode = normalizeForwardGroupModeForRule(group);
  return mode === "port" ? translateText("端口转发") : mode === "chain" ? translateText("转发链") : translateText("转发组");
}
const getRuleForwardGroupKind = (rule: any, forwardGroupById: Map<number, any>): "local" | "chain" | "group" | null => {
  const groupId = Number(rule?.forwardGroupId || 0);
  if (!groupId) return null;
  const mode = normalizeForwardGroupModeForRule(forwardGroupById.get(groupId));
  return mode === "port" ? "local" : mode === "chain" ? "chain" : "group";
};
const isTunnelForwardRule = (rule: any) => (rule?.forwardType === "gost" || rule?.forwardType === "realm") && Number(rule?.tunnelId || 0) > 0;
const getRuleCategory = (rule: any, forwardGroupById: Map<number, any>): Exclude<RuleCategory, "all"> =>
  getRuleForwardGroupKind(rule, forwardGroupById) ?? (isTunnelForwardRule(rule) ? "tunnel" : "local");
const isGostTunnelForMainBackup = (tunnel: any | null | undefined) => gostTunnelModes.has(String(tunnel?.mode || "").toLowerCase());
const isForwardGroupMainBackupTunnelSupported = (group: any | null | undefined, tunnelById: Map<number, any>) => {
  if (!group || isForwardChainGroup(group) || String(group?.groupType || "") !== "tunnel") return false;
  const members = (Array.isArray(group.members) ? group.members : []).filter((m: any) => m?.isEnabled !== false && Number(m?.tunnelId || 0) > 0);
  return members.length > 0 && members.every((m: any) => isGostTunnelForMainBackup(tunnelById.get(Number(m.tunnelId))));
};
const isKernelForwardType = (type: unknown) => { const t = String(type || "").trim().toLowerCase(); return t === "iptables" || t === "nftables"; };
const familyLabel = (f: EntryAddressFamily) => f === "ipv4" ? "IPv4" : f === "ipv6" ? "IPv6" : f === "hostname" ? translateText("域名") : translateText("未知协议族");
const addLiteralHostFamily = (families: Set<LiteralAddressFamily>, value: unknown) => {
  const f = addressFamily(value);
  if (f === "ipv4" || f === "ipv6") families.add(f);
};
const literalFamilySet = (value: unknown) => { const s = new Set<LiteralAddressFamily>(); addLiteralHostFamily(s, value); return s; };
const isSelectableForwardRuleGroup = (group: any | null | undefined) => {
  const mode = normalizeForwardGroupModeForRule(group);
  return mode === "port" || mode === "failover" || mode === "chain";
};
const getForwardGroupKindLabel = (group: any | null | undefined) => {
  const mode = normalizeForwardGroupModeForRule(group);
  if (mode === "port") return translateText("端口转发");
  if (mode === "chain") return translateText("转发链");
  if (mode === "entry") return translateText("入口组");
  if (mode === "exit") return translateText("出口组");
  return group?.groupType === "tunnel" ? translateText("隧道组") : translateText("主机组");
};
const normalizeAddressKey = (value: unknown) => String(value || "").trim().replace(/^\[/, "").replace(/\]$/, "").toLowerCase();
const getForwardGroupRuleForwardType = (group: any | null | undefined, fallback: ForwardType | undefined = "iptables"): ForwardType =>
  !group ? (fallback || "iptables") : (!isForwardChainGroup(group) && String(group?.groupType || "") === "tunnel") ? "gost" : normalizeRuleForwardType(group?.forwardType || fallback);
const normalizeProxyProtocolVersion = (value: unknown): ProxyProtocolVersion => (Number(value) === 2 ? 2 : 1);

function RuleGroupItems({ open, className, children }: { open: boolean; className: string; children: ReactNode }) {
  return open ? <div className={cn("pearl-disclosure-grid", className)}>{children}</div> : null;
}
function RuleRouteTransition({ className, children }: { transitionKey: string; className?: string; children: ReactNode }) {
  return <div className={className}>{children}</div>;
}
function RuleCardModeTransition({ mode, className, children }: { mode: RuleCardSize; className?: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const motionEnabled = useMotionEnabled();
  const mountedModeRef = useRef<RuleCardSize | null>(null);
  useEffect(() => {
    if (mountedModeRef.current === null || mountedModeRef.current === mode) { mountedModeRef.current = mode; return; }
    mountedModeRef.current = mode;
    const element = ref.current;
    if (!element || !motionEnabled || typeof element.animate !== "function") return;
    const anim = element.animate([{ opacity: 0.9, transform: "translate3d(0, 4px, 0)" }, { opacity: 1, transform: "translate3d(0, 0, 0)" }], { duration: 140, easing: "cubic-bezier(0.22, 1, 0.36, 1)" });
    return () => anim.cancel();
  }, [mode, motionEnabled]);
  return <div ref={ref} className={className}>{children}</div>;
}

const routeModeSelectPrompt = (mode: RuleRouteMode) =>
  mode === "local" ? translateText("请选择端口转发") : mode === "chain" ? translateText("请选择转发链") : translateText("请选择转发组");
const routeModeUseLabel = (mode: RuleRouteMode, legacyLocalEdit = false) =>
  mode === "local" ? (legacyLocalEdit ? translateText("迁移到新版端口转发") : translateText("使用端口转发")) : mode === "chain" ? translateText("使用转发链") : translateText("使用转发组");

function ClearableSearchInput({ value, onChange, placeholder, clearLabel, disabled, inputClassName = "h-9 pl-8 pr-8 text-xs", iconClassName = "left-2.5 h-3.5 w-3.5", clearBtnClassName = "right-2", wrapperClassName = "relative" }: {
  value: string; onChange: (v: string) => void; placeholder: string; clearLabel: string; disabled?: boolean;
  inputClassName?: string; iconClassName?: string; clearBtnClassName?: string; wrapperClassName?: string;
}) {
  return (
    <div className={wrapperClassName}>
      <MagnifyingGlassIcon className={cn("pointer-events-none absolute top-1/2 -translate-y-1/2 text-muted-foreground", iconClassName)} />
      <Input value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} className={inputClassName} />
      {value && (
        <button type="button" aria-label={clearLabel} disabled={disabled} onClick={() => onChange("")}
          className={cn("absolute top-1/2 inline-flex h-4 w-4 -translate-y-1/2 items-center justify-center rounded-full text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring", clearBtnClassName)}>
          <XCircleIcon className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  );
}

function AmberWarningBox({ text, className = "text-xs" }: { text: string; className?: string }) {
  return (
    <div className={cn("rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2.5 text-amber-700 dark:text-amber-300", className)}>
      <div className="flex min-w-0 items-start gap-2"><WarningCircleIcon className="mt-0.5 h-4 w-4 shrink-0" /><span className="min-w-0 leading-5">{text}</span></div>
    </div>
  );
}

function getTunnelDisplay(tunnel: any | null | undefined, _showNginxLabel = false) {
  const mode = String(tunnel?.mode || "").toLowerCase();
  if (isRealmTunnelProtocol(mode)) return { shortLabel: `Realm · ${mode.replace(/^realm_/, "").toUpperCase()}`, badgeLabel: translateText("隧道 / Realm"), toolLabel: translateText("Realm 隧道") };
  if (gostTunnelModes.has(mode)) return { shortLabel: `GOST · ${mode.toUpperCase()}`, badgeLabel: translateText("隧道 / GOST"), toolLabel: translateText("GOST 隧道") };
  return { shortLabel: mode ? mode.toUpperCase() : translateText("隧道"), badgeLabel: mode ? translateText("隧道 / {0}", [mode.toUpperCase()]) : translateText("隧道"), toolLabel: translateText("隧道转发") };
}

function hostEntryFamilies(host: any | null | undefined) {
  const families = new Set<LiteralAddressFamily>();
  const manualEntry = String(host?.entryIp || "").trim();
  if (manualEntry) {
    addLiteralHostFamily(families, manualEntry);
  } else if (hostDdnsDomain(host)) {
    const ipVer = String(host?.ddnsIpVersion || "").trim().toLowerCase(), rec = String(host?.ddnsRecordType || "").trim().toUpperCase();
    if (ipVer === "both" || rec === "BOTH") { families.add("ipv4"); families.add("ipv6"); }
    if (ipVer === "ipv6" || rec === "AAAA") families.add("ipv6");
    else if (ipVer === "ipv4" || rec === "A") families.add("ipv4");
  } else {
    addLiteralHostFamily(families, hostAutoIpv4(host) || hostAutoIpv6(host) || host?.ip);
  }
  return families;
}

const warningHostName = (host: any | null | undefined, fallback: string) => String(host?.name || fallback).trim();
const enabledHostMembers = (group: any | null | undefined) =>
  [...(group?.members || [])].filter((m: any) => m?.memberType !== "tunnel" && m?.isEnabled !== false && Number(m?.hostId || 0) > 0)
    .sort((a: any, b: any) => Number(a.priority || 0) - Number(b.priority || 0));
const lookupHostForWarning = (hosts: any[] | undefined, hostById: Map<number, any> | undefined, hostId: number) =>
  !Number.isFinite(hostId) || hostId <= 0 ? null : hostById?.get(hostId) || (hosts || []).find((h: any) => Number(h.id) === hostId) || null;
const resolveChainConnectHostForWarning = (member: any, host: any | null | undefined) => {
  const stored = String(member?.connectHost || "").trim();
  return stored && (stored === String(host?.tunnelEntryIp || "").trim() || stored === String(host?.ipv6 || "").trim()) ? stored : getHostEntryAddress(host) || stored;
};
function kernelFamilyWarning(toolLabel: string, fromLabel: string, sourceFamilies: Set<LiteralAddressFamily>, targetLabel: string, targetFamily: EntryAddressFamily) {
  if (targetFamily !== "ipv4" && targetFamily !== "ipv6") return null;
  const families = Array.from(sourceFamilies);
  if (families.length === 0) return null;
  if (!families.includes(targetFamily)) {
    return translateText("{0} 属于内核 NAT/防火墙规则，不能把 {1} 入口直接转成 {2} 目标；{3} 到 {4} 需要改用 realm/socat/gost 等用户态转发，或把两端统一到同一协议族。", [toolLabel, familyLabel(families[0]), familyLabel(targetFamily), fromLabel, targetLabel]);
  }
  const other = families.length > 1 ? families.find((f) => f !== targetFamily) : null;
  return other ? translateText("{0} 属于内核 NAT/防火墙规则，{1} 同时暴露 IPv4/IPv6，但 {2} 只明确为 {3}；使用 {4} 入口访问时可能不通，跨 IPv4/IPv6 建议改用用户态转发。", [toolLabel, fromLabel, targetLabel, familyLabel(targetFamily), familyLabel(other)]) : null;
}

function buildKernelChainForwardWarning({ rule, group, hosts, hostById, forwardGroupById, toolLabel }: KernelForwardWarningInput & { group: any; toolLabel: string }) {
  const members = enabledHostMembers(group);
  if (!members.length) return null;
  const getHost = (id: number) => lookupHostForWarning(hosts, hostById, id);
  const hostEntryLbl = (h: any, prefix: string, id: unknown) => translateText("{0} 入口", [warningHostName(h, translateText(prefix, [Number(id || 0) || ""]))]);
  const firstMember = members[0], firstHost = getHost(Number(firstMember.hostId || 0));
  const entryGroup = Number(group?.entryGroupId || 0) > 0 ? forwardGroupById?.get(Number(group.entryGroupId)) : null;
  const entryMembers = entryGroup && normalizeForwardGroupModeForRule(entryGroup) === "entry" ? enabledHostMembers(entryGroup) : [];
  const firstConnect = resolveChainConnectHostForWarning(firstMember, firstHost);
  let inboundFamilies = entryMembers.length ? literalFamilySet(firstConnect) : hostEntryFamilies(firstHost);
  if (entryMembers.length) {
    const firstName = warningHostName(firstHost, translateText("主机{0}", [Number(firstMember.hostId || 0) || ""]));
    for (const em of entryMembers) {
      const eh = getHost(Number(em.hostId || 0));
      const w = kernelFamilyWarning(toolLabel, hostEntryLbl(eh, "入口主机{0}", em.hostId), hostEntryFamilies(eh), translateText("{0} 连接地址", [firstName]), addressFamily(firstConnect));
      if (w) return w;
    }
    if (!inboundFamilies.size) inboundFamilies = hostEntryFamilies(firstHost);
  }
  for (let i = 0; i < members.length - 1; i++) {
    const cur = members[i], next = members[i + 1];
    const curHost = getHost(Number(cur.hostId || 0)), nextHost = getHost(Number(next.hostId || 0));
    const nextConnect = resolveChainConnectHostForWarning(next, nextHost);
    const w = kernelFamilyWarning(toolLabel, hostEntryLbl(curHost, "主机{0}", cur.hostId), inboundFamilies, translateText("{0} 连接地址", [warningHostName(nextHost, translateText("主机{0}", [Number(next.hostId || 0) || ""]))]), addressFamily(nextConnect));
    if (w) return w;
    inboundFamilies = literalFamilySet(nextConnect);
    if (!inboundFamilies.size) inboundFamilies = hostEntryFamilies(nextHost);
  }
  const last = members[members.length - 1];
  return kernelFamilyWarning(toolLabel, hostEntryLbl(getHost(Number(last.hostId || 0)), "主机{0}", last.hostId), inboundFamilies, translateText("最终目标 {0}", [String(rule?.targetIp || "").trim() || "-"]), addressFamily(rule?.targetIp));
}

function buildKernelForwardWarning({ rule, host, group, hosts = [], hostById, forwardGroupById }: KernelForwardWarningInput) {
  const forwardType = String(rule?.forwardType || "").trim().toLowerCase();
  if (!isKernelForwardType(forwardType)) return null;
  const toolLabel = FORWARD_TYPE_LABELS[forwardType as ForwardType] || forwardType;
  const activeGroup = group || (Number(rule?.forwardGroupId || 0) > 0 ? forwardGroupById?.get(Number(rule.forwardGroupId)) : null);
  if (activeGroup && isForwardChainGroup(activeGroup)) return buildKernelChainForwardWarning({ rule, group: activeGroup, hosts, hostById, forwardGroupById, toolLabel });
  if (activeGroup && normalizeForwardGroupModeForRule(activeGroup) === "failover" && activeGroup.groupType === "host") {
    for (const m of enabledHostMembers(activeGroup)) {
      const mh = lookupHostForWarning(hosts, hostById, Number(m.hostId || 0));
      const w = kernelFamilyWarning(toolLabel, translateText("{0} 入口", [warningHostName(mh, translateText("成员主机{0}", [Number(m.hostId || 0) || ""]))]), hostEntryFamilies(mh), translateText("最终目标 {0}", [String(rule?.targetIp || "").trim() || "-"]), addressFamily(rule?.targetIp));
      if (w) return w;
    }
    return null;
  }
  const entryHost = host || lookupHostForWarning(hosts, hostById, Number(rule?.hostId || 0));
  return entryHost ? kernelFamilyWarning(toolLabel, translateText("{0} 入口", [warningHostName(entryHost, translateText("入口主机"))]), hostEntryFamilies(entryHost), translateText("目标 {0}", [String(rule?.targetIp || "").trim() || "-"]), addressFamily(rule?.targetIp)) : null;
}

function ruleRouteHostIds(rule: any, tunnelById: Map<number, any>, forwardGroupById: Map<number, any>) {
  const group = rule.forwardGroupId ? forwardGroupById.get(Number(rule.forwardGroupId)) : null;
  if (isTunnelForwardRule(rule)) return getTunnelHopIds(tunnelById.get(Number(rule.tunnelId)));
  if (group && group.groupType !== "tunnel") {
    const member = forwardGroupRouteMembers(group).find((i: any) => i.memberType !== "tunnel" && Number(i.hostId || 0) > 0);
    if (member) return [Number(member.hostId)];
  }
  return [Number(rule.hostId || 0)].filter((id) => id > 0);
}


function RulesContent() {
  const language = useLanguage();
  const desktopRuleTypeLabels = getDesktopRuleTypeLabels();
  const ruleTypeDescriptions = getRuleTypeDescriptions();
  const failoverStrategyOptions: Array<{ value: FailoverStrategy; label: string }> = [
    { value: "fallback", label: translateText("主备模式 - 自上而下") },
    { value: "round_robin", label: translateText("轮询模式 - 依次轮换") },
    { value: "random", label: translateText("随机模式 - 随机选择") },
    { value: "ip_hash", label: translateText("哈希模式 - IP哈希") },
  ];
  const failoverStrategyLabels: Record<FailoverStrategy, string> = {
    fallback: translateText("主备"), round_robin: translateText("轮询"), random: translateText("随机"), ip_hash: translateText("IP哈希"),
  };
  const unsupportedProtocolTitle = translateText("当前转发方式已停用，请编辑并切换到可用资源");
  const revokedResourceTitle = translateText("资源授权已失效，请编辑规则并选择当前有权限的端口转发或隧道");
  const ruleTransferScopeLabels: Record<RuleTransferScopeType, string> = {
    local: translateText("端口转发"), tunnel: translateText("隧道转发"), chain: translateText("端口转发"), group: translateText("端口转发"),
  };
  const ruleTransferScopeOptions: Array<{ value: RuleTransferScopeType; label: string }> = [
    { value: "tunnel", label: translateText("隧道转发") },
    { value: "local", label: translateText("端口转发") },
  ];
  const confirmDialog = useConfirmDialog();
  const { user } = useAuth();
  const tableLayout = useRuleTableLayout(user);
  const ruleTableRef = useRef<HTMLTableElement | null>(null);
  const [, setLocation] = useLocation();
  const search = useSearch();
  const isMobile = useIsMobile();
  const utils = trpc.useUtils();
  const [ruleProbeCacheRevision, setRuleProbeCacheRevision] = useState(0);
  const invalidatedRuleProbeIdsRef = useRef(new Set<number>());
  const invalidateRuleProbeStatuses = useCallback((ruleIds: Iterable<number> | undefined) => {
    if (!ruleIds) return;
    const ids = Array.from(new Set(Array.from(ruleIds)
      .map(Number)
      .filter((id) => Number.isInteger(id) && id > 0)));
    if (ids.length === 0) return;
    ids.forEach((id) => invalidatedRuleProbeIdsRef.current.add(id));
    clearRuleProbeCache(user?.id, ids);
    clearRuleStatusSnapshots(user?.id, ids);
    setRuleProbeCacheRevision((revision) => revision + 1);
  }, [user?.id]);
  const [secondaryQueriesReady, setSecondaryQueriesReady] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setSecondaryQueriesReady(true), 300);
    return () => window.clearTimeout(timer);
  }, []);
  const normalPollOpts = { refetchInterval: adaptivePollingInterval(pollingInterval("normal")), staleTime: 10_000, refetchOnWindowFocus: false } as const;
  const { data: hosts, isFetched: hostsFetched } = trpc.hosts.options.useQuery(undefined, { staleTime: 60000, refetchOnWindowFocus: false });
  const { data: tunnels } = trpc.tunnels.options.useQuery(undefined, normalPollOpts);
  const { data: forwardGroups, isFetched: forwardGroupsFetched, isError: forwardGroupsError } = trpc.forwardGroups.options.useQuery(undefined, normalPollOpts);
  const { data: systemSettings, isFetched: systemSettingsFetched } = trpc.system.getSettings.useQuery(undefined, { enabled: secondaryQueriesReady, staleTime: 60000, refetchOnWindowFocus: false });

  const [showDialog, setShowDialog] = useState(false);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [editingOriginalProtocol, setEditingOriginalProtocol] = useState<RuleProtocol | null>(null);
  const [legacyLocalRuleEditId, setLegacyLocalRuleEditId] = useState<number | null>(null);
  const [editingForwardGroupRuleId, setEditingForwardGroupRuleId] = useState<number | null>(null);
  const [deleteRule, setDeleteRule] = useState<any | null>(null);
  const [resetTrafficTarget, setResetTrafficTarget] = useState<{ scope: "all" } | { scope: "rule"; rule: any } | null>(null);
  const [showCopyDialog, setShowCopyDialog] = useState(false);
  const [form, setForm] = useState<RuleFormData>(defaultForm);
  useEffect(() => {
    if (showDialog && !editingId) setForm(prev => ({ ...prev, limits: newRuleLimitsForm() }));
  }, [showDialog, editingId]);
  const filterResourceStorageKey = ruleFilterStorageKey(RULE_FILTER_RESOURCE_STORAGE_KEY, user);
  const ruleCategoryStorageKey = ruleFilterStorageKey(RULE_CATEGORY_STORAGE_KEY, user);
  const [filterResource, setFilterResource] = useState<RuleResourceFilter>(() => normalizeRuleResourceFilter(getStoredString(filterResourceStorageKey, "all")));
  const [ruleResourceMenuOpen, setRuleResourceMenuOpen] = useState(false);
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);
  const [ruleResourceMenuType, setRuleResourceMenuType] = useState<RuleTransferScopeType>(parseRuleResourceFilter(getStoredString(filterResourceStorageKey, "all")).type || "local");
  const [filterUser, setFilterUser] = useState<string>("self");
  const previousFilterIdentity = useRef(filterResourceStorageKey);
  useEffect(() => {
    if (previousFilterIdentity.current === filterResourceStorageKey) return;
    previousFilterIdentity.current = filterResourceStorageKey;
    const nextResource = normalizeRuleResourceFilter(getStoredString(filterResourceStorageKey, "all"));
    setFilterResource(nextResource); setRuleResourceMenuType(parseRuleResourceFilter(nextResource).type || "local"); setFilterUser("self");
  }, [filterResourceStorageKey]);
  const [ruleSearchQuery, setRuleSearchQuery] = useState("");
  const [ruleCategory, setRuleCategory] = useUrlTab<RuleCategory>({ values: RULE_CATEGORIES, defaultValue: "all", storageKey: ruleCategoryStorageKey });
  const [viewMode, setViewMode] = useState<RuleViewMode>(() => getStoredRuleViewMode());
  const [ruleCardSize, setRuleCardSize] = useState<RuleCardSize>(() => getStoredRuleCardSize());
  const effectiveViewMode: RuleViewMode = isMobile ? "card" : viewMode;
  const effectiveRuleCardSize: RuleCardSize = isMobile ? "standard" : ruleCardSize;
  const [rulePageSize, setRulePageSize] = useState<RulePageSize>(() => getStoredRulePageSize(getStoredRuleCardSize() === "compact" ? 24 : 12));
  const [ruleGroupCollapsed, setRuleGroupCollapsed] = useState<RuleGroupCollapsedState>(() => getStoredRuleGroupCollapsed());
  const selectedRulesQuery = useMemo(() => {
    if (user?.role !== "admin") return undefined;
    return filterUser === "all" ? { scope: "all" as const } : { userId: Number(filterUser === "self" ? user.id : filterUser) };
  }, [filterUser, user?.id, user?.role]);
  const effectiveRulesQuery = selectedRulesQuery || undefined;
  const [copyManageMode, setCopyManageMode] = useState<RuleBatchManageMode>("copy");
  const createOwnerUserId = user?.role === "admin" && filterUser !== "self" && filterUser !== "all" ? Number(filterUser) : undefined;
  const [portStatus, setPortStatus] = useState<"idle" | "checking" | "available" | "used">("idle");
  const [portRangeError, setPortRangeError] = useState<string | null>(null);
  const [portConfigurationError, setPortConfigurationError] = useState<string | null>(null);
  const latestPortCheckRef = useRef(0), latestRandomPortRef = useRef(0);
  const [copyRuleIds, setCopyRuleIds] = useState<number[]>([]);
  const [selectedRuleIds, setSelectedRuleIds] = useState<number[]>([]);
  const [fetchedAdminManagedRuleIds, setFetchedAdminManagedRuleIds] = useState<Set<number>>(() => new Set());
  const [inlineBatchWorking, setInlineBatchWorking] = useState(false);
  const [selectingAllFiltered, setSelectingAllFiltered] = useState(false);
  const selectAllFilteredRequestRef = useRef(0);
  const previousRulePageIdsRef = useRef<{ key: string; page: number; ids: Set<number> } | null>(null);
  const [copyRuleSearch, setCopyRuleSearch] = useState("");
  const [copyRuleCategory, setCopyRuleCategory] = useState<RuleCategory>("all");
  const [copyRuleHostId, setCopyRuleHostId] = useState("all");
  useEffect(() => {
    setCopyRuleHostId("all");
    setCopyRuleIds([]);
  }, [filterUser, user?.id]);
  useEffect(() => {
    selectAllFilteredRequestRef.current += 1; setSelectingAllFiltered(false);
    setSelectedRuleIds([]); setFetchedAdminManagedRuleIds(new Set());
  }, [filterUser, user?.id]);
  const [batchStep, setBatchStep] = useState(1);
  const copyBodyRef = useRef<HTMLDivElement>(null);
  useEffect(() => { copyBodyRef.current?.scrollTo({ top: 0 }); }, [batchStep, copyManageMode]);
  const [copyTargetScopeType, setCopyTargetScopeType] = useState<RuleTransferScopeType>("local");
  const [copyTargetResourceIds, setCopyTargetResourceIds] = useState<number[]>([]);
  const copyTargetSelectionRef = useRef<{ scopeType: RuleTransferScopeType; resourceIds: number[] }>({ scopeType: "local", resourceIds: [] });
  const commitCopyTargetSelection = useCallback((scopeType: RuleTransferScopeType, resourceIds: readonly number[]) => {
    const normalizedIds = Array.from(new Set(resourceIds.map(Number).filter((id) => Number.isInteger(id) && id > 0)));
    copyTargetSelectionRef.current = { scopeType, resourceIds: normalizedIds };
    setCopyTargetScopeType(scopeType); setCopyTargetResourceIds(normalizedIds);
  }, []);
  const [copyTargetSearch, setCopyTargetSearch] = useState("");
  const [copyConflictStrategy, setCopyConflictStrategy] = useState<"skip" | "auto" | "error">("auto");
  const [copyWorking, setCopyWorking] = useState(false);
  const [batchEditForm, setBatchEditForm] = useState<BatchEditFormData>({ routeMode: "local", forwardType: defaultForm.forwardType, tunnelId: null, forwardGroupId: null, targetIp: "", targetPort: 0 });
  const [showExportDialog, setShowExportDialog] = useState(false);
  const [exportScopeType, setExportScopeType] = useState<RuleTransferScopeType>("tunnel");
  const [exportResourceId, setExportResourceId] = useState("");
  const exportUserPickedRef = useRef(false);
  const [showImportDialog, setShowImportDialog] = useState(false);
  const [importScopeType, setImportScopeType] = useState<RuleTransferScopeType>("tunnel");
  const [importResourceId, setImportResourceId] = useState("");
  const [importText, setImportText] = useState("");
  const [importResults, setImportResults] = useState<FluxImportLineResult[]>([]);
  const [importFileInputKey, setImportFileInputKey] = useState(0);
  const importFileInputRef = useRef<HTMLInputElement>(null);
  const [importingRules, setImportingRules] = useState(false);
  const importingRulesRef = useRef(false);
  const rulePageRequest = usePersistentPageRequest("justforward.rules.page");
  const rulePageResource = parseRuleResourceFilter(filterResource);
  const rulePageFilterKey = [filterUser, filterResource, ruleCategory, ruleSearchQuery.trim(), rulePageSize].join(":");
  const previousRulePageFilterKey = useRef(rulePageFilterKey);
  useEffect(() => {
    if (previousRulePageFilterKey.current === rulePageFilterKey) return;
    previousRulePageFilterKey.current = rulePageFilterKey; rulePageRequest.setPage(1);
  }, [rulePageFilterKey, rulePageRequest.setPage]);
  useEffect(() => {
    selectAllFilteredRequestRef.current += 1;
    setSelectingAllFiltered(false);
    return () => { selectAllFilteredRequestRef.current += 1; };
  }, [rulePageFilterKey]);
  const rulePageQuery = trpc.rules.listPage.useQuery({
    ...(effectiveRulesQuery || {}), page: rulePageRequest.page, pageSize: rulePageSize,
    resourceType: rulePageResource.type, resourceId: rulePageResource.id, category: ruleCategory, search: ruleSearchQuery,
  }, { ...normalPollOpts, placeholderData: (p) => p });
  const needsFullRuleList = showCopyDialog || showExportDialog;
  const fullRulesQuery = trpc.rules.list.useQuery(effectiveRulesQuery as any, { enabled: needsFullRuleList, ...normalPollOpts, placeholderData: (p: any) => p });
  useEffect(() => { if (showCopyDialog || showExportDialog) void fullRulesQuery.refetch(); }, [showCopyDialog, showExportDialog]);
  const { data: ruleListSummary, isLoading: ruleListSummaryInitialLoading, isPlaceholderData: ruleListSummaryPlaceholder } = trpc.rules.listSummary.useQuery({
    ...(effectiveRulesQuery || {}), resourceType: rulePageResource.type, resourceId: rulePageResource.id, category: ruleCategory, search: ruleSearchQuery,
  }, { enabled: secondaryQueriesReady, ...normalPollOpts, placeholderData: (p) => p });
  const ruleListSummaryLoading = ruleListSummaryInitialLoading || ruleListSummaryPlaceholder;
  const [stableRuleListSummary, setStableRuleListSummary] = useState<any | null>(null);
  useEffect(() => { if (ruleListSummary && !ruleListSummaryPlaceholder) setStableRuleListSummary(ruleListSummary); }, [ruleListSummary, ruleListSummaryPlaceholder]);
  const rules = rulePageQuery.data?.items as any[] | undefined;
  const isLoading = rulePageQuery.isLoading;
  const ruleListDataReady = rulePageQuery.data !== undefined && !rulePageQuery.isPlaceholderData;
  const [stableRulePageMeta, setStableRulePageMeta] = useState({ activeItems: 0, totalItems: 0, scopeTotalItems: 0 });
  useEffect(() => {
    if (!rulePageQuery.data || rulePageQuery.isPlaceholderData) return;
    setStableRulePageMeta({
      activeItems: Math.max(0, Number(rulePageQuery.data.activeItems) || 0),
      totalItems: Math.max(0, Number(rulePageQuery.data.totalItems) || 0),
      scopeTotalItems: Math.max(0, Number(rulePageQuery.data.scopeTotalItems) || 0),
    });
  }, [rulePageQuery.data, rulePageQuery.isPlaceholderData]);
  const rulePageMeta = rulePageQuery.data ?? stableRulePageMeta;
  const ruleScopeTotal = Math.max(0, Number(rulePageMeta.scopeTotalItems) || 0);

  const ownerOptionIds = useMemo(() => ruleOwnerOptionIds(rules || [], createOwnerUserId), [rules, createOwnerUserId]);
  const { data: users } = trpc.users.optionsByIds.useQuery({ ids: ownerOptionIds }, { enabled: user?.role === "admin" && ownerOptionIds.length > 0, staleTime: 60_000, refetchOnWindowFocus: false });
  const canAdd = user?.role === "admin" || user?.canAddRules === true;
  const rulePermissionLoading = user?.role !== "admin" && user?.canAddRules !== true && !secondaryQueriesReady;

  const invalidateRuleQueries = useCallback(async (opts?: { traffic?: boolean; auth?: boolean; refetchFull?: boolean }) => {
    await Promise.all([
      utils.rules.list.invalidate(), utils.rules.listPage.invalidate(), utils.rules.listSummary.invalidate(),
      ...(opts?.traffic ? [utils.rules.trafficSummary.invalidate()] : []),
      ...(opts?.auth ? [utils.auth.me.invalidate()] : []),
    ]);
    if (opts?.refetchFull) await fullRulesQuery.refetch();
  }, [utils, fullRulesQuery]);

  const createMutation = trpc.rules.create.useMutation({
    onSuccess: (data) => { void invalidateRuleQueries(); setShowDialog(false); resetForm(); toast.success(data.sourcePort ? translateText("规则创建成功，源端口: {0}", [data.sourcePort]) : translateText("规则创建成功")); },
    onError: (err) => toast.error(err.message || translateText("创建失败")),
  });
  const updateMutation = trpc.rules.update.useMutation({
    onSuccess: (_d, v) => { invalidateRuleProbeStatuses([Number(v.id)]); void invalidateRuleQueries(); setShowDialog(false); resetForm(); toast.success(translateText("规则更新成功")); },
    onError: (err) => toast.error(err.message || translateText("更新失败")),
  });
  const deleteMutation = trpc.rules.delete.useMutation({
    onSuccess: (_d, v) => { const id = Number(v.id); setSelectedRuleIds((p) => p.filter((x) => x !== id)); invalidateRuleProbeStatuses([id]); void invalidateRuleQueries(); toast.success(translateText("规则已删除")); },
    onError: (err) => toast.error(err.message || translateText("删除失败")),
  });
  const reorderRulesMutation = trpc.rules.reorder.useMutation({ onError: (err) => toast.error(err.message || translateText("排序保存失败")) });
  const ruleReorderPending = reorderRulesMutation.isPending;

  const [ruleTaskEnqueued, setRuleTaskEnqueued] = useState(false);
  const ruleTaskSubmitting = useRef(false);
  const runQueuedRules = async <T, R,>(items: readonly T[], title: string, action: (item: T) => RuleTaskAction, value: (result: RuleTaskResult, item: T) => R): Promise<Array<BatchOperationResult<T, R>>> => {
    if (ruleTaskSubmitting.current) throw Error(translateText("已有批量任务正在提交或执行"));
    if (!user) throw Error(translateText("请先登录"));
    ruleTaskSubmitting.current = true;
    try {
      const task = await submitRuleTask({ enqueue: i => utils.client.rules.enqueueTask.mutate(i), lookup: i => utils.client.rules.taskLookup.query(i) }, user.id, title, items.map(action), () => setRuleTaskEnqueued(true));
      return (task.results || []).map(r => r.status === "failed" || r.status === "cancelled"
        ? { item: items[r.index], status: "rejected" as const, reason: Error(r.error || translateText("任务已停止，该项未执行")) }
        : { item: items[r.index], status: "fulfilled" as const, value: value(r, items[r.index]) });
    } finally { ruleTaskSubmitting.current = false; setRuleTaskEnqueued(false); }
  };

  const [trafficDetailRule, setTrafficDetailRule] = useState<{ id: number; name: string; isForwardChain?: boolean } | null>(null);
  const [selfTestRule, setSelfTestRule] = useState<{ id: number; name: string } | null>(null);

  const setRouteMode = (mode: RuleRouteMode) => {
    if (mode === form.routeMode || (mode === "local" && !canUseLocalForward) || (mode === "tunnel" && !canUseGost)) return;
    const usesForwardGroup = mode === "chain" || mode === "group" || (mode === "local" && canUseSavedLocalForward);
    const nextGroups = availableGroupsForMode(mode);
    const reusableSelectedTunnel = selectedTunnel && supportedTunnels.some((t: any) => Number(t.id) === Number(selectedTunnel.id)) ? selectedTunnel : null;
    const nextTunnel = mode === "tunnel" ? (reusableSelectedTunnel || availableTunnels[0] || supportedTunnels[0]) : null;
    if ((mode === "tunnel" && !nextTunnel) || (usesForwardGroup && !nextGroups.length) || (mode === "local" && !usesForwardGroup)) return;
    const expectedGroupMode = mode === "local" ? "port" : mode === "chain" ? "chain" : "failover";
    const reusableSelectedGroup = selectedForwardGroup && normalizeForwardGroupModeForRule(selectedForwardGroup) === expectedGroupMode && nextGroups.some((g: any) => Number(g.id) === Number(selectedForwardGroup.id)) ? selectedForwardGroup : null;
    const nextGroup = usesForwardGroup ? (reusableSelectedGroup || nextGroups[0]) : null;
    const nextForwardType = mode === "tunnel" ? "gost" : getForwardGroupRuleForwardType(nextGroup, usableForwardTypes.includes(form.forwardType) ? form.forwardType : usableForwardTypes[0]);
    if (!nextForwardType) return;
    latestPortCheckRef.current += 1; setPortStatus("idle"); setPortRangeError(null);
    setForm((prev) => ({
      ...prev, routeMode: mode, forwardType: nextForwardType,
      tunnelId: mode === "tunnel" && nextTunnel ? Number(nextTunnel.id) : null,
      forwardGroupId: usesForwardGroup && nextGroup ? Number(nextGroup.id) : null,
      hostId: mode === "tunnel" && nextTunnel ? nextTunnel.entryHostId : null, failoverEnabled: false,
    }));
  };
  const toggleMutation = trpc.rules.toggle.useMutation({
    onSuccess: async (_d, v) => { invalidateRuleProbeStatuses([Number(v.id)]); await invalidateRuleQueries({ auth: true }); },
  });
  const toggleRuleEnabled = async (rule: any, checked: boolean) => {
    const id = Number(rule?.id || 0);
    if (!id) throw new Error(translateText("规则不存在"));
    await toggleMutation.mutateAsync({ id, isEnabled: checked });
  };
  const renderRuleEnabledSwitch = (rule: any) => {
    if (user?.role !== "admin" && isAdminManagedRule(rule)) {
      return <span title={translateText("管理员自定义规则仅可查看，请联系管理员修改")}><Switch checked={isRuleSupported(rule) && rule.resourceAccessAllowed !== false && !!rule.isEnabled && !rule.ruleLimitReason} disabled className="scale-75" aria-label={translateText("仅可查看")} /></span>;
    }
    const supported = isRuleSupported(rule), resourceAccessAllowed = rule.resourceAccessAllowed !== false, enabled = resourceAccessAllowed && !!rule.isEnabled;
    if (supported && resourceAccessAllowed) {
      return (
        <OptimisticSwitch checked={enabled} onCheckedChangeAsync={(c) => toggleRuleEnabled(rule, c)}
          onToggleSuccess={(c) => toast.success(c ? translateText("规则已开启") : translateText("规则已关闭"))}
          onToggleError={(err) => toast.error(err instanceof Error ? err.message : translateText("切换规则状态失败"))}
          className="scale-75" title={enabled ? translateText("关闭后该转发规则将停止下发和转发") : translateText("开启后该转发规则将重新下发并恢复转发")}
          aria-label={translateText("{0}转发规则 {1}", [enabled ? translateText("停用") : translateText("启用"), rule.name || ""])} />
      );
    }
    const hint = resourceAccessAllowed ? unsupportedProtocolTitle : revokedResourceTitle;
    return renderUnsupportedHint(<span className="inline-flex shrink-0" title={hint}><Switch checked={false} disabled className="scale-75" aria-label={resourceAccessAllowed ? translateText("当前协议不支持，规则已停用") : translateText("资源授权已失效，规则已停用")} /></span>, hint);
  };
  const resetForm = () => {
    setForm({ ...defaultForm }); setEditingId(null); setEditingOriginalProtocol(null);
    setLegacyLocalRuleEditId(null); setEditingForwardGroupRuleId(null); setPortStatus("idle");
  };
  const openCreate = (preferredRouteMode?: RuleRouteMode) => {
    resetForm();
    const firstPortGroup = canUseSavedLocalForward ? availablePortForwardGroups[0] : null;
    const firstLocalForwardType = firstPortGroup ? getForwardGroupRuleForwardType(firstPortGroup, defaultForm.forwardType) : null;
    const firstTunnel = canUseGost ? supportedTunnels[0] : null;
    const hasSavedLocalForward = !!firstPortGroup && !!firstLocalForwardType;
    if (preferredRouteMode === "local") {
      if (!hasSavedLocalForward) { toast.error(translateText("暂无可用端口转发，请检查链路配置或资源授权")); return; }
      setForm({ ...defaultForm, routeMode: "local", hostId: null, forwardType: firstLocalForwardType, tunnelId: null, forwardGroupId: Number(firstPortGroup.id) });
      setShowDialog(true); return;
    }
    if (!hasSavedLocalForward && !firstTunnel) { toast.error(translateText("暂无可用转发资源，请检查链路配置或资源授权。")); return; }
    const routeMode: RuleRouteMode = hasSavedLocalForward ? "local" : "tunnel";
    setForm({
      ...defaultForm, routeMode,
      hostId: routeMode === "tunnel" && firstTunnel ? firstTunnel.entryHostId : null,
      forwardType: routeMode === "tunnel" ? "gost" : firstLocalForwardType!,
      tunnelId: routeMode === "tunnel" && firstTunnel ? firstTunnel.id : null,
      forwardGroupId: routeMode === "local" && firstPortGroup ? Number(firstPortGroup.id) : null,
    });
    setShowDialog(true);
  };
  const openCopyDialog = (preferredMode?: RuleBatchManageMode | unknown) => {
    const requestedMode = typeof preferredMode === "string" ? preferredMode as RuleBatchManageMode : undefined;
    const availableModes = ruleBatchModes().filter((m) => ruleBatchModeAvailable(m, batchAccess));
    const nextMode = requestedMode && availableModes.includes(requestedMode) ? requestedMode : availableModes[0];
    if (!nextMode) return;
    setBatchStep(1); setCopyManageMode(nextMode); setBatchEditForm(buildEmptyBatchEditForm());
    setCopyRuleCategory(ruleCategory); setCopyRuleHostId("all"); setCopyRuleSearch(ruleSearchQuery);
    commitCopyTargetSelection(canUseSavedLocalForward ? "local" : canUseGost ? "tunnel" : canUseForwardChain ? "chain" : "group", []);
    setCopyTargetSearch(""); setCopyRuleIds([]); setCopyConflictStrategy("auto"); setShowCopyDialog(true);
  };
  const openExportDialog = () => {
    exportUserPickedRef.current = false;
    const scopeOrder: RuleTransferScopeType[] = ruleCategory === "local" ? ["local", "tunnel"] : ["tunnel", "local"];
    let nextScope: RuleTransferScopeType = scopeOrder[0], nextResourceId = "";
    for (const scope of scopeOrder) {
      const match = getTransferResources(scope).find((r: any) => getRulesForTransferScope(scope, String(r.id)).length > 0);
      if (match) { nextScope = scope; nextResourceId = String(match.id); break; }
    }
    if (!nextResourceId) {
      for (const scope of scopeOrder) {
        const first = getTransferResources(scope)[0];
        if (first) { nextScope = scope; nextResourceId = String(first.id); break; }
      }
    }
    setExportScopeType(nextScope); setExportResourceId(nextResourceId); setShowExportDialog(true);
  };
  const openImportDialog = () => {
    if (!canAdd) { toast.error(translateText("当前账号没有添加转发规则的权限")); return; }
    if (!canCreateRule) { toast.error(translateText("暂无可用转发资源")); return; }
    const preferredScope: RuleTransferScopeType = ruleCategory === "local" && canUseSavedLocalForward ? "local" : canUseGost ? "tunnel" : "local";
    const firstTarget = getImportResources(preferredScope)[0];
    setImportScopeType(preferredScope); setImportResourceId(firstTarget ? String(firstTarget.id) : "");
    setImportText(""); setImportResults([]); setImportFileInputKey((k) => k + 1); setShowImportDialog(true);
  };
  const openEdit = (rule: any) => {
    const editForwardGroup = rule.forwardGroupId ? (forwardGroups || []).find((g: any) => Number(g.id) === Number(rule.forwardGroupId)) : null;
    const hasForwardGroupId = Number(rule.forwardGroupId || 0) > 0;
    const resolvedRoute = resolveEditRuleRouteState(rule, editForwardGroup, forwardGroupsFetched);
    setForm({
      hostId: hasForwardGroupId && resolvedRoute.forwardGroupId === null ? null : rule.hostId,
      limits: newRuleLimitsForm(rule), name: rule.name, routeMode: resolvedRoute.routeMode,
      forwardType: rule.forwardType, protocol: rule.protocol, tunnelId: rule.tunnelId || null,
      forwardGroupId: resolvedRoute.forwardGroupId, sourcePort: rule.sourcePort, targetIp: rule.targetIp, targetPort: rule.targetPort,
      remoteAddressesText: formatRuleRemoteAddressesText(rule.targetIp, rule.targetPort, rule.failoverTargets),
      failoverEnabled: !!rule.failoverEnabled, failoverStrategy: normalizeFailoverStrategy(rule.failoverStrategy),
      failoverSeconds: Number(rule.failoverSeconds || 60), recoverSeconds: Number(rule.recoverSeconds || 120), autoFailback: rule.autoFailback !== false,
    });
    setEditingId(rule.id); setEditingOriginalProtocol(normalizeRuleProtocol(rule.protocol));
    setLegacyLocalRuleEditId(!hasForwardGroupId && !isTunnelForwardRule(rule) ? Number(rule.id) : null);
    setEditingForwardGroupRuleId(hasForwardGroupId ? Number(rule.id) : null);
    setPortStatus("idle"); setShowDialog(true);
  };

  const isLegacyLocalRuleEdit = editingId !== null && legacyLocalRuleEditId === editingId;
  const isForwardGroupRuleEdit = editingId !== null && editingForwardGroupRuleId === editingId;

  const selectedHost = useMemo(() => (
    isForwardGroupBackedRouteModeValue(form.routeMode, form.forwardGroupId) || ((isLegacyLocalRuleEdit || isForwardGroupRuleEdit) && form.routeMode === "local") || !form.hostId || !hosts
      ? null : hosts.find((h: any) => h.id === form.hostId) || null
  ), [form.forwardGroupId, form.hostId, form.routeMode, hosts, isForwardGroupRuleEdit, isLegacyLocalRuleEdit]);
  const forwardProtocolSettings = useMemo(() => normalizeForwardProtocolSettings(systemSettings?.forwardProtocols), [systemSettings?.forwardProtocols]);
  const protocolUnsupportedLabel = useCallback((key: ForwardProtocolKey | null | undefined) => (key && FORWARD_PROTOCOL_LABELS[key]) || translateText("该协议"), []);
  const forwardTypeDisplayLabel = useCallback((ft: unknown) => { const t = String(ft || ""); return FORWARD_TYPE_LABELS[t as ForwardType] || t || "-"; }, []);
  const isProtocolEnabled = useCallback((key: ForwardProtocolKey | null | undefined) => !!key && forwardProtocolSettings[key] !== false, [forwardProtocolSettings]);
  const getTunnelProtocolKey = useCallback((tunnel: any | null | undefined): ForwardProtocolKey | null => {
    const mode = String(tunnel?.mode || "").toLowerCase();
    return (TUNNEL_PROTOCOLS as readonly string[]).includes(mode) ? mode as ForwardProtocolKey : null;
  }, []);
  const getRuleProtocolKey = useCallback((rule: any): ForwardProtocolKey | null => (
    isTunnelForwardRule(rule) ? getTunnelProtocolKey(tunnels?.find((t: any) => Number(t.id) === Number(rule.tunnelId))) : rule.forwardType as ForwardProtocolKey
  ), [getTunnelProtocolKey, tunnels]);
  const isRuleSupported = useCallback((rule: any) => isTunnelRuleProtocolSupported(rule, tunnels, getTunnelProtocolKey, isProtocolEnabled), [getTunnelProtocolKey, isProtocolEnabled, tunnels]);
  const supportedTunnels = useMemo(() => (tunnels || []).filter((t: any) => Boolean(t?.isEnabled) && isProtocolEnabled(getTunnelProtocolKey(t))), [getTunnelProtocolKey, isProtocolEnabled, tunnels]);
  const availableTunnels = useMemo(() => form.routeMode === "tunnel" ? supportedTunnels : form.hostId ? supportedTunnels.filter((t: any) => t.entryHostId === form.hostId) : [], [form.hostId, form.routeMode, supportedTunnels]);
  const selectedTunnel = useMemo(() => form.tunnelId && tunnels ? tunnels.find((t: any) => t.id === form.tunnelId) || null : null, [form.tunnelId, tunnels]);
  const isForwardGroupRouteMode = isForwardGroupBackedRouteModeValue(form.routeMode, form.forwardGroupId) || ((isLegacyLocalRuleEdit || isForwardGroupRuleEdit) && form.routeMode === "local");
  const tunnelEntryHostId = form.routeMode === "tunnel" ? Number(form.hostId || selectedTunnel?.entryHostId || 0) : Number(form.hostId || 0);
  const hasSelectedPortResource = isForwardGroupRouteMode ? !!form.forwardGroupId : tunnelEntryHostId > 0;
  const portPolicyInput = {
    ...(isForwardGroupRouteMode && form.forwardGroupId ? { forwardGroupId: Number(form.forwardGroupId) } : { hostId: tunnelEntryHostId, tunnelId: form.routeMode === "tunnel" ? form.tunnelId : null }),
    userId: editingId ? undefined : createOwnerUserId,
  };
  const { data: effectivePortPolicy, isLoading: effectivePortPolicyLoading, isError: effectivePortPolicyError } = trpc.rules.effectivePortPolicy.useQuery(portPolicyInput, {
    enabled: showDialog && hasSelectedPortResource, staleTime: 30000, refetchOnWindowFocus: false,
  });
  const sourcePortRangeText = hasSelectedPortResource
    ? localizePortPolicyRangeText(effectivePortPolicy?.rangeText) || (effectivePortPolicyLoading ? translateText("读取中...") : effectivePortPolicyError ? translateText("暂不可用") : translateText("读取中..."))
    : translateText("请选择链路");
  const portStatusHint = useMemo(() => {
    if (portStatus === "used") {
      return {
        type: "used" as const,
        text: portRangeError && /必须在.*(?:范围|区间)|must be.*range/i.test(portRangeError) ? translateText("超范围") : translateText("不可用"),
        title: (portRangeError && translateErrorNotificationText(portRangeError)) || translateText("端口已被占用"),
      };
    }
    return portStatus === "available"
      ? { type: "available" as const, text: translateText("可用"), title: translateText("允许端口范围: {0}", [sourcePortRangeText]) }
      : null;
  }, [language, portRangeError, portStatus, sourcePortRangeText]);
  const tunnelById = useMemo(() => indexById(tunnels), [tunnels]);
  const hostById = useMemo(() => indexById(hosts), [hosts]);
  const userById = useMemo(() => indexById(users), [users]);
  const ruleOperationOwner = createOwnerUserId ? userById.get(createOwnerUserId) : user;
  const ruleOperationOwnerLabel = ruleOperationOwner?.name || ruleOperationOwner?.username || translateText("用户 #{0}", [createOwnerUserId || user?.id]);
  const forwardGroupById = useMemo(() => {
    const map = indexById(forwardGroups);
    (forwardGroups || []).forEach((g: any) => {
      const eg = g?.entryGroup, egId = Number(eg?.id || g?.entryGroupId || 0);
      if (egId > 0 && eg && !map.has(egId)) map.set(egId, eg);
    });
    return map;
  }, [forwardGroups]);
  const linkAvailabilityIndex = useMemo(() => buildLinkAvailabilityIndex({
    hosts, tunnels, groups: forwardGroups, isTunnelSupported: (t: any) => isProtocolEnabled(getTunnelProtocolKey(t)),
  }), [forwardGroups, getTunnelProtocolKey, hosts, isProtocolEnabled, language, tunnels]);
  const { tunnelAvailabilityById, groupAvailabilityById } = linkAvailabilityIndex;
  const getRuleEntryHostIdForSort = useCallback((rule: any) => {
    const group = rule.forwardGroupId ? forwardGroupById.get(Number(rule.forwardGroupId)) : null;
    if (group) {
      const m = [...(group.members || [])].filter((i: any) => i.isEnabled !== false)
        .sort((a: any, b: any) => Number(a.priority) - Number(b.priority))
        .find((i: any) => Number(i.hostId || 0) > 0 || Number(i.tunnelId || 0) > 0);
      if (Number(m?.hostId || 0) > 0) return Number(m.hostId);
      const t = Number(m?.tunnelId || 0) > 0 ? tunnelById.get(Number(m.tunnelId)) : null;
      if (Number(t?.entryHostId || 0) > 0) return Number(t.entryHostId);
    }
    const tunnel = rule.tunnelId ? tunnelById.get(Number(rule.tunnelId)) : null;
    return Number(tunnel?.entryHostId || 0) > 0 ? Number(tunnel.entryHostId) : Number(rule.hostId || 0);
  }, [forwardGroupById, tunnelById]);
  const allowedForwardTypes: ForwardType[] = useMemo(() => resolveAllowedForwardTypes(user as any), [user]);
  const usableForwardTypes = useMemo(() => allowedForwardTypes.filter((t) => isProtocolEnabled(t)), [allowedForwardTypes, isProtocolEnabled]);
  const availableForwardGroups = useMemo(() => (forwardGroups || []).filter((g: any) => isSelectableForwardRuleGroup(g) && g.isEnabled && (g.members || []).length > 0), [forwardGroups]);
  const availablePortForwardGroups = useMemo(() => availableForwardGroups.filter((g: any) => normalizeForwardGroupModeForRule(g) === "port" && usableForwardTypes.includes(getForwardGroupRuleForwardType(g))), [availableForwardGroups, usableForwardTypes]);
  const availableForwardChainGroups = useMemo(() => availableForwardGroups.filter(isForwardChainGroup), [availableForwardGroups]);
  const availableFailoverForwardGroups = useMemo(() => availableForwardGroups.filter((g: any) => normalizeForwardGroupModeForRule(g) === "failover"), [availableForwardGroups]);
  const availableGroupsForMode = useCallback((mode: RuleRouteMode) =>
    mode === "local" ? availablePortForwardGroups : mode === "chain" ? availableForwardChainGroups : mode === "group" ? availableFailoverForwardGroups : [],
  [availableFailoverForwardGroups, availableForwardChainGroups, availablePortForwardGroups]);
  const transferPortGroups = useMemo(() => (forwardGroups || []).filter((g: any) => normalizeForwardGroupModeForRule(g) === "port"), [forwardGroups]);
  const transferChainGroups = useMemo(() => (forwardGroups || []).filter(isForwardChainGroup), [forwardGroups]);
  const transferRuleGroups = useMemo(() => (forwardGroups || []).filter((g: any) => normalizeForwardGroupModeForRule(g) === "failover"), [forwardGroups]);
  const getTransferResources = useCallback((type: RuleTransferScopeType): any[] =>
    type === "local" ? transferPortGroups : type === "tunnel" ? (tunnels || []) : type === "chain" ? transferChainGroups : transferRuleGroups,
  [tunnels, transferPortGroups, transferChainGroups, transferRuleGroups]);
  const getRuleFilterResources = getTransferResources;
  useEffect(() => {
    const selected = parseRuleResourceFilter(filterResource);
    if (!selected.type || !selected.id) return;
    if (selected.type === "tunnel" ? !Array.isArray(tunnels) : !Array.isArray(forwardGroups)) return;
    if (getRuleFilterResources(selected.type).some((r: any) => Number(r.id) === selected.id)) return;
    setFilterResource("all");
    storeString(filterResourceStorageKey, "all");
  }, [filterResource, filterResourceStorageKey, getRuleFilterResources, forwardGroups, tunnels]);
  const getImportResources = useCallback((type: RuleTransferScopeType): any[] =>
    type === "local" ? availablePortForwardGroups : type === "tunnel" ? (allowedForwardTypes.includes("gost") ? supportedTunnels : []) : type === "chain" ? availableForwardChainGroups : availableFailoverForwardGroups,
  [allowedForwardTypes, availableFailoverForwardGroups, availableForwardChainGroups, availablePortForwardGroups, supportedTunnels]);
  const exportResources = useMemo(() => getTransferResources(exportScopeType), [exportScopeType, getTransferResources]);
  const importResources = useMemo(() => getImportResources(importScopeType), [getImportResources, importScopeType]);
  useEffect(() => {
    const sync = (list: any[], cur: string, set: (v: string) => void) => {
      const firstId = list[0]?.id;
      if (!firstId) { if (cur) set(""); return; }
      if (!list.some((i: any) => String(i.id) === cur)) set(String(firstId));
    };
    sync(exportResources, exportResourceId, setExportResourceId);
    sync(importResources, importResourceId, setImportResourceId);
  }, [exportResourceId, exportResources, importResourceId, importResources]);
  const selectedForwardGroup = useMemo(() => (form.forwardGroupId ? forwardGroupById.get(Number(form.forwardGroupId)) || null : null), [form.forwardGroupId, forwardGroupById]);
  const effectiveRouteForwardType = useMemo<ForwardType>(() => (
    form.routeMode === "tunnel" ? "gost" : isForwardGroupRouteMode ? getForwardGroupRuleForwardType(selectedForwardGroup, form.forwardType) : form.forwardType
  ), [form.forwardType, form.routeMode, isForwardGroupRouteMode, selectedForwardGroup]);
  const canUseSavedLocalForward = availablePortForwardGroups.length > 0;
  const canUseLocalForward = canUseSavedLocalForward;
  const canUseGost = allowedForwardTypes.includes("gost") && supportedTunnels.length > 0;
  const canUseForwardChain = false;
  const canUseFailoverGroup = false;
  const canCreateRule = canUseLocalForward || canUseGost;
  const routeModeTabItems: SlidingTabItem<RuleRouteMode>[] = [
    { value: "tunnel", label: translateText("隧道转发"), icon: GraphIcon, disabled: !canUseGost },
    { value: "local", label: translateText("端口转发"), icon: ArrowsLeftRightIcon, disabled: !canUseLocalForward },
  ];
  useEffect(() => {
    const params = new URLSearchParams(search);
    if (params.get("create") !== "local") return;
    if (rulePermissionLoading || !hostsFetched || !forwardGroupsFetched || !systemSettingsFetched) return;
    params.delete("create");
    const nextSearch = params.toString();
    setLocation(`/rules${nextSearch ? `?${nextSearch}` : ""}`, { replace: true });
    if (!canAdd) { toast.error(translateText("当前账号没有添加转发规则的权限")); return; }
    openCreate("local");
  }, [search, setLocation, rulePermissionLoading, hostsFetched, forwardGroupsFetched, systemSettingsFetched, canAdd, canUseLocalForward, canUseSavedLocalForward, availablePortForwardGroups, usableForwardTypes]);

  const selectedForwardGroupIsChain = form.routeMode === "chain" || isForwardChainGroup(selectedForwardGroup);
  const selectedForwardGroupIsPort = normalizeForwardGroupModeForRule(selectedForwardGroup) === "port";
  const mainBackupForwardType = effectiveRouteForwardType;
  const mainBackupUsesTunnelRoute = form.routeMode === "tunnel" || (!selectedForwardGroupIsChain && selectedForwardGroup?.groupType === "tunnel");
  const mainBackupIsTunnelRoute = (form.routeMode === "tunnel" && isGostTunnelForMainBackup(selectedTunnel)) || isForwardGroupMainBackupTunnelSupported(selectedForwardGroup, tunnelById);
  const mainBackupPortForwardSupported = !mainBackupUsesTunnelRoute && (mainBackupForwardType === "gost" || mainBackupForwardType === "realm");
  const canAutoSwitchMainBackupToGost = !selectedForwardGroupIsChain && !mainBackupUsesTunnelRoute && mainBackupForwardType !== "gost" && mainBackupForwardType !== "realm" && usableForwardTypes.includes("gost") && form.routeMode === "local" && !selectedForwardGroupIsPort;
  const canUseMainBackup = !selectedForwardGroupIsChain && ((mainBackupUsesTunnelRoute && (mainBackupForwardType === "gost" || mainBackupForwardType === "realm") && mainBackupIsTunnelRoute) || mainBackupPortForwardSupported || canAutoSwitchMainBackupToGost);
  const mainBackupDisabledText = selectedForwardGroupIsChain ? translateText("转发链不支持多远程地址负载。")
    : mainBackupUsesTunnelRoute && !mainBackupIsTunnelRoute ? translateText("当前隧道或转发工具不支持多远程地址负载。")
    : (mainBackupForwardType !== "gost" && mainBackupForwardType !== "realm" && !canAutoSwitchMainBackupToGost) ? translateText("iptables / nftables / socat 仅支持单个远程地址，多地址负载请使用隧道转发或 GOST / Realm 端口转发。") : "";
  const parsedRemoteAddresses = useMemo(() => parseRemoteAddressesInput(form.remoteAddressesText), [form.remoteAddressesText, language]);
  const remoteAddressCount = parsedRemoteAddresses.targets.length;
  const kernelForwardWarning = useMemo(() => buildKernelForwardWarning({
    rule: form, host: selectedHost, group: selectedForwardGroup, hosts: hosts || [], hostById, forwardGroupById,
  }), [form, selectedHost, selectedForwardGroup, hosts, hostById, forwardGroupById, language]);
  const checkPort = useCallback(async () => {
    const checkId = ++latestPortCheckRef.current;
    const { routeMode, hostId, forwardGroupId, tunnelId, sourcePort, protocol } = form;
    if (!sourcePort || sourcePort < 1 || (isForwardGroupRouteMode ? !forwardGroupId : !hostId)) return;
    if (!isValidPort(sourcePort)) { setPortRangeError(translateText("端口必须在 1-65535 之间")); setPortStatus("used"); return; }
    setPortRangeError(null); setPortConfigurationError(null); setPortStatus("checking");
    try {
      const result = await utils.rules.checkPort.fetch({
        userId: editingId ? undefined : createOwnerUserId,
        ...(isForwardGroupRouteMode ? { forwardGroupId: Number(forwardGroupId) } : { hostId: Number(hostId), tunnelId: routeMode === "tunnel" ? tunnelId : null }),
        sourcePort, excludeRuleId: editingId || undefined, protocol,
      }, { staleTime: 0 });
      if (latestPortCheckRef.current !== checkId) return;
      setPortRangeError(result.used && result.reason ? translateErrorNotificationText(result.reason) : null);
      setPortConfigurationError(result.configurationError ? translateErrorNotificationText(result.configurationError) : null);
      setPortStatus(result.used ? "used" : "available");
    } catch (err: any) {
      if (latestPortCheckRef.current !== checkId) return;
      setPortStatus("idle");
      setPortConfigurationError(err?.message ? translateErrorNotificationText(err.message) : translateText("端口检查失败，请重试"));
    }
  }, [form.forwardGroupId, form.hostId, form.protocol, form.routeMode, form.sourcePort, form.tunnelId, editingId, createOwnerUserId, utils, isForwardGroupRouteMode]);

  useEffect(() => {
    latestPortCheckRef.current += 1; latestRandomPortRef.current += 1;
    setPortStatus("idle"); setPortRangeError(null); setPortConfigurationError(null);
  }, [showDialog, editingId, createOwnerUserId, form.forwardGroupId, form.hostId, form.protocol, form.routeMode, form.sourcePort, form.tunnelId, isForwardGroupRouteMode]);
  useEffect(() => {
    if (!showDialog) return;
    if (form.sourcePort > 0 && (isForwardGroupRouteMode ? !!form.forwardGroupId : !!form.hostId)) {
      const timer = setTimeout(checkPort, 500);
      return () => clearTimeout(timer);
    }
    setPortStatus("idle");
  }, [showDialog, form.sourcePort, form.forwardGroupId, form.hostId, form.protocol, form.routeMode, form.tunnelId, checkPort, isForwardGroupRouteMode]);
  useEffect(() => {
    if (form.routeMode === "local" && !editingId && usableForwardTypes.length > 0 && !usableForwardTypes.includes(form.forwardType)) {
      setForm((prev) => ({ ...prev, forwardType: usableForwardTypes[0], tunnelId: null }));
    }
  }, [editingId, form.forwardType, form.routeMode, usableForwardTypes]);
  useEffect(() => {
    if (!isForwardGroupRouteMode) return;
    const candidates = availableGroupsForMode(form.routeMode);
    if (!selectedForwardGroup && candidates.length > 0) {
      if (isLegacyLocalRuleEdit && form.routeMode === "local" && !form.forwardGroupId) return;
      setForm((prev) => ({ ...prev, forwardGroupId: Number(candidates[0].id) }));
      return;
    }
    if (!selectedForwardGroup && candidates.length === 0 && form.forwardGroupId && forwardGroupsFetched) {
      setForm((prev) => ({ ...prev, forwardGroupId: null }));
      return;
    }
    const expectedGroupMode = form.routeMode === "local" ? "port" : form.routeMode === "chain" ? "chain" : "failover";
    if (selectedForwardGroup && normalizeForwardGroupModeForRule(selectedForwardGroup) !== expectedGroupMode) {
      setForm((prev) => ({ ...prev, forwardGroupId: candidates[0] ? Number(candidates[0].id) : null, failoverEnabled: form.routeMode === "chain" ? false : prev.failoverEnabled }));
      return;
    }
    const groupForwardType = getForwardGroupRuleForwardType(selectedForwardGroup, form.forwardType);
    if (selectedForwardGroup && form.forwardType !== groupForwardType) setForm((prev) => ({ ...prev, forwardType: groupForwardType }));
  }, [availableGroupsForMode, form.forwardGroupId, form.forwardType, form.routeMode, forwardGroupsFetched, isForwardGroupRouteMode, isLegacyLocalRuleEdit, selectedForwardGroup]);
  useEffect(() => {
    if (form.failoverEnabled && !canUseMainBackup) setForm((prev) => ({ ...prev, failoverEnabled: false }));
  }, [canUseMainBackup, form.failoverEnabled]);

  const handleRandomPort = async () => {
    if (isForwardGroupRouteMode ? !form.forwardGroupId : !form.hostId) {
      toast.error(isForwardGroupRouteMode
        ? (form.routeMode === "local" ? translateText("请先选择端口转发") : form.routeMode === "chain" ? translateText("请先选择转发链") : translateText("请先选择转发组"))
        : translateText("请先选择主机"));
      return;
    }
    const requestId = ++latestRandomPortRef.current;
    try {
      const randomPortInput = {
        ...(isForwardGroupRouteMode ? { forwardGroupId: Number(form.forwardGroupId) } : { hostId: Number(form.hostId), tunnelId: form.routeMode === "tunnel" ? form.tunnelId : null }),
        excludeRuleId: editingId || undefined, excludePort: form.sourcePort || undefined, protocol: form.protocol, userId: editingId ? undefined : createOwnerUserId,
      };
      const result = await utils.rules.randomPort.fetch(randomPortInput, { staleTime: 0 });
      if (latestRandomPortRef.current !== requestId) return;
      latestPortCheckRef.current += 1;
      setForm(prev => ({ ...prev, sourcePort: result.port }));
      setPortRangeError(null); setPortConfigurationError(null); setPortStatus("available");
      toast.success(translateText("已分配随机端口: {0}", [result.port]));
      if (result.port === form.sourcePort) void checkPort();
    } catch (err: any) {
      if (latestRandomPortRef.current !== requestId) return;
      toast.error(err.message || translateText("无法获取随机端口"));
    }
  };

  const toggleCopyRule = (ruleId: number, checked: boolean) =>
    setCopyRuleIds((prev) => checked ? Array.from(new Set([...prev, ruleId])) : prev.filter((id) => id !== ruleId));
  const switchCopyManageMode = (mode: RuleBatchManageMode) => {
    if (copyActionPending || mode === copyManageMode || !ruleBatchModeAvailable(mode, batchAccess)) return;
    setBatchStep(1); setCopyManageMode(mode);
    if (mode === "edit") { commitCopyTargetSelection(copyTargetSelectionRef.current.scopeType, []); setBatchEditForm(buildEmptyBatchEditForm()); }
  };
  const setBatchEditRouteMode = (mode: RuleRouteMode) => {
    if (mode === batchEditForm.routeMode || (mode === "local" && !canUseSavedLocalForward) || (mode === "tunnel" && !canUseGost) || (mode === "chain" && !canUseForwardChain) || (mode === "group" && !canUseFailoverGroup)) return;
    setBatchEditForm((prev) => ({ ...prev, routeMode: mode, forwardType: mode === "tunnel" ? "gost" : prev.forwardType, tunnelId: null, forwardGroupId: null }));
  };
  const toggleCopyTargetResource = (resourceId: number, checked: boolean, renderedScopeType: RuleTransferScopeType) => {
    const current = copyTargetSelectionRef.current;
    const currentIds = current.scopeType === renderedScopeType ? current.resourceIds : [];
    const nextIds = !checked ? currentIds.filter((id) => id !== resourceId) : copyManageMode === "edit" ? [resourceId] : Array.from(new Set([...currentIds, resourceId]));
    commitCopyTargetSelection(renderedScopeType, nextIds);
  };

  const baseGostDirectPayload = { gostMode: "direct" as const, gostRelayHost: null, gostRelayPort: null };
  const buildBatchCopyRulePayload = (rule: any, targetType: RuleTransferScopeType, resource: any, sourcePort: number) => {
    const isTunnelTarget = targetType === "tunnel", keepFailover = !!rule.failoverEnabled, defaultCopyName = translateText("复制规则");
    return {
      ...baseGostDirectPayload,
      hostId: isTunnelTarget ? Number(resource.entryHostId) : undefined, userId: createOwnerUserId,
      name: String(rule.name || defaultCopyName).trim().slice(0, 128) || defaultCopyName,
      forwardType: isTunnelTarget ? tunnelRuleForwardType(resource) : getForwardGroupRuleForwardType(resource, rule.forwardType),
      protocol: normalizeRuleProtocol(rule.protocol),
      tunnelId: isTunnelTarget ? Number(resource.id) : null, forwardGroupId: !isTunnelTarget ? Number(resource.id) : null,
      sourcePort, targetIp: String(rule.targetIp || ""), targetPort: Number(rule.targetPort || 0), telegramErrorNotifyEnabled: false,
      proxyProtocolReceive: !!rule.proxyProtocolReceive, proxyProtocolSend: !!rule.proxyProtocolSend, proxyProtocolExitReceive: false, proxyProtocolExitSend: false,
      proxyProtocolVersion: normalizeProxyProtocolVersion(rule.proxyProtocolVersion),
      tcpFastOpen: !!rule.tcpFastOpen, zeroCopy: !!rule.zeroCopy, udpOverTcp: !!rule.udpOverTcp, udpOverTcpPort: Number(rule.udpOverTcpPort || 0),
      failoverEnabled: keepFailover, failoverStrategy: normalizeFailoverStrategy(rule.failoverStrategy),
      failoverTargets: keepFailover ? parseRuleFailoverTargets(rule.failoverTargets) : [],
      failoverSeconds: normalizePositiveRuleNumber(rule.failoverSeconds, 60), recoverSeconds: normalizePositiveRuleNumber(rule.recoverSeconds, 120), autoFailback: rule.autoFailback !== false,
    };
  };
  const buildBatchEditRulePayload = (rule: any, sourcePort: number) => {
    const payload: Record<string, any> = { id: Number(rule.id) };
    if (hasBatchEditRouteSelection) {
      if (batchEditForm.routeMode === "tunnel" && selectedBatchEditTunnel) {
        Object.assign(payload, { forwardType: tunnelRuleForwardType(selectedBatchEditTunnel), tunnelId: Number(selectedBatchEditTunnel.id), forwardGroupId: null, hostId: Number(selectedBatchEditTunnel.entryHostId), sourcePort });
      } else if (selectedBatchEditForwardGroup) {
        Object.assign(payload, { forwardGroupId: Number(selectedBatchEditForwardGroup.id), forwardType: getForwardGroupRuleForwardType(selectedBatchEditForwardGroup, rule.forwardType), sourcePort });
      }
    }
    if (hasBatchEditTargetIpChange) payload.targetIp = batchEditTargetIp;
    if (hasBatchEditTargetPortChange) payload.targetPort = batchEditTargetPort;
    return payload;
  };

  const handleCopyRules = async () => {
    if (!canAdd) { toast.error(translateText("当前账号没有添加转发规则的权限")); return; }
    if (!copySelectedRules.length) { toast.error(translateText("请选择要复制的规则")); return; }
    const targetSelection = copyTargetSelectionRef.current, targetType = targetSelection.scopeType;
    const targetResources = getImportResources(targetType);
    const selectedTargetIds = new Set(targetSelection.resourceIds.map(Number));
    const selectedTargets = targetResources.filter((r: any) => selectedTargetIds.has(Number(r.id)));
    if (!selectedTargets.length) { toast.error(translateText("请选择目标") + ruleTransferScopeLabels[targetType]); return; }
    setCopyWorking(true);
    try {
      const jobs = selectedTargets.flatMap((resource: any) => copySelectedRules.map((rule: any) => ({ resource, rule })));
      const results = await runQueuedRules(jobs, "批量复制", ({ resource, rule }) => ({
        operation: "create", input: buildBatchCopyRulePayload(rule, targetType, resource, Number(rule.sourcePort || 0)), conflictStrategy: copyConflictStrategy,
      }), (r) => ({ copied: r.status === "succeeded", skipped: r.status === "skipped" }));
      const copied = results.filter((r) => r.status === "fulfilled" && r.value.copied).length;
      await invalidateRuleQueries({ traffic: true, refetchFull: showCopyDialog });
      if (!results.some((r) => r.status === "rejected") && copied > 0) setShowCopyDialog(false);
    } catch (error: any) {
      toast.error(translateText("批量复制处理失败：") + (error?.message || translateText("请检查目标配置")));
    } finally { setCopyWorking(false); }
  };

  const handleBatchEditRules = async () => {
    if (!copySelectedRules.length) { toast.error(translateText("请选择要批量编辑的规则")); return; }
    if (!hasBatchEditChanges) { toast.error(translateText("请至少选择要替换的入口资源，或填写目标地址/端口")); return; }
    if (!hasBatchEditTargetIpChange && !hasBatchEditTargetPortChange) {
      if (batchEditForm.routeMode === "tunnel" && !selectedBatchEditTunnel) { toast.error(translateText("请选择要替换到的隧道")); return; }
      if (batchEditForm.routeMode !== "tunnel" && !selectedBatchEditForwardGroup) {
        toast.error(batchEditForm.routeMode === "local" ? translateText("请选择要替换到的端口转发") : batchEditForm.routeMode === "chain" ? translateText("请选择要替换到的转发链") : translateText("请选择要替换到的转发组"));
        return;
      }
    }
    if (hasBatchEditTargetIpChange && !isValidTargetHost(batchEditTargetIp)) { toast.error(translateText("请输入有效的目标地址")); return; }
    if (batchEditForm.targetPort && !hasBatchEditTargetPortChange) { toast.error(translateText("请输入有效的目标端口")); return; }
    setCopyWorking(true);
    try {
      const results = await runQueuedRules(copySelectedRules, "批量编辑", (rule: any) => ({
        operation: "update", input: buildBatchEditRulePayload(rule, Number(rule.sourcePort || 0)), conflictStrategy: hasBatchEditRouteSelection ? copyConflictStrategy : "error",
      }), (r) => ({ updated: r.status === "succeeded", skipped: r.status === "skipped" }));
      const updatedItems = results.filter((r) => r.status === "fulfilled" && r.value.updated);
      invalidateRuleProbeStatuses(updatedItems.map((r) => Number(r.item.id)));
      await invalidateRuleQueries({ traffic: true, refetchFull: showCopyDialog });
      if (!results.some((r) => r.status === "rejected") && updatedItems.length > 0) setShowCopyDialog(false);
    } catch (error: any) {
      toast.error(translateText("批量编辑处理失败：") + (error?.message || translateText("请检查目标配置")));
    } finally { setCopyWorking(false); }
  };

  const runBatchStatusOp = async (targetIds: number[], operation: "enable" | "pause" | "restart", setBusy: (busy: boolean) => void, onDone: (failedIds: number[]) => void, refetchFull = false) => {
    setBusy(true);
    try {
      const title = operation === "enable" ? "批量启用" : operation === "pause" ? "批量暂停" : "批量重启";
      const results = await runQueuedRules(targetIds, title, (id) => ({
        operation: operation === "restart" ? "restart" : "toggle",
        input: operation === "restart" ? { id } : { id, isEnabled: operation === "enable" },
        conflictStrategy: "error",
      }), (r) => r.value || {});
      onDone(results.filter((r) => r.status === "rejected").map((r) => Number(r.item)));
      invalidateRuleProbeStatuses(targetIds);
      void invalidateRuleQueries({ traffic: true, auth: true, refetchFull });
    } catch (error) { toast.error(batchOperationErrorMessage(error)); }
    finally { setBusy(false); }
  };

  const runBatchDeleteOp = async (rawIds: number[], setBusy: (busy: boolean) => void, refetchFull = false) => {
    const requestedIds = Array.from(new Set(rawIds));
    if (!(await confirmDialog({
      title: translateText("删除转发规则"), description: translateText("确认删除选中的 {0} 条转发规则？", [requestedIds.length]),
      confirmText: translateText("删除"), tone: "destructive",
    }))) return;
    setBusy(true);
    try {
      const chunkResults = await runQueuedRules(requestedIds, "批量删除", (id) => ({ operation: "delete", input: { id }, conflictStrategy: "error" }), (_r, id) => id);
      const deletedIdList = chunkResults.filter((r): r is Extract<typeof r, { status: "fulfilled" }> => r.status === "fulfilled").map((r) => Number(r.value));
      const deletedIds = new Set(deletedIdList);
      invalidateRuleProbeStatuses(deletedIdList);
      setCopyRuleIds((prev) => prev.filter((id) => !deletedIds.has(Number(id))));
      setSelectedRuleIds((prev) => prev.filter((id) => !deletedIds.has(Number(id))));
      await invalidateRuleQueries({ traffic: true, refetchFull });
    } catch (error: any) { toast.error(translateText("批量删除失败：") + (error?.message || translateText("请稍后重试"))); }
    finally { setBusy(false); }
  };

  const handleBatchRuleOperation = async (operation: "enable" | "pause" | "restart") => {
    if (!copyActionPending && copySelectedRules.length) await runBatchStatusOp(copySelectedRules.map((r: any) => Number(r.id)), operation, setCopyWorking, setCopyRuleIds, true);
  };
  const handleBatchDeleteRules = async () => {
    if (copyActionPending) return;
    if (!copySelectedRules.length) { toast.error(translateText("请选择要删除的规则")); return; }
    await runBatchDeleteOp(copySelectedRules.map((r: any) => Number(r.id)), setCopyWorking, showCopyDialog);
  };
  const handleConfirmResetTraffic = () => {
    if (!resetTrafficTarget) return;
    resetTrafficMutation.mutate(resetTrafficTarget.scope === "rule"
      ? { scope: "rule", ruleId: Number(resetTrafficTarget.rule?.id || 0) }
      : { scope: "all", userId: user?.role === "admin" && filterUser === "all" ? undefined : createOwnerUserId ?? Number(user?.id) });
  };

  const handleSubmit = async () => {
    let limitPayload: Partial<ReturnType<typeof ruleLimitsPayload>> = {};
    if (user?.role === "admin") {
      try { limitPayload = ruleLimitsPayload(form.limits); }
      catch (error) { toast.error(error instanceof Error ? error.message : String(error)); return; }
    }
    const parsedTargets = parseRemoteAddressesInput(form.remoteAddressesText);
    if (parsedTargets.error) { toast.error(parsedTargets.error); return; }
    if (!form.name || !parsedTargets.targets.length || (!isForwardGroupRouteMode && !form.hostId)) {
      toast.error(translateText("请填写规则名称与至少一个有效的远程地址（格式：地址:端口）")); return;
    }
    const [primaryTarget, ...extraTargets] = parsedTargets.targets;
    const hasMultipleTargets = extraTargets.length > 0;
    const submitForwardType = hasMultipleTargets && canAutoSwitchMainBackupToGost ? "gost" : effectiveRouteForwardType;
    const validationError =
      isForwardGroupRouteMode && !form.forwardGroupId ? routeModeSelectPrompt(form.routeMode)
      : form.routeMode === "local" && !canUseLocalForward ? translateText("暂无可用端口转发资源")
      : form.routeMode === "chain" && !canUseForwardChain ? translateText("暂无可用转发链")
      : form.routeMode === "group" && !canUseFailoverGroup ? translateText("暂无可用转发组")
      : form.routeMode === "tunnel" && !canUseGost ? translateText("当前账号没有隧道转发权限")
      : form.routeMode === "tunnel" && !form.tunnelId ? translateText("请选择要使用的隧道")
      : (form.routeMode === "local" && !isProtocolEnabled(submitForwardType)) || (form.routeMode === "tunnel" && !isProtocolEnabled(getTunnelProtocolKey(selectedTunnel))) || (isForwardGroupRouteMode && !isProtocolEnabled(submitForwardType)) || (form.routeMode === "group" && !selectedForwardGroupIsChain && selectedForwardGroup?.groupType === "tunnel" && !isProtocolEnabled("gost")) ? unsupportedProtocolTitle
      : !isValidPort(form.sourcePort, !editingId) ? (editingId ? translateText("源端口必须在 1-65535 之间") : translateText("源端口必须为 0 或 1-65535，0 表示随机分配"))
      : !isValidPort(primaryTarget.targetPort) ? translateText("目标端口必须在 1-65535 之间")
      : hasMultipleTargets && !canUseMainBackup ? (mainBackupDisabledText || translateText("当前转发方式仅支持单个远程地址"))
      : !isForwardGroupRouteMode && portStatus === "used" ? translateText("源端口已被占用，请更换端口或使用随机分配")
      : !editingId && !isForwardGroupRouteMode && form.sourcePort > 0 && portStatus !== "available" ? translateText("请等待端口可用后再保存")
      : null;
    if (validationError) { toast.error(validationError); return; }
    if (kernelForwardWarning) toast.warning(kernelForwardWarning, { duration: 7000 });
    if (editingId && editingOriginalProtocol === "both" && form.protocol !== "both") {
      const confirmed = await confirmDialog({
        title: translateText("确认缩小协议范围"),
        description: translateText("当前规则同时转发 TCP 和 UDP。保存后将只保留 {0}，另一协议的监听会被停止。", [form.protocol.toUpperCase()]),
        confirmText: translateText("继续保存"),
      });
      if (!confirmed) return;
    }
    const submitPayload = {
      ...baseGostDirectPayload,
      hostId: isForwardGroupRouteMode ? undefined : form.hostId!, name: form.name, forwardType: submitForwardType, protocol: form.protocol,
      tunnelId: form.routeMode === "tunnel" ? form.tunnelId : null, forwardGroupId: isForwardGroupRouteMode ? form.forwardGroupId : null,
      sourcePort: form.sourcePort, targetIp: primaryTarget.targetIp, targetPort: primaryTarget.targetPort, telegramErrorNotifyEnabled: false,
      failoverEnabled: hasMultipleTargets, failoverStrategy: form.failoverStrategy || "fallback",
      failoverTargets: hasMultipleTargets ? extraTargets : [], failoverSeconds: form.failoverSeconds || 60,
      recoverSeconds: form.recoverSeconds || 120, autoFailback: form.autoFailback, ...limitPayload,
    };
    if (editingId) updateMutation.mutate({ id: editingId, ...submitPayload });
    else createMutation.mutate({ userId: createOwnerUserId, ...submitPayload });
  };

  const isPending = createMutation.isPending || updateMutation.isPending;

  const ruleFilters = useMemo<RuleFilterState>(() => ({
    filterUser, filterResource, ruleCategory, searchQuery: ruleSearchQuery, isAdmin: user?.role === "admin", userId: user?.id,
    hostById, tunnelById, userById, forwardGroupById, getRuleEntryHostId: getRuleEntryHostIdForSort, getHostEntryAddresses,
    getRuleCategory, getRuleForwardGroupKind, getForwardGroupKindLabel, normalizeForwardGroupModeForRule, isForwardChainGroup,
  }), [filterResource, forwardGroupById, getRuleEntryHostIdForSort, hostById, ruleCategory, ruleSearchQuery, filterUser, tunnelById, user?.id, user?.role, userById]);
  const baseScopedRules = useMemo(() => rules || [], [rules]);
  const [stableFilteredRules, setStableFilteredRules] = useState<any[]>([]);
  const [filteredRulesPrimed, setFilteredRulesPrimed] = useState(false);
  useEffect(() => {
    if (!ruleListDataReady) return;
    setStableFilteredRules(baseScopedRules);
    setFilteredRulesPrimed(true);
  }, [baseScopedRules, ruleListDataReady]);
  const filteredRules = stableFilteredRules;
  const transferSourceRuleCandidates = needsFullRuleList ? ((fullRulesQuery.data as any[] | undefined) ?? baseScopedRules) : baseScopedRules;
  const transferSourceRules = useMemo(() => transferSourceRuleCandidates.filter((rule: any) => user?.role === "admin" || !isAdminManagedRule(rule)), [transferSourceRuleCandidates, user?.role]);
  const isBatchSelectableRule = useCallback((rule: any) => !rule.forwardGroupRuleId && !rule.forwardGroupMemberId && isRuleSupported(rule), [isRuleSupported]);
  const copyRuleEntryHosts = useMemo(() => new Map<number, ReturnType<typeof getRuleBatchEntryHosts>>(
    transferSourceRules.filter(isBatchSelectableRule).map((rule: any) => [Number(rule.id), getRuleBatchEntryHosts(rule, { hostById, tunnelById, forwardGroupById })]),
  ), [transferSourceRules, isBatchSelectableRule, hostById, tunnelById, forwardGroupById, language]);
  const copyRuleHostOptions = useMemo(() => ruleBatchHostOptions(copyRuleEntryHosts), [copyRuleEntryHosts]);
  const copyableSourceRules = useMemo(() => {
    const batchFilters: RuleFilterState = { ...ruleFilters, filterResource: "all", ruleCategory: copyRuleCategory, searchQuery: copyRuleSearch };
    return transferSourceRules.filter((rule: any) => isBatchSelectableRule(rule) && matchesRuleBatchHost(copyRuleEntryHosts.get(Number(rule.id)) || [], copyRuleHostId) && isForwardRuleVisibleByFilters(rule, batchFilters));
  }, [copyRuleCategory, copyRuleSearch, isBatchSelectableRule, ruleFilters, transferSourceRules, copyRuleEntryHosts, copyRuleHostId]);
  const copySelectedRules = useMemo(() => {
    const selected = new Set(copyRuleIds.map(Number));
    return transferSourceRules.filter((rule: any) => selected.has(Number(rule.id)) && !rule.forwardGroupRuleId && !rule.forwardGroupMemberId
      && (copyRuleCategory === "all" || getRuleCategory(rule, forwardGroupById) === copyRuleCategory)
      && matchesRuleBatchHost(copyRuleEntryHosts.get(Number(rule.id)) || [], copyRuleHostId));
  }, [copyRuleCategory, copyRuleIds, transferSourceRules, copyRuleEntryHosts, copyRuleHostId, forwardGroupById]);
  const copyTargetResources = useMemo(() => getImportResources(copyTargetScopeType), [copyTargetScopeType, getImportResources]);
  const filteredCopyTargetResources = useMemo(() => {
    const keyword = copyTargetSearch.trim().toLowerCase();
    if (!keyword) return copyTargetResources;
    return copyTargetResources.filter((r: any) => {
      const vals = [r?.id, r?.name, r?.description, r?.displayRemark, r?.domain, r?.forwardType, r?.groupMode, r?.groupType, r?.mode, r?.entryHostId, r?.exitHostId,
        getForwardGroupKindLabel(r), copyTargetScopeType === "tunnel" ? getTunnelRouteText(r, hosts || []) : "",
        ...(r?.members || []).flatMap((m: any) => [m?.hostId, m?.tunnelId, m?.entryAddress, m?.connectHost, m?.name])];
      return vals.filter((v) => v != null && String(v).trim()).join(" ").toLowerCase().includes(keyword);
    });
  }, [copyTargetResources, copyTargetScopeType, copyTargetSearch, hosts, language]);
  const selectedCopyTargetResources = useMemo(() => {
    const selected = new Set(copyTargetResourceIds.map(Number));
    return copyTargetResources.filter((r: any) => selected.has(Number(r.id)));
  }, [copyTargetResourceIds, copyTargetResources]);
  const copyTargetScopeLabel = ruleTransferScopeLabels[copyTargetScopeType];
  const copyActionPending = copyWorking;
  const batchAccess = { hasRules: transferSourceRules.length > 0 || ruleScopeTotal > 0 };
  const canOpenBatchManage = ruleBatchModes().some((mode) => ruleBatchModeAvailable(mode, batchAccess));
  const batchModeLabels: Record<RuleBatchManageMode, string> = { operate: translateText("批量操作"), copy: translateText("批量复制"), edit: translateText("批量编辑") };
  const isBatchOperateMode = copyManageMode === "operate", isBatchEditMode = copyManageMode === "edit", isBatchCopyMode = copyManageMode === "copy";
  const selectedBatchRuleCount = copySelectedRules.length, selectedBatchTargetCount = selectedCopyTargetResources.length;
  const allVisibleCopyRulesSelected = copyableSourceRules.length > 0 && copyableSourceRules.every((r: any) => copyRuleIds.includes(Number(r.id)));
  const allVisibleCopyTargetsSelected = filteredCopyTargetResources.length > 0 && filteredCopyTargetResources.every((r: any) => copyTargetResourceIds.includes(Number(r.id)));
  const batchSteps = ruleBatchStages(copyManageMode), batchIsFinalStep = batchStep === batchSteps.length;
  const batchStepLabels = {
    selectRules: translateText("选择规则"), configureTarget: translateText("选择目标"),
    editRules: translateText("编辑内容"), confirm: translateText("确认执行"), operate: translateText("批量操作"),
  };
  const batchSelectionSummary = (
    <div className="flex min-w-0 items-center justify-between gap-2 rounded-lg bg-muted/40 px-3 py-2 text-sm">
      <span>{translateText("已选择 {0} 条规则", [selectedBatchRuleCount])}</span>
      <Button type="button" size="sm" variant="ghost" className="h-7 shrink-0 px-2 text-xs" disabled={copyActionPending} onClick={() => setBatchStep(1)}>{translateText("重新选择")}</Button>
    </div>
  );
  const batchRuleSelectionPanel = (
    <div className="space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 basis-40 space-y-1"><Label>{translateText("规则筛选")}</Label></div>
        <div className="inline-flex shrink-0 items-center gap-2 self-start whitespace-nowrap rounded-full bg-primary/10 px-3 py-1 text-xs font-medium text-primary">
          <span>{translateText("已选规则")}</span>
          <span className="rounded-full bg-background/90 px-2 py-0.5 tabular-nums">{selectedBatchRuleCount}</span>
          <span className="text-primary/70">/ {copyableSourceRules.length}</span>
        </div>
      </div>
      <div className="grid gap-2">
        <Select value={copyRuleHostId} disabled={copyActionPending} onValueChange={(value) => { setCopyRuleHostId(value); setCopyRuleIds([]); }}>
          <SelectTrigger className="h-9 min-w-0 text-xs" aria-label={translateText("入口主机")}><SelectValue /></SelectTrigger>
          <SelectContent className="w-[var(--anchor-width)] max-w-[calc(100vw-2rem)]">
            <SelectItem value="all">{translateText("所有主机")}</SelectItem>
            {copyRuleHostOptions.map((host) => (
              <SelectItem key={host.id} value={String(host.id)} className="[&>span:last-child]:min-w-0 [&>span:last-child]:flex-1">
                <span className="block truncate" title={ruleBatchHostLabel(host)}>{ruleBatchHostLabel(host)}</span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={copyRuleCategory} onValueChange={(v) => { setCopyRuleCategory(v as RuleCategory); setCopyRuleIds([]); }} disabled={copyActionPending}>
          <SelectTrigger className="h-9 text-xs"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">{translateText("全部规则")}</SelectItem>
            <SelectItem value="tunnel">{translateText("隧道转发")}</SelectItem>
            <SelectItem value="local">{translateText("端口转发")}</SelectItem>
          </SelectContent>
        </Select>
        <ClearableSearchInput value={copyRuleSearch} onChange={setCopyRuleSearch} disabled={copyActionPending} placeholder={translateText("查找规则名称、端口或目标地址")} clearLabel={translateText("清空查找")} />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" size="sm" className="h-8 px-2 text-xs" disabled={copyableSourceRules.length === 0 || copyActionPending} onClick={() => {
          const visibleIds = copyableSourceRules.map((r: any) => Number(r.id)), visibleSet = new Set(visibleIds);
          setCopyRuleIds((prev) => allVisibleCopyRulesSelected ? prev.filter((id) => !visibleSet.has(id)) : Array.from(new Set([...prev, ...visibleIds])));
        }}>{allVisibleCopyRulesSelected ? translateText("取消") : translateText("全选")}</Button>
        <span className="text-xs text-muted-foreground tabular-nums">{copyableSourceRules.length}{translateText(" 项")}</span>
      </div>
      <div className="space-y-2 rounded-md border border-kumo-hairline p-2">
        {copyableSourceRules.length > 0 ? copyableSourceRules.map((rule: any) => {
          const category = getRuleCategory(rule, forwardGroupById), checked = copyRuleIds.includes(Number(rule.id));
          return (
            <label key={rule.id} className={cn("flex cursor-pointer items-start gap-3 rounded-md border p-2 transition-colors hover:bg-kumo-tint", checked ? "border-primary/45 bg-kumo-tint shadow-2xs" : "border-kumo-hairline bg-kumo-base")}>
              <Checkbox aria-label={rule.name} className="mt-0.5" checked={checked} disabled={copyActionPending} onCheckedChange={(c) => toggleCopyRule(Number(rule.id), c)} />
              <span className="min-w-0 flex-1">
                <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                  {renderRuleGroupIcon(category, "h-3.5 w-3.5")}
                  <span className="min-w-0 truncate text-sm font-medium">{rule.name}</span>
                  <Badge variant="secondary" className="h-5 shrink-0 px-1.5 text-[11px]">{desktopRuleTypeLabels[category]}</Badge>
                </span>
                <RuleBatchHostSummary hosts={copyRuleEntryHosts.get(Number(rule.id)) || []} />
                <span className="mt-1 block truncate text-xs text-muted-foreground">:{rule.sourcePort} -&gt; {rule.targetIp}:{rule.targetPort} / {forwardTypeDisplayLabel(rule.forwardType)} / {formatForwardRuleProtocol(rule.protocol)}</span>
              </span>
            </label>
          );
        }) : <div className="py-10 text-center text-sm text-muted-foreground">{translateText("没有匹配的转发规则")}</div>}
      </div>
    </div>
  );
  const buildEmptyBatchEditForm = useCallback((): BatchEditFormData => ({
    routeMode: canUseSavedLocalForward ? "local" : canUseGost ? "tunnel" : canUseForwardChain ? "chain" : canUseFailoverGroup ? "group" : "local",
    forwardType: defaultForm.forwardType, tunnelId: null, forwardGroupId: null, targetIp: "", targetPort: 0,
  }), [canUseFailoverGroup, canUseForwardChain, canUseGost, canUseSavedLocalForward]);
  const selectedBatchEditTunnel = useMemo(() => batchEditForm.tunnelId && tunnels ? tunnels.find((t: any) => Number(t.id) === Number(batchEditForm.tunnelId)) || null : null, [batchEditForm.tunnelId, tunnels]);
  const selectedBatchEditForwardGroup = useMemo(() => batchEditForm.forwardGroupId ? forwardGroupById.get(Number(batchEditForm.forwardGroupId)) || null : null, [batchEditForm.forwardGroupId, forwardGroupById]);
  const selectedBatchEditTunnelDisplay = useMemo(() => getTunnelDisplay(selectedBatchEditTunnel), [language, selectedBatchEditTunnel]);
  const batchEditAvailableGroups = useMemo(() => availableGroupsForMode(batchEditForm.routeMode), [availableGroupsForMode, batchEditForm.routeMode]);
  const batchEditTargetIp = String(batchEditForm.targetIp || "").trim(), batchEditTargetPort = Number(batchEditForm.targetPort || 0);
  const hasBatchEditRouteSelection = batchEditForm.routeMode === "tunnel" ? !!selectedBatchEditTunnel : !!selectedBatchEditForwardGroup;
  const hasBatchEditTargetIpChange = batchEditTargetIp.length > 0, hasBatchEditTargetPortChange = isValidPort(batchEditTargetPort);
  const hasBatchEditChanges = hasBatchEditRouteSelection || hasBatchEditTargetIpChange || hasBatchEditTargetPortChange;
  const batchCopyDisabled = !canAdd || copyActionPending || selectedBatchRuleCount === 0 || selectedBatchTargetCount === 0;
  const batchEditDisabled = copyActionPending || selectedBatchRuleCount === 0 || !hasBatchEditChanges;
  const ruleFilterCacheScope = user?.role === "admin" ? `admin-${user?.id || "self"}-${filterUser}` : `user-${user?.id || "self"}`;
  const ruleCategoryCountsCacheKey = useMemo(() => encodeURIComponent(JSON.stringify([ruleFilterCacheScope, ruleSearchQuery.trim()])), [ruleFilterCacheScope, ruleSearchQuery]);
  const [stableRuleCategoryCounts, setStableRuleCategoryCounts] = useState(() => {
    const cached = readCachedRuleCategoryCounts(ruleCategoryCountsCacheKey);
    return { cacheKey: ruleCategoryCountsCacheKey, counts: cached || EMPTY_RULE_CATEGORY_COUNTS, ready: !!cached };
  });
  const previousRuleCategoryCountsCacheKey = useRef(ruleCategoryCountsCacheKey);
  useEffect(() => {
    if (previousRuleCategoryCountsCacheKey.current === ruleCategoryCountsCacheKey) return;
    previousRuleCategoryCountsCacheKey.current = ruleCategoryCountsCacheKey;
    const cached = readCachedRuleCategoryCounts(ruleCategoryCountsCacheKey);
    setStableRuleCategoryCounts({ cacheKey: ruleCategoryCountsCacheKey, counts: cached || EMPTY_RULE_CATEGORY_COUNTS, ready: !!cached });
  }, [ruleCategoryCountsCacheKey]);
  const liveRuleCategoryCounts = useMemo<RuleCategoryCounts>(() => rulePageQuery.data?.categoryCounts ? normalizeRuleCategoryCounts(rulePageQuery.data.categoryCounts) : EMPTY_RULE_CATEGORY_COUNTS, [rulePageQuery.data?.categoryCounts]);
  const hasFreshRuleCategoryCounts = rulePageQuery.data?.categoryCounts !== undefined && !rulePageQuery.isPlaceholderData;
  useEffect(() => {
    if (!hasFreshRuleCategoryCounts) return;
    setStableRuleCategoryCounts((prev) => prev.cacheKey === ruleCategoryCountsCacheKey && prev.ready && ruleCategoryCountsEqual(prev.counts, liveRuleCategoryCounts) ? prev : { cacheKey: ruleCategoryCountsCacheKey, counts: liveRuleCategoryCounts, ready: true });
    writeCachedRuleCategoryCounts(ruleCategoryCountsCacheKey, liveRuleCategoryCounts);
  }, [hasFreshRuleCategoryCounts, liveRuleCategoryCounts, ruleCategoryCountsCacheKey]);
  const matchingCachedRuleCategoryCounts = stableRuleCategoryCounts.cacheKey === ruleCategoryCountsCacheKey ? stableRuleCategoryCounts : { counts: EMPTY_RULE_CATEGORY_COUNTS, ready: false };
  const ruleCategoryCountsReady = hasFreshRuleCategoryCounts || matchingCachedRuleCategoryCounts.ready;
  const ruleCategoryCounts = hasFreshRuleCategoryCounts ? liveRuleCategoryCounts : matchingCachedRuleCategoryCounts.counts;
  const ruleCategoryItems = useMemo<SlidingTabItem<RuleCategory>[]>(() => [
    { value: "all", label: translateText("全部"), icon: GridFourIcon, badge: ruleCategoryCountsReady ? ruleCategoryCounts.all : null },
    { value: "tunnel", label: desktopRuleTypeLabels.tunnel, icon: GraphIcon, badge: ruleCategoryCountsReady ? ruleCategoryCounts.tunnel : null },
    { value: "local", label: desktopRuleTypeLabels.local, icon: ArrowsLeftRightIcon, badge: ruleCategoryCountsReady ? ruleCategoryCounts.local : null },
  ], [language, ruleCategoryCounts, ruleCategoryCountsReady]);
  const visibleRuleIdsForMetrics = useMemo(() => Array.from(new Set(filteredRules.map((r: any) => Number(r.id)).filter((id: number) => Number.isInteger(id) && id > 0))).sort((a, b) => a - b), [filteredRules]);
  const selfTestRuleDetail = useMemo(() => selfTestRule ? (rules || []).find((r: any) => Number(r.id) === Number(selfTestRule.id)) || null : null, [rules, selfTestRule?.id]);
  const selfTestTargetAddress = useMemo(() => { const t = String(selfTestRuleDetail?.targetIp || "").trim(); return t ? normalizeAddressKey(t) : ""; }, [selfTestRuleDetail?.targetIp]);
  const ruleTargetGeoAddresses = useMemo(() => (selfTestTargetAddress ? [selfTestTargetAddress] : []), [selfTestTargetAddress]);
  const { data: ruleTargetGeoRows } = trpc.rules.targetGeoBatch.useQuery({ targets: ruleTargetGeoAddresses }, { enabled: ruleTargetGeoAddresses.length > 0, staleTime: 24 * 60 * 60 * 1000, refetchOnWindowFocus: false });
  const targetGeoByAddress = useMemo(() => {
    const map = new Map<string, RuleTargetGeo>();
    (ruleTargetGeoRows || []).forEach((row: any) => { if (row?.target && row.geo) map.set(normalizeAddressKey(row.target), row.geo as RuleTargetGeo); });
    return map;
  }, [ruleTargetGeoRows]);

  const trafficPollOpts = { refetchInterval: adaptivePollingInterval(pollingInterval("normal")), staleTime: 5000, refetchOnWindowFocus: false, placeholderData: (p: any) => p };
  const { data: totalTrafficSummary } = trpc.rules.trafficSummary.useQuery({ hours: 24, range: "total", ruleIds: visibleRuleIdsForMetrics }, { enabled: secondaryQueriesReady && visibleRuleIdsForMetrics.length > 0, ...trafficPollOpts });
  const { data: dailyTrafficSummary, isFetched: dailyTrafficSummaryFetched } = trpc.rules.trafficSummary.useQuery({ hours: 24, range: "24h", ruleIds: visibleRuleIdsForMetrics }, { enabled: visibleRuleIdsForMetrics.length > 0, ...trafficPollOpts });
  const [stableTotalTrafficSummaryRows, setStableTotalTrafficSummaryRows] = useState<any[]>([]);
  const [stableDailyTrafficSummaryRows, setStableDailyTrafficSummaryRows] = useState<any[]>([]);
  const resetTrafficMutation = trpc.rules.resetTraffic.useMutation({
    onSuccess: async (data, variables) => {
      invalidateRuleProbeStatuses(resolveResetTrafficAffectedRuleIds(data, variables, visibleRuleIdsForMetrics));
      clearRuleTrafficStatCaches();
      setStableRuleListSummary(null); setStableTotalTrafficSummaryRows([]); setStableDailyTrafficSummaryRows([]);
      await Promise.all([
        utils.rules.listSummary.invalidate(), utils.rules.listPage.invalidate(), utils.rules.list.invalidate(),
        utils.rules.tcpingSeries.invalidate(), utils.rules.trafficSummary.invalidate(), utils.rules.traffic.invalidate(),
        utils.rules.trafficSeries.invalidate(), utils.dashboard.trafficTotals.invalidate(),
        utils.dashboard.trafficSeries.invalidate(), utils.dashboard.trafficBreakdown.invalidate(),
      ]);
      setResetTrafficTarget(null);
      toast.success(translateText("规则统计数据已重置"));
    },
    onError: (err) => toast.error(err.message || translateText("重置数据失败")),
  });
  useEffect(() => { if (!visibleRuleIdsForMetrics.length) setStableTotalTrafficSummaryRows([]); else if (totalTrafficSummary) setStableTotalTrafficSummaryRows(totalTrafficSummary); }, [totalTrafficSummary, visibleRuleIdsForMetrics.length]);
  useEffect(() => { if (!visibleRuleIdsForMetrics.length) setStableDailyTrafficSummaryRows([]); else if (dailyTrafficSummary) setStableDailyTrafficSummaryRows(dailyTrafficSummary); }, [dailyTrafficSummary, visibleRuleIdsForMetrics.length]);
  const totalTrafficSummaryRows = visibleRuleIdsForMetrics.length === 0 ? [] : totalTrafficSummary ?? stableTotalTrafficSummaryRows;
  const dailyTrafficSummaryRows = visibleRuleIdsForMetrics.length === 0 ? [] : dailyTrafficSummary ?? stableDailyTrafficSummaryRows;
  const trafficByRule = useMemo(() => {
    const m = new Map<number, { bytesIn: number; bytesOut: number; connections: number; latestLatencyMs: number | null; latestLatencyIsTimeout: boolean; latestLatencyAt: Date | string | null }>();
    for (const t of dailyTrafficSummaryRows) {
      const rid = Number(t.ruleId), prev = m.get(rid), latencyMs = t.latestLatencyMs == null ? null : Number(t.latestLatencyMs);
      if (prev) {
        prev.bytesIn += Number(t.bytesIn) || 0; prev.bytesOut += Number(t.bytesOut) || 0; prev.connections += Number(t.connections) || 0;
        if ((t.latestLatencyAt ? new Date(t.latestLatencyAt).getTime() : 0) > (prev.latestLatencyAt ? new Date(prev.latestLatencyAt).getTime() : 0)) {
          prev.latestLatencyMs = latencyMs; prev.latestLatencyIsTimeout = !!t.latestLatencyIsTimeout; prev.latestLatencyAt = t.latestLatencyAt || null;
        }
      } else {
        m.set(rid, { bytesIn: Number(t.bytesIn) || 0, bytesOut: Number(t.bytesOut) || 0, connections: Number(t.connections) || 0, latestLatencyMs: latencyMs, latestLatencyIsTimeout: !!t.latestLatencyIsTimeout, latestLatencyAt: t.latestLatencyAt || null });
      }
    }
    return m;
  }, [dailyTrafficSummaryRows]);
  useEffect(() => {
    if (dailyTrafficSummary === undefined) return;
    updateRuleProbeCache(user?.id, trafficByRule);
    let released = false;
    for (const ruleId of invalidatedRuleProbeIdsRef.current) {
      if (!hasRuleProbeAfterInvalidation(user?.id, ruleId, trafficByRule.get(ruleId))) continue;
      invalidatedRuleProbeIdsRef.current.delete(ruleId);
      released = true;
    }
    if (released) setRuleProbeCacheRevision((r) => r + 1);
  }, [dailyTrafficSummary, trafficByRule, user?.id]);
  const stableProbeByRule = useMemo(() => buildStableRuleProbeMap(user?.id, visibleRuleIdsForMetrics, trafficByRule, Date.now(), invalidatedRuleProbeIdsRef.current), [ruleProbeCacheRevision, trafficByRule, user?.id, visibleRuleIdsForMetrics]);
  const hasForwardGroupRules = useMemo(() => filteredRules.some((r: any) => Number(r.forwardGroupId || 0) > 0), [filteredRules]);
  const ruleStatusSnapshotReady = filteredRules.length === 0 || (dailyTrafficSummaryFetched && (!hasForwardGroupRules || forwardGroupsFetched || forwardGroupsError));
  const dailyTrafficByRule = trafficByRule;
  const totalTrafficByRule = useMemo(() => {
    const m = new Map<number, { bytesIn: number; bytesOut: number; connections: number }>();
    totalTrafficSummaryRows.forEach((t: any) => {
      const rid = Number(t.ruleId), entry = m.get(rid) || { bytesIn: 0, bytesOut: 0, connections: 0 };
      entry.bytesIn += Number(t.bytesIn) || 0; entry.bytesOut += Number(t.bytesOut) || 0; entry.connections += Number(t.connections) || 0;
      m.set(rid, entry);
    });
    return m;
  }, [totalTrafficSummaryRows]);
  const sumTrafficRows = (rows: any[]) => rows.reduce((a, t: any) => ({ bytesIn: a.bytesIn + (Number(t.bytesIn) || 0), bytesOut: a.bytesOut + (Number(t.bytesOut) || 0), connections: a.connections + (Number(t.connections) || 0) }), { bytesIn: 0, bytesOut: 0, connections: 0 });
  const pageDailyTrafficTotals = useMemo(() => sumTrafficRows(dailyTrafficSummaryRows), [dailyTrafficSummaryRows]);
  const pageTotalTrafficTotals = useMemo(() => sumTrafficRows(totalTrafficSummaryRows), [totalTrafficSummaryRows]);
  const effectiveRuleListSummary = ruleListSummary ?? stableRuleListSummary;
  const dailyTrafficTotals = effectiveRuleListSummary?.dailyTraffic || pageDailyTrafficTotals;
  const totalTrafficTotals = effectiveRuleListSummary?.totalTraffic || pageTotalTrafficTotals;
  const compareRulesBySavedOrder = useCallback((a: any, b: any) => {
    if (ruleCategory === "all") {
      const cmp = (RULE_SORT_CATEGORY_RANK.get(getRuleCategory(a, forwardGroupById)) ?? 99) - (RULE_SORT_CATEGORY_RANK.get(getRuleCategory(b, forwardGroupById)) ?? 99);
      if (cmp !== 0) return cmp;
    }
    const aSort = Number.isFinite(Number(a.sortOrder)) ? Number(a.sortOrder) : Number.MAX_SAFE_INTEGER;
    const bSort = Number.isFinite(Number(b.sortOrder)) ? Number(b.sortOrder) : Number.MAX_SAFE_INTEGER;
    if (aSort !== bSort) return aSort - bSort;
    return (new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime()) || (Number(b.id || 0) - Number(a.id || 0));
  }, [forwardGroupById, ruleCategory]);
  const sortedFilteredRules = useMemo(() => [...filteredRules].sort(compareRulesBySavedOrder), [compareRulesBySavedOrder, filteredRules]);
  const ruleOrder = useOptimisticSortableOrder({ items: sortedFilteredRules, getId: (rule: any) => Number(rule.id) });
  const orderedFilteredRules = ruleOrder.items;
  const trafficTotalsCacheScope = useMemo(() => [ruleFilterCacheScope, filterResource, ruleCategory, ruleSearchQuery.trim() || "search-all"].join("."), [filterResource, ruleCategory, ruleFilterCacheScope, ruleSearchQuery]);
  const trafficTotalsLastCacheScope = user?.role === "admin" ? `admin-${user?.id || "self"}` : `user-${user?.id || "self"}`;
  const hasActiveUserFilter = user?.role === "admin" && filterUser !== "self";
  const hasActiveRuleFilter = hasActiveUserFilter || filterResource !== "all" || ruleCategory !== "all" || ruleSearchQuery.trim().length > 0;
  const rulesHeaderLoading = isLoading || !rules || !ruleListDataReady || !filteredRulesPrimed;
  const totalTrafficTotalsLoading = rulesHeaderLoading || !secondaryQueriesReady || ruleListSummaryLoading;
  const dailyTrafficTotalsLoading = totalTrafficTotalsLoading;
  const activeCount = Math.max(0, Number(rulePageMeta.activeItems) || 0), filteredRuleTotal = Math.max(0, Number(rulePageMeta.totalItems) || 0);
  const rulePagination = useServerPagination(orderedFilteredRules, filteredRuleTotal, rulePageRequest, { pageSize: rulePageSize, isReady: !isLoading && !!rulePageQuery.data });
  const pagedRules = rulePagination.items;
  const ruleSortingEnabled = isCompleteRuleSortScope(ruleCategory, filterResource)
    && (user?.role === "admin" || !pagedRules.some(isAdminManagedRule))
    && ruleSearchQuery.trim().length === 0
    && (user?.role !== "admin" || filterUser !== "all");
  const ruleSortingReady = ruleSortingEnabled && !rulePageQuery.isPlaceholderData;
  const ruleSortableItems = useMemo(() => ruleSortingEnabled ? pagedRules.filter((r: any) => !r.forwardGroupRuleId && !r.forwardGroupMemberId) : [], [pagedRules, ruleSortingEnabled]);
  const ruleSortable = useSortableReorder({
    items: ruleSortableItems, getId: (r: any) => Number(r.id),
    disabled: !ruleSortingReady || ruleReorderPending || ruleSortableItems.length < 2,
    onReorder: (nextRules) => {
      if (ruleCategory === "all") return;
      const requestId = ruleOrder.begin(nextRules);
      reorderRulesMutation.mutate({ category: ruleCategory, ids: nextRules.map((r: any) => Number(r.id)), startIndex: (rulePagination.currentPage - 1) * rulePagination.pageSize }, {
        onError: () => ruleOrder.release(requestId),
        onSettled: () => ruleOrder.resync(requestId, () => invalidateRuleQueries()),
      });
    },
  });
  const desktopRuleGroups = useMemo(() => {
    const groups = (["local", "tunnel", "chain", "group"] as const).map((type) => ({ type, label: desktopRuleTypeLabels[type], rules: [] as any[] }));
    const groupByType = new Map(groups.map((g) => [g.type, g]));
    pagedRules.forEach((rule: any) => groupByType.get(getRuleCategory(rule, forwardGroupById))?.rules.push(rule));
    return groups.filter((g) => g.rules.length > 0);
  }, [forwardGroupById, language, pagedRules]);
  const shouldGroupRuleCards = ruleCategory === "all";
  const canSelectRule = useCallback((rule: any) => !rule?.forwardGroupRuleId && !rule?.forwardGroupMemberId, []);
  const syncAdminManagedRuleIds = useCallback((items: readonly any[] | undefined) => {
    if (!items?.length) return;
    setFetchedAdminManagedRuleIds((prev) => {
      let next: Set<number> | null = null;
      for (const rule of items) {
        const id = Number(rule?.id);
        if (!Number.isInteger(id) || id <= 0) continue;
        const adminManaged = isAdminManagedRule(rule), has = (next ?? prev).has(id);
        if (adminManaged !== has) { next ??= new Set(prev); adminManaged ? next.add(id) : next.delete(id); }
      }
      return next ?? prev;
    });
  }, []);
  useEffect(() => { syncAdminManagedRuleIds(pagedRules); }, [pagedRules, syncAdminManagedRuleIds]);
  useEffect(() => { if (fullRulesQuery.data && !fullRulesQuery.isPlaceholderData) syncAdminManagedRuleIds(fullRulesQuery.data as any[]); }, [fullRulesQuery.data, fullRulesQuery.isPlaceholderData, syncAdminManagedRuleIds]);
  const adminManagedRuleIdSet = useMemo(() => {
    const ids = new Set<number>(fetchedAdminManagedRuleIds);
    for (const list of [fullRulesQuery.data as any[] | undefined, pagedRules]) {
      for (const rule of list || []) {
        const id = Number(rule?.id);
        if (Number.isInteger(id) && id > 0) isAdminManagedRule(rule) ? ids.add(id) : ids.delete(id);
      }
    }
    return ids;
  }, [fetchedAdminManagedRuleIds, fullRulesQuery.data, pagedRules]);
  const writableSelectedRuleIds = useMemo(
    () => (user?.role === "admin" ? selectedRuleIds : selectedRuleIds.filter((id) => !adminManagedRuleIdSet.has(id))),
    [adminManagedRuleIdSet, selectedRuleIds, user?.role],
  );
  const selectedRuleIdSet = useMemo(() => new Set(selectedRuleIds), [selectedRuleIds]);
  const selectablePagedRules = useMemo(() => pagedRules.filter(canSelectRule), [pagedRules, canSelectRule]);
  const selectablePagedRuleIds = useMemo(() => selectablePagedRules.map((r: any) => Number(r.id)).filter((id: number) => Number.isInteger(id) && id > 0), [selectablePagedRules]);
  const allPagedRulesSelected = selectablePagedRuleIds.length > 0 && selectablePagedRuleIds.every((id: number) => selectedRuleIdSet.has(id));
  const somePagedRulesSelected = selectablePagedRuleIds.some((id: number) => selectedRuleIdSet.has(id));

  useEffect(() => {
    if (!fullRulesQuery.data || fullRulesQuery.isPlaceholderData) return;
    const validIds = new Set((fullRulesQuery.data as any[]).map((r: any) => Number(r.id)));
    setSelectedRuleIds((prev) => { const next = prev.filter((id) => validIds.has(id)); return next.length === prev.length ? prev : next; });
  }, [fullRulesQuery.data, fullRulesQuery.isPlaceholderData]);
  useEffect(() => {
    const pageData = rulePageQuery.data;
    if (!pageData || rulePageQuery.isPlaceholderData) return;
    const currentPageIds = new Set(((pageData.items || []) as any[]).filter(canSelectRule).map((r: any) => Number(r.id)).filter((id: number) => Number.isInteger(id) && id > 0));
    const prevSnap = previousRulePageIdsRef.current, curPage = Number(pageData.page || rulePageRequest.page);
    previousRulePageIdsRef.current = { key: rulePageFilterKey, page: curPage, ids: currentPageIds };
    if (Number(pageData.scopeTotalItems || 0) === 0) { setSelectedRuleIds((p) => p.length ? [] : p); return; }
    if (!hasActiveRuleFilter && Number(pageData.totalPages || 1) <= 1) {
      setSelectedRuleIds((p) => { const n = p.filter((id) => currentPageIds.has(id)); return n.length === p.length ? p : n; });
      return;
    }
    if (prevSnap && prevSnap.key === rulePageFilterKey && prevSnap.page === curPage) {
      const vanished = new Set(Array.from(prevSnap.ids).filter((id) => !currentPageIds.has(id)));
      if (vanished.size) setSelectedRuleIds((p) => { const n = p.filter((id) => !vanished.has(id)); return n.length === p.length ? p : n; });
    }
  }, [canSelectRule, hasActiveRuleFilter, rulePageFilterKey, rulePageQuery.data, rulePageQuery.isPlaceholderData, rulePageRequest.page]);

  const toggleSelectedRule = useCallback((ruleId: number, checked: boolean) => {
    if (!Number.isInteger(ruleId) || ruleId <= 0) return;
    setSelectedRuleIds((prev) => {
      if (!checked) return prev.filter((id) => id !== ruleId);
      const result = selectPageRuleIds(prev, [ruleId]);
      if (result.capped) toast.info(translateText("单次最多选择 500 条规则"));
      return result.ids;
    });
  }, []);
  const toggleSelectCurrentPage = useCallback((checked: boolean) => {
    setSelectedRuleIds((prev) => {
      if (!checked) return deselectPageRuleIds(prev, selectablePagedRuleIds);
      const result = selectPageRuleIds(prev, selectablePagedRuleIds);
      if (result.capped) toast.info(translateText("单次最多选择 500 条规则"));
      return result.ids;
    });
  }, [selectablePagedRuleIds]);
  const handleSelectAllFilteredRules = async () => {
    if (selectingAllFiltered || inlineBatchWorking || copyActionPending) return;
    if (filteredRuleTotal <= selectablePagedRuleIds.length) {
      setSelectedRuleIds(selectablePagedRuleIds.slice(0, MAX_RULE_BATCH_SELECTION));
      if (selectablePagedRuleIds.length > MAX_RULE_BATCH_SELECTION) toast.info(translateText("单次最多选择 500 条规则，已选前 500 条"));
      return;
    }
    const requestId = ++selectAllFilteredRequestRef.current;
    setSelectingAllFiltered(true);
    try {
      const collected: number[] = [], fetchedItems: any[] = [], seen = new Set<number>();
      let page = 1, totalPages = 1, totalItems = filteredRuleTotal;
      while (page <= totalPages && page <= 5 && collected.length < MAX_RULE_BATCH_SELECTION) {
        const result = await utils.rules.listPage.fetch({ ...(effectiveRulesQuery || {}), page, pageSize: 100, resourceType: rulePageResource.type, resourceId: rulePageResource.id, category: ruleCategory, search: ruleSearchQuery });
        if (selectAllFilteredRequestRef.current !== requestId) return;
        totalPages = Math.max(1, Number(result?.totalPages || 1));
        totalItems = Math.max(totalItems, Number(result?.totalItems || 0));
        for (const item of ((result?.items || []) as any[])) {
          const id = Number(item.id);
          if (!canSelectRule(item) || !Number.isInteger(id) || id <= 0 || seen.has(id)) continue;
          seen.add(id); collected.push(id); fetchedItems.push(item);
          if (collected.length >= MAX_RULE_BATCH_SELECTION) break;
        }
        page += 1;
      }
      if (selectAllFilteredRequestRef.current !== requestId) return;
      syncAdminManagedRuleIds(fetchedItems);
      setSelectedRuleIds(collected);
      if (totalItems > MAX_RULE_BATCH_SELECTION) toast.info(translateText("单次最多选择 500 条规则，已选前 500 条"));
    } catch {
      if (selectAllFilteredRequestRef.current === requestId) toast.error(translateText("获取匹配规则失败，请稍后重试"));
    } finally {
      if (selectAllFilteredRequestRef.current === requestId) setSelectingAllFiltered(false);
    }
  };
  const handleSelectedRuleOperation = async (operation: "enable" | "pause" | "restart") => {
    if (inlineBatchWorking || copyActionPending || !writableSelectedRuleIds.length) return;
    const targetIds = Array.from(new Set(writableSelectedRuleIds)), targetIdSet = new Set(targetIds);
    await runBatchStatusOp(targetIds, operation, setInlineBatchWorking, (failedIds) => {
      const failedSet = new Set(failedIds);
      setSelectedRuleIds((prev) => prev.filter((id) => !targetIdSet.has(id) || failedSet.has(id)));
    });
  };
  const handleSelectedDeleteRules = async () => {
    if (!inlineBatchWorking && !copyActionPending && writableSelectedRuleIds.length) await runBatchDeleteOp(writableSelectedRuleIds, setInlineBatchWorking);
  };

  const getHostName = (hostId: number) => hosts?.find((h: any) => h.id === hostId)?.name || translateText("主机 #{0}", [hostId]);
  const getPortRangeText = (item: any) => { const s = Number(item?.portRangeStart || 0), e = Number(item?.portRangeEnd || 0); return s > 0 && e > 0 ? `${s}-${e}` : ""; };
  const renderTrafficMultiplierBadge = (value: unknown) => (
    <span className="shrink-0 rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 text-[11px] font-medium leading-none text-emerald-700 dark:text-emerald-300">{formatTrafficMultiplier(value)}</span>
  );
  const renderAvailabilityDot = (status: string | undefined) => (
    <span className={cn("h-2.5 w-2.5 shrink-0 rounded-full", AVAILABILITY_DOT_CLASS[status || ""] || "bg-muted-foreground/30")} aria-hidden="true" />
  );
  const getTunnelSelectName = (tunnel: any) => String(tunnel?.name || translateText("隧道 #{0}", [tunnel?.id || "-"]));
  const getTunnelSelectModeLabel = (tunnel: any) => getTunnelDisplay(tunnel).shortLabel;
  const getTunnelSelectText = (tunnel: any) => [getTunnelSelectName(tunnel), getTunnelSelectModeLabel(tunnel), getPortRangeText(tunnel), formatTrafficMultiplier((tunnel as any)?.trafficMultiplier)].filter(Boolean).join(" / ");
  const getTunnelStatusText = (tunnel: any) => { const s = tunnelAvailabilityById.get(Number(tunnel?.id || 0)); return availabilityLabel(s?.status, s?.message); };
  const renderTunnelSelectLabel = (tunnel: any) => {
    const statusText = getTunnelStatusText(tunnel), portRange = getPortRangeText(tunnel);
    return (
      <span className="inline-flex min-w-0 items-center gap-2" title={`${statusText} / ${getTunnelSelectText(tunnel)}`}>
        {renderAvailabilityDot(tunnelAvailabilityById.get(Number(tunnel?.id || 0))?.status)}
        <span className="min-w-0 truncate">{getTunnelSelectName(tunnel)}</span>
        <span className="shrink-0 rounded border border-chart-4/30 bg-chart-4/10 px-1.5 py-0.5 text-[11px] font-medium leading-none text-chart-4">{getTunnelSelectModeLabel(tunnel)}</span>
        {portRange && <span className="shrink-0 rounded border border-border/50 bg-background/60 px-1.5 py-0.5 text-[11px] leading-none text-muted-foreground">{portRange}</span>}
        {renderTrafficMultiplierBadge((tunnel as any).trafficMultiplier)}
        <span className="sr-only">{statusText}</span>
      </span>
    );
  };
  const getForwardGroupSelectName = (group: any) => String(group?.name || `${getForwardGroupRouteLabel(group)} #${group?.id || "-"}`);
  const getForwardGroupSelectText = (group: any) =>
    isForwardChainGroup(group) || normalizeForwardGroupModeForRule(group) === "port"
      ? [getForwardGroupSelectName(group), formatTrafficMultiplier((group as any)?.trafficMultiplier)].join(" / ")
      : translateText("{0} / {1} / {2} 成员{3}", [getForwardGroupSelectName(group), getForwardGroupKindLabel(group), group?.members?.length || 0, ""]);
  const getForwardGroupConfigStatus = useCallback((group: any): "available" | "degraded" | "pending" | "unavailable" | "disabled" => groupAvailabilityById.get(Number(group?.id || 0))?.status || "unavailable", [groupAvailabilityById]);
  const resolveRuleVisualStatus = useCallback((rule: any): ReturnType<typeof resolveForwardRuleVisualStatus> => {
    if (rule.ruleLimitReason) return { state: "disabled", title: rule.ruleLimitReason === "expired" ? translateText("规则已到期") : translateText("规则流量额度已用尽") };
    const latest = stableProbeByRule.get(Number(rule.id));
    const group = rule.forwardGroupId ? forwardGroupById.get(Number(rule.forwardGroupId)) : null;
    const runtime = group && Array.isArray(group.ruleRuntimeStatuses) ? group.ruleRuntimeStatuses.find((i: any) => Number(i.templateRuleId) === Number(rule.id)) : null;
    const rawGroupStatus = rule.forwardGroupId ? (group ? getForwardGroupConfigStatus(group) : (forwardGroupsFetched || forwardGroupsError) ? "unavailable" : "pending") : "available";
    return resolveForwardRuleVisualStatus({
      ruleEnabled: !!rule.isEnabled, ruleRunning: !!rule.isRunning, resourceAccessAllowed: rule.resourceAccessAllowed,
      groupEnabled: rule.forwardGroupId ? group?.isEnabled !== false : true,
      groupConfigStatus: rawGroupStatus === "degraded" ? "available" : rawGroupStatus,
      runtimeStatus: runtime?.status, runningCount: runtime?.runningRuleCount, expectedCount: runtime?.expectedRuleCount,
      latestLatencyMs: latest?.latestLatencyMs, latestLatencyIsTimeout: latest?.latestLatencyIsTimeout, latestLatencyAt: latest?.latestLatencyAt,
    });
  }, [forwardGroupById, forwardGroupsError, forwardGroupsFetched, getForwardGroupConfigStatus, stableProbeByRule]);
  const ruleVisualStatuses = useMemo(() => {
    const statuses = new Map<number, { current: ReturnType<typeof resolveForwardRuleVisualStatus>; display: ReturnType<typeof resolveForwardRuleVisualStatus>; lastKnown: RuleVisualStatusSnapshot | null; invalidated: boolean }>();
    const ruleIds = filteredRules.map((r: any) => Number(r?.id || 0)).filter((id: number) => Number.isInteger(id) && id > 0);
    const lastKnownByRule = readRuleStatusSnapshots(user?.id, ruleIds);
    for (const rule of filteredRules) {
      const ruleId = Number(rule?.id || 0);
      if (!Number.isInteger(ruleId) || ruleId <= 0) continue;
      const current = resolveRuleVisualStatus(rule), invalidated = invalidatedRuleProbeIdsRef.current.has(ruleId);
      const lastKnown = invalidated ? null : lastKnownByRule.get(ruleId) || null;
      statuses.set(ruleId, { current, lastKnown, invalidated, display: preferLastKnownForwardRuleVisualStatus(current, lastKnown) });
    }
    return statuses;
  }, [filteredRules, language, resolveRuleVisualStatus, ruleProbeCacheRevision, user?.id]);
  const hasCachedRuleStatus = useMemo(() => Array.from(ruleVisualStatuses.values()).some((i) => !!i.lastKnown), [ruleVisualStatuses]);
  const effectiveRuleColumns = useAutoFitTableColumns({
    tableRef: ruleTableRef, columns: tableLayout.columns, userWidths: tableLayout.layout.widths,
    deps: [isLoading, ruleStatusSnapshotReady, hasCachedRuleStatus, effectiveViewMode, pagedRules, shouldGroupRuleCards, ruleGroupCollapsed, hosts, tunnels, forwardGroups, users, totalTrafficByRule.size, dailyTrafficByRule.size, stableProbeByRule.size, user?.role],
  });
  useEffect(() => {
    if (!user?.id || !ruleVisualStatuses.size) return;
    const snapshots = new Map<number, { state: ReturnType<typeof resolveForwardRuleVisualStatus>["state"]; title: string }>();
    ruleVisualStatuses.forEach(({ current, lastKnown, invalidated }, ruleId) => {
      if (invalidated || (current.state === "pending" && lastKnown) || (lastKnown && lastKnown.state === current.state && lastKnown.title === current.title)) return;
      snapshots.set(ruleId, { state: current.state, title: current.title });
    });
    if (snapshots.size) writeRuleStatusSnapshots(user.id, snapshots);
  }, [ruleVisualStatuses, user?.id]);
  const renderForwardGroupSelectLabel = (group: any) => {
    const mode = normalizeForwardGroupModeForRule(group), status = getForwardGroupConfigStatus(group), statusText = availabilityLabel(status);
    return (
      <span className="inline-flex min-w-0 items-center gap-2" title={`${statusText} / ${getForwardGroupSelectText(group)}`}>
        {renderAvailabilityDot(status)}
        <span className="min-w-0 truncate">{getForwardGroupSelectName(group)}</span>
        {(isForwardChainGroup(group) || mode === "port") && renderTrafficMultiplierBadge((group as any).trafficMultiplier)}
        {mode === "failover" && <span className="shrink-0 rounded border border-border/50 bg-background/60 px-1.5 py-0.5 text-[11px] leading-none text-muted-foreground">{Number(group?.members?.length || 0)}{translateText(" 成员")}</span>}
        <span className="sr-only">{statusText}</span>
      </span>
    );
  };
  const renderTunnelRoute = (tunnel: any, compact = false) => {
    const hopIds = getTunnelHopIds(tunnel);
    const exitGroup = Number(tunnel?.exitGroupId || 0) > 0 ? forwardGroupById.get(Number(tunnel.exitGroupId)) : null;
    const exitGroupName = exitGroup ? getForwardGroupSelectName(exitGroup) : "";
    const exitNames = exitGroupName ? getTunnelExitNames(tunnel, hosts) : [];
    return (
      <div className={cn("flex min-w-0 items-center gap-1.5 text-xs", compact ? "flex-wrap" : "whitespace-nowrap")} title={getTunnelRouteText(tunnel, hosts, exitGroupName)}>
        {hopIds.map((hostId: number, idx: number) => {
          const isExitGrp = !!exitGroupName && idx === hopIds.length - 1;
          return (
            <Fragment key={`${tunnel?.id || "tunnel"}-${hostId}-${idx}`}>
              {idx > 0 && <ArrowRightIcon className="h-3 w-3 shrink-0" />}
              <span className={isExitGrp ? (compact ? "min-w-0 max-w-full break-words" : "min-w-0 truncate") : (compact ? "max-w-[8rem] truncate" : "truncate")}>
                {isExitGrp ? <>{exitGroupName}{exitNames.length > 0 && <span className="text-muted-foreground">{translateText("；出口：")}{exitNames.join(" / ")}</span>}</> : tunnelHopHostName(tunnel, hostId, hosts)}
              </span>
            </Fragment>
          );
        })}
      </div>
    );
  };

  const getRuleEntryHost = (rule: any) => {
    const direct = hosts?.find((h: any) => Number(h.id) === Number(rule.hostId));
    if (direct) return direct;
    const tunnel = rule.tunnelId ? tunnelById.get(Number(rule.tunnelId)) : null;
    return tunnel && Number(tunnel.entryHostId) === Number(rule.hostId) ? tunnel.entryHost || null : null;
  };
  const getRuleEntryHostName = (rule: any) => getRuleEntryHost(rule)?.name || getHostName(Number(rule.hostId));

  const selfTestLinkTestNodeData = useMemo(() => {
    const meta: Record<string, any> = {}, rule = selfTestRuleDetail;
    if (!rule) return { nodeMeta: meta, sourceLabel: selfTestRule?.name || translateText("源节点"), targetLabel: selfTestRule?.name || translateText("目标"), plannedSegments: [] as LinkTestPlannedSegment[] };
    const routeGroup = rule.forwardGroupId ? forwardGroupById.get(Number(rule.forwardGroupId)) : null;
    const routeMember = routeGroup && !isForwardChainGroup(routeGroup) ? forwardGroupRouteMembers(routeGroup)[0] : null;
    const tunnelId = Number(rule.tunnelId || routeMember?.tunnelId || 0);
    const tunnel = tunnelId ? tunnelById.get(tunnelId) : null;
    const hostMap = addTunnelHostNodeMeta(meta, tunnel, hosts);
    const hostForRouteId = (hid: number) => hostMap.get(Number(hid));
    const entryMembersOf = (grp: any) => (grp && normalizeForwardGroupModeForRule(grp) === "entry" ? enabledHostMembers(grp) : []);
    const chainEntryMembers = entryMembersOf(routeGroup && isForwardChainGroup(routeGroup) && Number(routeGroup.entryGroupId || 0) > 0 ? forwardGroupById.get(Number(routeGroup.entryGroupId)) : null);
    const tunnelEntryMembers = entryMembersOf(tunnel && Number((tunnel as any).entryGroupId || 0) > 0 ? (forwardGroupById.get(Number((tunnel as any).entryGroupId)) || (tunnel as any).entryGroup) : null);
    const tunnelEntryMemberByHostId = new Map<number, any>(tunnelEntryMembers.filter((m: any) => Number(m?.hostId || 0) > 0).map((m: any) => [Number(m.hostId), m]));
    const labelForRouteHostId = (hid: number) => {
      const m = tunnelEntryMemberByHostId.get(Number(hid));
      return hostDisplayName(hostForRouteId(hid)) || String(m?.name || m?.remark || "").trim() || (tunnel ? tunnelHopHostName(tunnel, hid, hosts) : "") || translateText("主机 #{0}", [hid]);
    };
    const routeHostIds = ruleRouteHostIds(rule, tunnelById, forwardGroupById);
    routeHostIds.forEach((hid: number, i: number) => addHostNodeMeta(meta, hostForRouteId(hid), [i === 0 ? "入口" : "", i === routeHostIds.length - 1 ? "出口" : "", tunnel ? labelForRouteHostId(hid) : "", tunnel ? tunnelHopHostName(tunnel, hid, hosts) : "", `主机${hid}`, `主机 #${hid}`]));
    const sourceHost = hostForRouteId(Number(routeHostIds[0] || rule.hostId || 0)) || getRuleEntryHost(rule);
    const exitHost = hostForRouteId(Number(routeHostIds[routeHostIds.length - 1] || 0));
    if (sourceHost) addHostNodeMeta(meta, sourceHost, ["入口", "源节点"]);
    chainEntryMembers.forEach((m: any) => addHostNodeMeta(meta, hostForRouteId(Number(m.hostId || 0)), ["入口", "源节点", `主机${m.hostId || ""}`, `主机 #${m.hostId || ""}`]));
    tunnelEntryMembers.forEach((m: any) => { const hid = Number(m.hostId || 0); addHostNodeMeta(meta, hostForRouteId(hid), ["入口", "源节点", labelForRouteHostId(hid), m.entryAddress, `主机${hid || ""}`, `主机 #${hid || ""}`]); });
    if (exitHost) addHostNodeMeta(meta, exitHost, ["出口"]);

    const targetIp = String(rule.targetIp || "").trim();
    const targetText = formatAddressWithPort(targetIp || "-", Number(rule.targetPort || 0) || "-") || translateText("目标");
    const ruleLabel = String(rule.name || selfTestRule?.name || translateText("规则 #{0}", [rule.id || "-"])).trim();
    const targetHost = findHostByAddress(hosts, targetIp);
    if (targetHost) addHostNodeMeta(meta, targetHost);
    addNodeMetaAliases(meta, [ruleLabel, targetIp, targetText, `目标 ${targetText}`, `目标 ${targetIp}:${rule.targetPort || "-"}`, "目标", translateText("目标"), "目的节点", translateText("目的节点")], targetHost ? { ...hostNodeMeta(targetHost), label: ruleLabel } : targetGeoNodeMeta(ruleLabel, targetIp || targetText, targetGeoByAddress.get(normalizeAddressKey(targetIp))));

    const portEntries = portEntryProbeHosts(routeGroup, hosts || []);
    if (portEntries.length) {
      const plannedSegments: LinkTestPlannedSegment[] = portEntries.map((e) => {
        addHostNodeMeta(meta, e.host, [e.label, `主机 #${e.hostId}`, `主机${e.hostId}`]);
        return { from: e.label, to: ruleLabel, fromHostId: e.hostId, toHostId: Number(targetHost?.id || 0) || null, hopIndex: 0, hopCount: 1, fromMeta: meta[e.label], toMeta: meta[ruleLabel] };
      });
      return { nodeMeta: meta, sourceLabel: portEntries.map((e) => e.label).join(" / "), targetLabel: ruleLabel, plannedSegments };
    }

    const routeHosts = routeHostIds.map((hid: number) => hostForRouteId(hid)).filter(Boolean);
    const plannedSegments: LinkTestPlannedSegment[] = [];
    const isChainRule = !!routeGroup && isForwardChainGroup(routeGroup), routeHopCount = Math.max(0, routeHostIds.length - 1);
    const pathHopCount = isChainRule ? (chainEntryMembers.length > 0 ? 1 : 0) + routeHopCount + 1 : routeHopCount;
    if (chainEntryMembers.length > 0 && routeHosts[0]) {
      const firstChainHost = routeHosts[0], firstChainHostId = Number(routeHostIds[0] || 0);
      chainEntryMembers.forEach((em: any) => {
        const ehId = Number(em.hostId || 0), eh = hostForRouteId(ehId);
        plannedSegments.push({ from: hostDisplayName(eh) || translateText("入口主机 #{0}", [em.hostId || "-"]), to: hostDisplayName(firstChainHost), fromHostId: ehId || null, toHostId: firstChainHostId || null, hopIndex: 0, hopCount: pathHopCount, fromMeta: meta[hostDisplayName(eh)] || meta[String(em.hostId || "")], toMeta: meta[hostDisplayName(firstChainHost)] });
      });
    }
    const tunnelLatencyMs = [(tunnel as any)?.latestLatencyMs, (tunnel as any)?.lastLatencyMs].find((v): v is number => typeof v === "number" && Number.isFinite(v)) ?? null;
    const tunnelLatencyIsTimeout = !!(tunnel as any)?.latestLatencyIsTimeout || ((tunnel as any)?.lastTestStatus === "failed" && tunnelLatencyMs === null);
    const nodeMetaForHostId = (hid: number) => meta[hostDisplayName(hostForRouteId(hid))] || meta[labelForRouteHostId(hid)] || meta[String(hid)] || undefined;
    const createSeg = (fromId: number, toId: number, fallback: boolean, hopIndex: number): LinkTestPlannedSegment => ({
      from: labelForRouteHostId(fromId), to: labelForRouteHostId(toId), fromHostId: fromId || null, toHostId: toId || null,
      hopIndex, hopCount: pathHopCount, fromMeta: nodeMetaForHostId(fromId), toMeta: nodeMetaForHostId(toId),
      success: fallback && tunnelLatencyMs !== null ? true : fallback && tunnelLatencyIsTimeout ? false : undefined,
      latencyMs: fallback && tunnelLatencyMs !== null ? tunnelLatencyMs : null,
      message: fallback && tunnelLatencyIsTimeout ? translateText("隧道段失败") : null, method: null, pending: false,
    });
    const uniquePos = (ids: number[]) => Array.from(new Set(ids.filter((id) => Number.isFinite(id) && id > 0)));
    const tunnelEntryHostIds = tunnel ? uniquePos([
      Number(routeHostIds[0] || (tunnel as any).entryHostId || 0),
      ...(tunnelEntryMembers.length > 0 ? tunnelEntryMembers.map((m: any) => Number(m?.hostId || 0)) : Array.isArray((tunnel as any).entryHostIds) ? (tunnel as any).entryHostIds.map(Number) : []),
    ]) : [];
    const tunnelMultiExitEnabled = !!tunnel && ((tunnel as any).loadBalanceEnabled === true || Number((tunnel as any).loadBalanceEnabled) === 1) && String((tunnel as any)?.loadBalanceStrategy || "").trim().toLowerCase() !== "none" && routeHostIds.length === 2;
    const tunnelExitHostIds = tunnelMultiExitEnabled ? uniquePos([
      Number(routeHostIds[routeHostIds.length - 1] || (tunnel as any).exitHostId || 0),
      ...(Array.isArray((tunnel as any).loadBalanceExits) ? (tunnel as any).loadBalanceExits.filter((i: any) => i?.isEnabled == null || i?.isEnabled === true || Number(i?.isEnabled) === 1).map((i: any) => Number(i?.hostId || i?.host?.id || 0)) : []),
    ]) : [];
    const hasTunnelMultiEntry = !!tunnel && tunnelEntryHostIds.length > 1, hasTunnelMultiExit = tunnelExitHostIds.length > 1;
    if (hasTunnelMultiExit) {
      const entryIds = hasTunnelMultiEntry ? tunnelEntryHostIds : uniquePos([Number(routeHostIds[0] || (tunnel as any).entryHostId || 0)]);
      entryIds.forEach((eid) => tunnelExitHostIds.forEach((xid) => { if (eid !== xid) plannedSegments.push(createSeg(eid, xid, false, 0)); }));
    } else if (hasTunnelMultiEntry) {
      const restIds = routeHostIds.filter((id: number) => !tunnelEntryHostIds.includes(Number(id)));
      const nextId = Number(restIds[0] || routeHostIds[routeHostIds.length - 1] || (tunnel as any).exitHostId || 0);
      if (nextId > 0) tunnelEntryHostIds.forEach((eid) => { if (eid !== nextId) plannedSegments.push(createSeg(eid, nextId, false, 0)); });
      for (let i = 0; i < restIds.length - 1; i += 1) plannedSegments.push(createSeg(Number(restIds[i]), Number(restIds[i + 1]), false, i + 1));
    } else {
      for (let i = 0; i < routeHostIds.length - 1; i += 1) plannedSegments.push(createSeg(Number(routeHostIds[i]), Number(routeHostIds[i + 1]), routeHostIds.length - 1 === 1, i + (chainEntryMembers.length > 0 ? 1 : 0)));
    }
    const pushExit = (from: string, fromHostId: number, fromMeta: any) => plannedSegments.push({
      from, to: ruleLabel, fromHostId: fromHostId || null, toHostId: Number(targetHost?.id || 0) || null,
      hopIndex: isChainRule ? Math.max(0, pathHopCount - 1) : null, hopCount: isChainRule ? pathHopCount : null,
      fromMeta, toMeta: meta[ruleLabel] || meta[targetText] || meta[targetIp],
    });
    if (hasTunnelMultiExit) tunnelExitHostIds.forEach((xid) => pushExit(labelForRouteHostId(xid), xid, nodeMetaForHostId(xid)));
    else {
      const exitHostForTarget = routeHosts[routeHosts.length - 1] || sourceHost;
      if (exitHostForTarget) { const n = hostDisplayName(exitHostForTarget); pushExit(n, Number(exitHostForTarget.id || routeHostIds[routeHostIds.length - 1] || 0), meta[n]); }
    }
    return {
      nodeMeta: meta,
      sourceLabel: chainEntryMembers.length > 0
        ? chainEntryMembers.map((m: any) => hostDisplayName(hostForRouteId(Number(m.hostId || 0))) || translateText("入口主机 #{0}", [m.hostId || "-"])).filter(Boolean).join(" / ")
        : tunnelEntryHostIds.length > 1 ? tunnelEntryHostIds.map(labelForRouteHostId).filter(Boolean).join(" / ") : hostDisplayName(sourceHost) || getRuleEntryHostName(rule),
      targetLabel: ruleLabel, plannedSegments,
    };
  }, [forwardGroupById, getRuleEntryHost, hosts, language, selfTestRule?.name, selfTestRuleDetail, targetGeoByAddress, tunnelById]);

  const getTransferResourceLabel = (type: RuleTransferScopeType, resource: any) =>
    !resource ? "" : type === "local" ? (resource.name || translateText("端口转发 #{0}", [resource.id])) : type === "tunnel" ? `${resource.name || `#${resource.id}`} / ${getTunnelRouteText(resource, hosts || [])}` : (resource.name || `#${resource.id}`);
  const selectedExportResource = useMemo(() => exportResources.find((r: any) => String(r.id) === exportResourceId) || null, [exportResourceId, exportResources]);
  const selectedImportResource = useMemo(() => importResources.find((r: any) => String(r.id) === importResourceId) || null, [importResourceId, importResources]);
  const getTransferResourceStatusMeta = (type: RuleTransferScopeType, resource: any) => {
    const status = type === "tunnel" ? tunnelAvailabilityById.get(Number(resource?.id || 0))?.status : getForwardGroupConfigStatus(resource);
    const textClassName = "text-muted-foreground";
    if (status === "available") return { label: translateText("可用"), dotClassName: "bg-emerald-500", textClassName };
    if (status === "degraded" || status === "pending") return { label: status === "degraded" ? translateText("部分可用") : translateText("检测中"), dotClassName: "bg-amber-500", textClassName };
    if (status === "disabled") return { label: translateText("停用"), dotClassName: "bg-muted-foreground/60", textClassName };
    return type === "tunnel" ? { label: translateText("不可用"), dotClassName: "bg-destructive", textClassName } : { label: translateText("离线"), dotClassName: "bg-muted-foreground/60", textClassName };
  };
  const renderTransferResourceOption = (type: RuleTransferScopeType, resource: any, options?: { showStatus?: boolean }) => {
    const statusMeta = options?.showStatus ? getTransferResourceStatusMeta(type, resource) : null;
    const statusBadge = statusMeta ? <span className="inline-flex shrink-0 items-center" title={statusMeta.label}><span className={`h-2.5 w-2.5 shrink-0 rounded-full ${statusMeta.dotClassName}`} aria-hidden="true" /><span className="sr-only">{statusMeta.label}</span></span> : null;
    const title = type === "local" ? (resource.name || translateText("端口转发 #{0}", [resource.id])) : (resource.name || `#${resource.id}`);
    const subtitle = type === "local"
      ? (((resource?.members || []).filter((m: any) => m?.isEnabled !== false).map((m: any) => m.entryAddress || m.connectHost || (m.hostId ? translateText("主机 #{0}", [m.hostId]) : translateText("所属主机"))).join(" / ")) || getForwardGroupKindLabel(resource))
      : type === "tunnel" ? getTunnelRouteText(resource, hosts || []) : null;
    if (!subtitle) return <span className="flex min-w-0 items-center gap-2">{statusBadge}<span className="truncate">{title}</span></span>;
    return (
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-2">{statusBadge}<span className="truncate">{title}</span></span>
        <span className="truncate text-xs text-muted-foreground">{subtitle}</span>
      </div>
    );
  };
  const getRulesForTransferScope = useCallback((type: RuleTransferScopeType, resourceId: string) => {
    const id = Number(resourceId);
    if (!Number.isFinite(id) || id <= 0) return [];
    return transferSourceRules.filter((rule: any) => !rule.forwardGroupRuleId && !rule.forwardGroupMemberId && getRuleCategory(rule, forwardGroupById) === type && Number(type === "tunnel" ? rule.tunnelId : rule.forwardGroupId) === id);
  }, [forwardGroupById, transferSourceRules]);
  const exportableRules = useMemo(() => getRulesForTransferScope(exportScopeType, exportResourceId), [exportScopeType, exportResourceId, getRulesForTransferScope]);
  const exportText = useMemo(() => serializeFluxRuleTransferText(exportableRules), [exportableRules]);
  useEffect(() => {
    if (!showExportDialog || exportUserPickedRef.current || (exportResourceId && getRulesForTransferScope(exportScopeType, exportResourceId).length > 0)) return;
    const scopeOrder: RuleTransferScopeType[] = ruleCategory === "local" ? ["local", "tunnel"] : ["tunnel", "local"];
    for (const scope of scopeOrder) {
      const match = getTransferResources(scope).find((r: any) => getRulesForTransferScope(scope, String(r.id)).length > 0);
      if (match) { setExportScopeType(scope); setExportResourceId(String(match.id)); return; }
    }
  }, [exportResourceId, exportScopeType, getRulesForTransferScope, getTransferResources, ruleCategory, showExportDialog]);

  const importTunnelEntryHostId = importScopeType === "tunnel" ? Number(selectedImportResource?.entryHostId || 0) : 0;
  const canQueryImportPortPolicy = showImportDialog && !!selectedImportResource && (importScopeType !== "tunnel" || importTunnelEntryHostId > 0);
  const importPortPolicyInput = useMemo(() => (
    importScopeType === "tunnel"
      ? { hostId: importTunnelEntryHostId, tunnelId: Number(selectedImportResource?.id || 0), userId: createOwnerUserId }
      : { forwardGroupId: Number(selectedImportResource?.id || 0), userId: createOwnerUserId }
  ), [createOwnerUserId, importScopeType, importTunnelEntryHostId, selectedImportResource?.id]);
  const importEffectivePortPolicy = trpc.rules.effectivePortPolicy.useQuery(importPortPolicyInput, { enabled: canQueryImportPortPolicy, staleTime: 30_000, refetchOnWindowFocus: false });
  const importAllowedPortRangeText = useMemo(() => {
    if (!selectedImportResource) return "";
    return localizePortPolicyRangeText(importEffectivePortPolicy.data?.rangeText) || getPortRangeText(selectedImportResource) || (canQueryImportPortPolicy && importEffectivePortPolicy.isLoading ? translateText("读取中...") : translateText("不限制"));
  }, [canQueryImportPortPolicy, importEffectivePortPolicy.data?.rangeText, importEffectivePortPolicy.isLoading, language, selectedImportResource]);
  const importTargetForwardType = useMemo<ForwardType>(() => (
    !selectedImportResource ? "gost" : importScopeType === "tunnel" ? tunnelRuleForwardType(selectedImportResource) : getForwardGroupRuleForwardType(selectedImportResource, "iptables")
  ), [importScopeType, selectedImportResource]);
  const importTargetSupportsMultiTarget = importTargetForwardType === "gost" || importTargetForwardType === "realm";
  const batchCanAdvance = ruleBatchCanAdvance(copyManageMode, batchStep, { busy: copyActionPending, selectedRules: selectedBatchRuleCount, selectedTargets: selectedBatchTargetCount });

  const handleLoadImportTxtFile = async (event: any) => {
    const file = event.target.files?.[0];
    setImportFileInputKey((k) => k + 1);
    if (!file) return;
    if (Number(file.size || 0) > RULE_TRANSFER_MAX_FILE_SIZE) { toast.error(translateText("规则文件不能超过 5 MiB")); return; }
    try { setImportText((await file.text()).replace(/^\uFEFF/, "")); setImportResults([]); }
    catch { toast.error(translateText("文件读取失败，请选择 TXT 文本文件")); }
  };
  const buildFluxImportRulePayload = (entry: FluxRuleTransferEntry) => {
    const resourceId = Number(importResourceId), isTunnel = importScopeType === "tunnel";
    return {
      ...baseGostDirectPayload,
      hostId: isTunnel ? Number(selectedImportResource?.entryHostId || 0) : undefined, userId: createOwnerUserId,
      name: entry.name, forwardType: importTargetForwardType, protocol: "both" as const,
      tunnelId: isTunnel ? resourceId : null, forwardGroupId: isTunnel ? null : resourceId,
      sourcePort: entry.sourcePort, targetIp: entry.targetIp, targetPort: entry.targetPort, isEnabled: true,
      failoverEnabled: entry.failoverEnabled, failoverStrategy: "fallback" as const, failoverTargets: entry.failoverEnabled ? entry.failoverTargets : [],
      failoverSeconds: 60, recoverSeconds: 120, autoFailback: true,
    };
  };
  const handleImportRules = async () => {
    if (importingRulesRef.current) return;
    if (!selectedImportResource) { toast.error(translateText("请选择{0}", [ruleTransferScopeLabels[importScopeType]])); return; }
    const parsed = parseFluxRuleTransferText(importText);
    if (!parsed.ok) { toast.error(parsed.error); return; }
    const lineResults: FluxImportLineResult[] = [], executableEntries: FluxRuleTransferEntry[] = [];
    for (const item of parsed.items) {
      if (!item.ok) lineResults.push({ lineNumber: item.lineNumber, line: item.rawLine, success: false, message: item.error });
      else if (item.rule.failoverEnabled && !importTargetSupportsMultiTarget) lineResults.push({ lineNumber: item.lineNumber, line: item.rawLine, success: false, message: translateText("{0} 仅支持单个目标地址", [forwardTypeDisplayLabel(importTargetForwardType)]) });
      else executableEntries.push({ lineNumber: item.lineNumber, rawLine: item.rawLine, ...item.rule });
    }
    if (!executableEntries.length) { setImportResults(lineResults); setImportText(lineResults.map((i) => i.line).join("\n")); toast.error(translateText("没有可执行的有效规则，请根据提示修正后重试")); return; }
    importingRulesRef.current = true; setImportingRules(true); setImportResults([]);
    try {
      const orderedEntries = [...executableEntries.filter((e) => e.sourcePort > 0), ...executableEntries.filter((e) => e.sourcePort <= 0)];
      const execResults = await runQueuedRules(orderedEntries, "批量导入", (entry) => ({ operation: "create", input: buildFluxImportRulePayload(entry), conflictStrategy: "error" }), (r) => r.value);
      for (const r of execResults) {
        if (r.status === "fulfilled") {
          const port = Number(r.value?.sourcePort || r.item.sourcePort || 0);
          lineResults.push({ lineNumber: r.item.lineNumber, line: r.item.rawLine, success: true, message: port > 0 ? translateText("创建成功（端口 {0}）", [port]) : translateText("创建成功") });
        } else {
          lineResults.push({ lineNumber: r.item.lineNumber, line: r.item.rawLine, success: false, message: batchOperationErrorMessage(r.reason) });
        }
      }
      lineResults.sort((a, b) => a.lineNumber - b.lineNumber);
      setImportResults(lineResults);
      setImportText(lineResults.filter((i) => !i.success).map((i) => i.line).join("\n"));
      await invalidateRuleQueries({ traffic: true, refetchFull: needsFullRuleList });
    } catch (error: any) {
      toast.error(translateText("批量导入处理失败：{0}", [error?.message || translateText("请检查规则配置")]));
    } finally { importingRulesRef.current = false; setImportingRules(false); }
  };
  const handleCopyExportText = async () => {
    if (!exportText) { toast.error(translateText("当前选择没有可导出的规则")); return; }
    if (await copyTextToClipboard(exportText)) toast.success(translateText("已复制 {0} 条规则", [exportableRules.length]));
    else toast.error(translateText("复制失败"));
  };
  const handleDownloadExportTxt = () => {
    if (!selectedExportResource) { toast.error(translateText("请选择{0}", [ruleTransferScopeLabels[exportScopeType]])); return; }
    if (!exportText || exportableRules.length === 0) { toast.error(translateText("当前选择没有可导出的规则")); return; }
    const resourceLabel = getTransferResourceLabel(exportScopeType, selectedExportResource), date = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    try {
      downloadTextFile(`justforward-rules-${exportScopeType}-${sanitizeRuleTransferFilePart(resourceLabel)}-${date}.txt`, exportText, "text/plain;charset=utf-8");
      toast.success(translateText("已导出 {0} 条规则", [exportableRules.length]));
    } catch (error: any) { toast.error(error?.message || translateText("下载失败")); }
  };

  const getRuleOwnerName = (rule: any) => { const o = userById.get(Number(rule.userId)); return o?.name || o?.username || translateText("用户 #{0}", [rule.userId]); };
  const getForwardGroupName = (groupId: number) => { const g = forwardGroupById.get(Number(groupId)); return g?.name || `${getForwardGroupRouteLabel(g)} #${groupId}`; };
  const getRuleResourceName = (rule: any) =>
    Number(rule?.forwardGroupId || 0) > 0 ? getForwardGroupName(Number(rule.forwardGroupId))
    : Number(rule?.tunnelId || 0) > 0 ? getTunnelSelectName(tunnelById.get(Number(rule.tunnelId)) || { id: Number(rule.tunnelId) })
    : getRuleEntryHostName(rule);
  const getForwardGroupMemberLabel = (member: any) => {
    if (member.memberType === "host") return member.hostId ? getHostName(member.hostId) : translateText("主机成员");
    const tunnel = member.tunnelId ? tunnelById.get(Number(member.tunnelId)) : null;
    return tunnel ? `${tunnel.name} / ${getTunnelRouteText(tunnel, hosts)}` : member.tunnelId ? translateText("隧道 #{0}", [member.tunnelId]) : translateText("隧道成员");
  };
  const entryDomainForForwardGroup = (group: any | null | undefined) =>
    group && (isForwardChainGroup(group) || normalizeForwardGroupModeForRule(group) === "port") && group.entryGroupId
      ? String((forwardGroupById.get(Number(group.entryGroupId)) || group.entryGroup)?.domain || "").trim()
      : "";
  const getRuleEntry = (rule: any): string => getRuleEntries(rule)[0]?.value || getHostEntryAddress(getRuleEntryHost(rule));
  const getRuleEntries = (rule: any, includeIpv6 = false): EntryAddress[] => {
    const tunnel = rule.tunnelId ? tunnelById.get(Number(rule.tunnelId)) : null;
    const tunnelEntries = getTunnelEntryAddresses(tunnel, includeIpv6);
    return tunnelEntries.length > 0 ? tunnelEntries : getHostEntryAddresses(getRuleEntryHost(rule));
  };
  const getTunnelEntryHostForDisplay = (tunnel: any | null | undefined, hostId: number) => {
    const id = Number(hostId || 0);
    return (hosts || []).find((h: any) => Number(h.id) === id)
      || (Array.isArray(tunnel?.entryHosts) ? tunnel.entryHosts.find((h: any) => Number(h?.id) === id) : null)
      || (Array.isArray(tunnel?.hopHosts) ? tunnel.hopHosts.find((h: any) => Number(h?.id) === id) : null)
      || (Number(tunnel?.entryHost?.id || 0) === id ? tunnel.entryHost : null)
      || (Number(tunnel?.exitHost?.id || 0) === id ? tunnel.exitHost : null)
      || (Array.isArray(tunnel?.entryGroup?.members) ? tunnel.entryGroup.members.find((m: any) => Number(m?.host?.id || 0) === id)?.host : null);
  };
  const getTunnelEntryAddresses = (tunnel: any | null | undefined, includeIpv6 = false): EntryAddress[] => {
    if (!tunnel) return [];
    const rows: EntryAddress[] = [];
    const entryGroup = Number(tunnel?.entryGroupId || 0) > 0 ? (forwardGroupById.get(Number(tunnel.entryGroupId)) || tunnel.entryGroup) : null;
    const entryGroupDomain = String(entryGroup?.domain || "").trim();
    const entryMembers = entryGroup && normalizeForwardGroupModeForRule(entryGroup) === "entry" ? enabledHostMembers(entryGroup) : [];
    const multiEntryIds: number[] = Array.isArray(tunnel?.entryHostIds) && tunnel.entryHostIds.length > 0
      ? tunnel.entryHostIds.map(Number).filter((id: number) => Number.isInteger(id) && id > 0)
      : entryMembers.length > 0 ? entryMembers.map((m: any) => Number(m?.hostId || 0)).filter((id: number) => id > 0)
      : [Number(tunnel?.entryHostId || getTunnelHopIds(tunnel)[0] || 0)].filter((id) => id > 0);
    const withIpv6 = () => includeIpv6 ? appendRuleEntryIpv6Addresses(rows, multiEntryIds.flatMap((hid) => getHostEntryAddresses(getTunnelEntryHostForDisplay(tunnel, hid)))) : rows;
    if (entryGroupDomain) { pushUniqueEntryAddress(rows, "入口组", entryGroupDomain); return withIpv6(); }
    if (multiEntryIds.length > 1) {
      for (const hid of multiEntryIds) {
        const host = getTunnelEntryHostForDisplay(tunnel, hid);
        for (const e of getHostEntryAddresses(host)) pushUniqueEntryAddress(rows, host?.name ? `${host.name}` : e.label, e.value);
      }
      return withIpv6();
    }
    const entryHostId = multiEntryIds[0] || Number(tunnel?.entryHostId || getTunnelHopIds(tunnel)[0] || 0);
    for (const e of getHostEntryAddresses(getTunnelEntryHostForDisplay(tunnel, entryHostId))) pushUniqueEntryAddress(rows, e.label, e.value);
    return rows;
  };
  const getMemberEntryHost = (member: any | null | undefined) => {
    const hostId = Number(member?.hostId || 0);
    if (hostId > 0) return resolveRuleEntryHost(hosts, hostId, member?.host || null);
    const tunnelId = Number(member?.tunnelId || 0);
    if (tunnelId > 0) { const t = tunnelById.get(tunnelId); return resolveRuleEntryHost(hosts, Number(t?.entryHostId || 0), t?.entryHost || member?.host || null); }
    return member?.host || null;
  };
  const pushMemberEntryAddresses = (rows: EntryAddress[], member: any | null | undefined, includeIpv6 = false) => {
    const tunnelId = Number(member?.tunnelId || 0);
    if (tunnelId > 0) {
      const tunnelRows = getTunnelEntryAddresses(tunnelById.get(tunnelId), includeIpv6);
      tunnelRows.forEach((e) => pushUniqueEntryAddress(rows, e.label, e.value));
      if (tunnelRows.length > 0) return;
    }
    getHostEntryAddresses(getMemberEntryHost(member)).forEach((e) => pushUniqueEntryAddress(rows, e.label, e.value));
    pushUniqueEntryAddress(rows, "入口", member?.entryAddress);
  };
  const getForwardGroupEntryAddresses = (group: any | null | undefined, includeIpv6 = false): EntryAddress[] => {
    if (!group) return [];
    const rows: EntryAddress[] = [];
    const enabledMembers = (Array.isArray(group?.members) ? group.members : []).filter((m: any) => m?.isEnabled !== false);
    const parallel = normalizeForwardGroupModeForRule(group) === "port" && (Number(group.entryGroupId || 0) > 0 || enabledMembers.length > 1);
    const domain = String(group?.domain || (parallel ? entryDomainForForwardGroup(group) : "")).trim();
    if (domain) { pushUniqueEntryAddress(rows, getForwardGroupRouteLabel(group), domain); if (!parallel && !includeIpv6) return rows; }
    const activeMemberId = Number(group?.activeMemberId || 0);
    const members = [...enabledMembers].sort((a: any, b: any) => activeMemberId > 0 && Number(a.id) === activeMemberId ? -1 : activeMemberId > 0 && Number(b.id) === activeMemberId ? 1 : Number(a.priority || 0) - Number(b.priority || 0));
    for (const member of members) {
      const memberRows: EntryAddress[] = [];
      pushMemberEntryAddresses(memberRows, member, includeIpv6);
      if (domain && !parallel) { if (memberRows.length > 0) return appendRuleEntryIpv6Addresses(rows, memberRows); }
      else { memberRows.forEach((e) => pushUniqueEntryAddress(rows, e.label, e.value)); if (rows.length > 0 && !parallel) return rows; }
    }
    return rows;
  };
  const getForwardChainEntryAddresses = (group: any | null | undefined, includeIpv6 = false): EntryAddress[] => {
    if (!group) return [];
    const rows: EntryAddress[] = [];
    const entryGroup = isForwardChainGroup(group) && group.entryGroupId ? (forwardGroupById.get(Number(group.entryGroupId)) || group.entryGroup) : null;
    const domain = entryDomainForForwardGroup(group);
    const entryMembers = entryGroup && normalizeForwardGroupModeForRule(entryGroup) === "entry" ? enabledHostMembers(entryGroup) : [];
    const withIpv6 = () => {
      if (!includeIpv6) return rows;
      const cands: EntryAddress[] = [];
      for (const m of entryMembers.length > 0 ? entryMembers : (group.members || []).slice(0, 1)) pushMemberEntryAddresses(cands, m, true);
      return appendRuleEntryIpv6Addresses(rows, cands);
    };
    if (domain) { pushUniqueEntryAddress(rows, "入口组", domain); return withIpv6(); }
    if (entryMembers.length > 0) {
      const memberDomain = entryMembers.map((m: any) => getHostEntryAddresses(getMemberEntryHost(m)).find((e) => addressFamily(e.value) === "hostname")).find(Boolean);
      if (memberDomain) pushUniqueEntryAddress(rows, memberDomain.label, memberDomain.value);
      else pushMemberEntryAddresses(rows, entryMembers[0], includeIpv6);
      return withIpv6();
    }
    pushMemberEntryAddresses(rows, (group.members || [])[0], includeIpv6);
    return rows;
  };
  /** 复制入口 IP:端口 到剪贴板 */
  const copyEntryText = async (text: string) => {
    if (await copyTextToClipboard(text)) toast.success(translateText("已复制入口地址: {0}", [text]));
    else toast.error(translateText("复制未成功。请检查浏览器权限；HTTP 访问建议使用 HTTPS，也可手动复制。"));
  };
  const copyEntryAddress = async (rule: any, entryValue?: string) => {
    const group = rule.forwardGroupId ? forwardGroupById.get(Number(rule.forwardGroupId)) : null;
    const isChain = !!group && isForwardChainGroup(group);
    const fallback = group ? (isChain ? getForwardChainEntryAddresses(group)[0]?.value : getForwardGroupEntryAddresses(group)[0]?.value) : getRuleEntry(rule);
    const entry = String(entryValue || fallback || "").trim();
    if (!entry) {
      toast.error(!rule.forwardGroupId ? translateText("未获取到主机入口地址") : isChain ? translateText("该转发链未配置可用入口地址") : translateText("该{0}未配置可用入口地址", [getForwardGroupRouteLabel(group)]));
      return;
    }
    await copyEntryText(formatAddressWithPort(entry, rule.sourcePort));
  };

  const renderResolvedStatusDot = (visual: ReturnType<typeof resolveForwardRuleVisualStatus>) => (
    <Tooltip>
      <TooltipTrigger asChild>
        <span role="img" tabIndex={0} aria-label={visual.title} title={visual.title}
          className={cn("inline-block h-2.5 w-2.5 shrink-0 rounded-full focus:outline-none focus-visible:ring-2 focus-visible:ring-ring", RULE_VISUAL_STYLE[visual.state].dot)} />
      </TooltipTrigger>
      <TooltipContent side="top" className="max-w-72 text-xs">{visual.title}</TooltipContent>
    </Tooltip>
  );
  const renderStatusDot = (rule: any) => renderResolvedStatusDot(ruleVisualStatuses.get(Number(rule.id))?.display || resolveRuleVisualStatus(rule));
  const renderRuleTableStatus = (rule: any) => {
    const visual = isRuleSupported(rule) ? (ruleVisualStatuses.get(Number(rule.id))?.display || resolveRuleVisualStatus(rule)) : { state: "error" as const, title: unsupportedProtocolTitle };
    const style = RULE_VISUAL_STYLE[visual.state];
    const label = visual.state === "running" ? translateText("在线") : visual.state === "pending" ? translateText("检测中") : translateText("离线");
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <span tabIndex={0} aria-label={`${label} · ${visual.title}`} title={visual.title}
            className={cn("mx-auto inline-flex h-6 items-center justify-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 text-xs font-medium leading-none focus:outline-none focus-visible:ring-2 focus-visible:ring-ring", style.pill)}>
            <span aria-hidden="true" className={cn("h-2 w-2 shrink-0 rounded-full", style.tableDot)} /><span>{label}</span>
          </span>
        </TooltipTrigger>
        <TooltipContent side="top" className="max-w-72 text-xs">{visual.title}</TooltipContent>
      </Tooltip>
    );
  };

  const getRuleTransferDisplay = (rule: any, includeIpv6 = false) => {
    const group = rule.forwardGroupId ? forwardGroupById.get(Number(rule.forwardGroupId)) : null;
    const isChain = isForwardChainGroup(group), groupRouteLabel = getForwardGroupRouteLabel(group);
    const groupEntry = (isChain ? entryDomainForForwardGroup(group) : group?.domain) || group?.members?.[0]?.entryAddress || "";
    const rawEntries = rule.forwardGroupId
      ? (isChain ? getForwardChainEntryAddresses(group, includeIpv6) : getForwardGroupEntryAddresses(group, includeIpv6))
      : getRuleEntries(rule, includeIpv6);
    const entryItems = rawEntries.length > 0 ? rawEntries : [{ label: rule.forwardGroupId ? (isChain ? translateText("转发链") : groupRouteLabel) : translateText("入口"), value: rule.forwardGroupId ? groupEntry : "" }];
    const resolved = filterRuleEntryAddressesForDisplay(entryItems, includeIpv6).filter((e) => String(e.value || "").trim()).map((e) => ({ ...e, text: formatAddressWithPort(e.value, rule.sourcePort), copyable: true }));
    const entryAddresses = resolved.length > 0 ? resolved : [{ label: translateText("入口"), value: "", text: translateText("入口地址暂不可用"), copyable: false }];
    const entryAddress = resolved.map((e) => e.text).join(" / ");
    return {
      entryAddresses, entryAddress, targetAddress: formatAddressWithPort(rule.targetIp, rule.targetPort),
      entryTitle: rule.forwardGroupId ? translateText("复制{0}入口: {1}", [groupRouteLabel, entryAddress]) : translateText("复制入口地址: {0}", [entryAddress]),
      failoverCount: parseRuleFailoverTargets(rule.failoverTargets).filter((t) => t.targetIp && t.targetPort > 0).length,
      failoverEnabled: !!rule.failoverEnabled, failoverStrategy: normalizeFailoverStrategy(rule.failoverStrategy),
    };
  };

  const renderFailoverBadge = (enabled: boolean, strategy: FailoverStrategy, count: number) => enabled ? (
    <Badge variant="outline" className="h-5 shrink-0 border-amber-500/30 px-1.5 text-[11px] text-amber-600">{failoverStrategyLabels[strategy]} {count}</Badge>
  ) : null;

  const renderTransfer = (rule: any, compact = false) => {
    const { entryAddresses, targetAddress, failoverCount, failoverEnabled, failoverStrategy } = getRuleTransferDisplay(rule, effectiveRuleCardSize === "standard");
    const inlineEndpoints = effectiveRuleCardSize === "compact";
    const panelClass = inlineEndpoints ? "pearl-readout flex min-w-0 items-start gap-1.5 rounded-xl border border-border/50 px-2 py-1" : compact ? "pearl-readout rounded-xl border border-border/50 px-2 py-1.5" : "pearl-readout rounded-xl border border-border/50 px-2.5 py-2";
    const labelClass = cn("text-xs font-medium leading-4 text-muted-foreground", inlineEndpoints ? "shrink-0 whitespace-nowrap py-0.5" : "mb-1 flex items-center gap-1");
    const valueClass = cn(
      "min-w-0 font-mono font-normal",
      compact ? "text-[11px] leading-4" : "text-xs leading-5",
      inlineEndpoints ? "flex-1 truncate" : "break-all",
    );
    return (
      <div className={cn("pearl-transfer min-w-0 font-mono text-xs", inlineEndpoints ? "space-y-1.5" : "rule-standard-transfer-sections")}>
        <div className={panelClass}>
          <div className={labelClass}>{translateText("入口")}</div>
          <div className={cn("flex min-w-0 flex-col gap-1", inlineEndpoints && "flex-1")}>
            {entryAddresses.map((entry) => (
              <button key={`${entry.label}:${entry.value}`} type="button" onClick={() => entry.copyable && copyEntryAddress(rule, entry.value)} disabled={!entry.copyable}
                className={cn("group flex max-w-full min-w-0 items-start gap-1.5 rounded px-1.5 text-left transition-colors enabled:hover:bg-muted/70 disabled:cursor-default disabled:text-muted-foreground", inlineEndpoints ? "py-0.5" : "bg-muted/35 py-1")}
                title={entry.copyable ? translateText("复制入口地址: {0}", [entry.text]) : entry.text}>
                {!inlineEndpoints && entry.copyable && <span className="w-[4ch] shrink-0 text-[11px] leading-4 text-muted-foreground">{addressFamily(entry.value) === "ipv6" ? "IPv6" : "IPv4"}</span>}
                <code className={cn(valueClass, "flex-1 text-left")} title={inlineEndpoints ? entry.text : undefined}>{entry.text}</code>
                {entry.copyable && <CopyIcon className="mt-0.5 h-3 w-3 flex-shrink-0 text-muted-foreground opacity-60 group-hover:opacity-100" />}
              </button>
            ))}
          </div>
        </div>
        <div className="flex justify-center">
          <span aria-hidden="true" className="pearl-transfer-connector inline-flex h-5 w-5 items-center justify-center rounded-full border border-border/50 bg-card text-primary shadow-sm"><ArrowLineDownIcon className="h-3 w-3" /></span>
        </div>
        <div className={panelClass}>
          <div className={labelClass}>{translateText("出口")}</div>
          <div className={cn("flex min-w-0 items-start gap-1.5", inlineEndpoints && "flex-1")}>
            <code className={cn(valueClass, "flex-1 rounded px-1.5", inlineEndpoints ? "py-0.5" : "bg-muted/35 py-1")} title={targetAddress}>{targetAddress}</code>
            {renderFailoverBadge(failoverEnabled, failoverStrategy, failoverCount)}
          </div>
        </div>
      </div>
    );
  };

  const renderTableTransferEntry = (rule: any) => {
    const { entryAddresses, entryTitle } = getRuleTransferDisplay(rule);
    return (
      <div className="flex min-w-0 flex-wrap items-center justify-center gap-1 font-mono text-[11px] leading-5">
        {entryAddresses.map((entry) => (
          <button key={`${entry.label}:${entry.value}`} type="button" onClick={() => entry.copyable && copyEntryAddress(rule, entry.value)} disabled={!entry.copyable}
            className="group inline-flex max-w-full min-w-0 items-center gap-1 rounded border border-border/40 bg-muted/30 px-1.5 py-0.5 text-left transition-colors enabled:hover:bg-muted/70 disabled:cursor-default disabled:text-muted-foreground"
            title={entry.copyable ? `${entryTitle}${entryAddresses.length > 1 ? ` (${translateText(entry.label)})` : ""}` : entry.text}>
            {entryAddresses.length > 1 && <span className="shrink-0 text-[11px] text-muted-foreground">{translateText(entry.label)}</span>}
            <code className="min-w-0 truncate">{entry.text}</code>
            {entry.copyable && <CopyIcon className="h-3 w-3 shrink-0 text-muted-foreground opacity-60 group-hover:opacity-100" />}
          </button>
        ))}
      </div>
    );
  };

  const renderTableTransferExit = (rule: any) => {
    const { targetAddress, failoverCount, failoverEnabled, failoverStrategy } = getRuleTransferDisplay(rule);
    return (
      <div className="flex min-w-0 items-center justify-center gap-1.5 font-mono text-[11px] leading-5">
        <code className="min-w-0 truncate rounded border border-border/40 bg-muted/30 px-1.5 py-0.5" title={targetAddress}>{targetAddress}</code>
        {renderFailoverBadge(failoverEnabled, failoverStrategy, failoverCount)}
      </div>
    );
  };

  const forwardToolBadgeClass = (ft: unknown) => {
    const t = String(ft || "");
    return t === "iptables" || t === "nftables" ? "border-primary/25 bg-primary/5 text-primary" : t === "socat" ? "border-chart-5/25 bg-chart-5/5 text-chart-5" : t === "gost" ? "border-chart-4/25 bg-chart-4/5 text-chart-4" : "border-chart-3/25 bg-chart-3/5 text-chart-3";
  };
  const renderForwardToolBadge = (rule: any, group?: any | null) => {
    const ft = group ? getForwardGroupRuleForwardType(group, rule.forwardType) : normalizeRuleForwardType(rule.forwardType);
    const label = forwardTypeDisplayLabel(ft);
    const Icon = ft === "iptables" || ft === "nftables" ? ShieldIcon : ft === "socat" ? ArrowsLeftRightIcon : ft === "gost" ? GraphIcon : LightningIcon;
    return (
      <Badge variant="outline" className={`h-5 min-w-0 w-fit whitespace-nowrap px-1.5 text-[11px] [&>svg]:shrink-0 ${forwardToolBadgeClass(ft)}`} title={translateText("转发工具：{0}", [label])}>
        <Icon className="h-3 w-3" /><span className="truncate">{label}</span>
      </Badge>
    );
  };
  const getRuleKernelForwardWarning = (rule: any) => buildKernelForwardWarning({
    rule, host: getRuleEntryHost(rule), group: rule.forwardGroupId ? forwardGroupById.get(Number(rule.forwardGroupId)) : null, hosts: hosts || [], hostById, forwardGroupById,
  });
  const renderKernelForwardWarningBadge = (warning: string | null) => warning ? (
    <Badge variant="outline" className="h-5 w-fit border-amber-500/35 bg-amber-500/10 px-1.5 text-[11px] text-amber-700 dark:text-amber-300" title={warning}>
      <WarningCircleIcon className="h-3 w-3" />{translateText("跨 IPv4/IPv6 风险")}
    </Badge>
  ) : null;
  const renderRouteBadge = (rule: any, compactRow = false, badgesOnly = false) => {
    const tunnel = isTunnelForwardRule(rule) ? tunnelById.get(Number(rule.tunnelId)) : null;
    const group = rule.forwardGroupId ? forwardGroupById.get(Number(rule.forwardGroupId)) : null;
    const groupRouteLabel = getForwardGroupRouteLabel(group);
    const warningBadge = renderKernelForwardWarningBadge(getRuleKernelForwardWarning(rule));
    const routeLabel = rule.forwardGroupId ? groupRouteLabel : tunnel ? getTunnelDisplay(tunnel).badgeLabel : forwardTypeDisplayLabel(rule.forwardType);
    const RouteIcon = rule.forwardGroupId ? (normalizeForwardGroupModeForRule(group) === "port" ? ArrowsLeftRightIcon : StackIcon)
      : tunnel || rule.forwardType === "gost" ? GraphIcon
      : rule.forwardType === "iptables" || rule.forwardType === "nftables" ? ShieldIcon
      : rule.forwardType === "socat" ? ArrowsLeftRightIcon : LightningIcon;
    const badgeColor = rule.forwardGroupId ? "border-emerald-500/30 text-emerald-600"
      : rule.forwardType === "iptables" || rule.forwardType === "nftables" ? "border-primary/30 text-primary"
      : rule.forwardType === "socat" ? "border-chart-5/30 text-chart-5"
      : rule.forwardType === "gost" ? "border-chart-4/30 text-chart-4" : "border-chart-3/30 text-chart-3";
    const badge = <Badge variant="outline" title={routeLabel} className={`h-5 min-w-0 w-fit whitespace-nowrap px-1.5 text-[11px] ${badgeColor}`}><RouteIcon className="h-3 w-3 shrink-0" /><span className="truncate">{routeLabel}</span></Badge>;
    if (badgesOnly) return <>{badge}{!!rule.forwardGroupId && renderForwardToolBadge(rule, group)}</>;
    if (rule.forwardGroupId || !tunnel) {
      if (!rule.forwardGroupId && !warningBadge) return badge;
      return <div className={`flex min-w-0 items-center gap-1 ${compactRow ? "justify-center overflow-hidden" : "flex-wrap"}`}>{badge}{!!rule.forwardGroupId && renderForwardToolBadge(rule, group)}{warningBadge}</div>;
    }
    return compactRow
      ? <div className="flex min-w-0 items-center justify-center gap-1.5 overflow-hidden">{badge}<div className="min-w-0 text-muted-foreground">{renderTunnelRoute(tunnel, false)}</div>{warningBadge}</div>
      : <div className="flex min-w-0 flex-col gap-1">{badge}<div className="min-w-0 text-muted-foreground">{renderTunnelRoute(tunnel, true)}</div></div>;
  };
  const renderRuleCardMetadata = (rule: any) => {
    const tunnel = !rule.forwardGroupId && isTunnelForwardRule(rule) ? tunnelById.get(Number(rule.tunnelId)) : null;
    return <RuleCardMetadata routeBadges={renderRouteBadge(rule, false, true)} protocol={formatForwardRuleProtocol(rule.protocol)} path={tunnel ? renderTunnelRoute(tunnel, false) : null}
      warning={<>{renderKernelForwardWarningBadge(getRuleKernelForwardWarning(rule))}{!isRuleSupported(rule) && <Badge variant="outline" className="h-5 border-destructive/30 px-1.5 text-[11px] text-destructive">{protocolUnsupportedLabel(getRuleProtocolKey(rule))}{translateText(" 不支持")}</Badge>}</>} />;
  };
  const renderUnsupportedHint = (children: ReactNode, title = unsupportedProtocolTitle) => (
    <TooltipProvider><Tooltip><TooltipTrigger asChild>{children}</TooltipTrigger><TooltipContent>{title}</TooltipContent></Tooltip></TooltipProvider>
  );
  const renderTrafficBytesValue = (t: { bytesIn?: number | null; bytesOut?: number | null } | undefined, direction: "in" | "out") => {
    const value = direction === "in" ? Number(t?.bytesIn || 0) : Number(t?.bytesOut || 0);
    if (!t || value <= 0) return <span className="text-xs text-muted-foreground">—</span>;
    const Icon = direction === "in" ? ArrowLineDownIcon : ArrowLineUpIcon;
    return <span className={`inline-flex items-center justify-center gap-1 whitespace-nowrap text-xs tabular-nums ${direction === "in" ? "text-chart-2" : "text-chart-4"}`}><Icon className="h-3 w-3 shrink-0" /> {formatBytes(value)}</span>;
  };
  const renderRuleDailyTrafficValue = (rule: any, direction: "in" | "out") => renderTrafficBytesValue(dailyTrafficByRule.get(rule.id), direction);
  const renderMobileRuleTotalTraffic = (rule: any) => {
    const t = totalTrafficByRule.get(rule.id), total = Number(t?.bytesIn || 0) + Number(t?.bytesOut || 0);
    if (!t || total <= 0) return <span className="text-xs text-muted-foreground">—</span>;
    return <span className="flex items-center gap-1 whitespace-nowrap text-xs font-medium tabular-nums text-foreground" title={translateText("累计入向 {0} / 出向 {1}", [formatBytes(Number(t.bytesIn || 0)), formatBytes(Number(t.bytesOut || 0))])}><ArrowsLeftRightIcon className="h-3 w-3 shrink-0 text-muted-foreground" />{formatBytes(total)}</span>;
  };
  const renderRuleTotalTraffic = (rule: any) => {
    const t = totalTrafficByRule.get(rule.id);
    if (!t) return <span className="text-xs text-muted-foreground">{translateText("累计 —")}</span>;
    return <span className="inline-flex items-center justify-center gap-1 whitespace-nowrap text-xs font-medium tabular-nums text-foreground" title={translateText("累计入向 {0} / 出向 {1}", [formatBytes(t.bytesIn), formatBytes(t.bytesOut)])}><ArrowsLeftRightIcon className="h-3 w-3 shrink-0 text-muted-foreground" />{translateText("累计 ")}{formatBytes(Number(t.bytesIn || 0) + Number(t.bytesOut || 0))}</span>;
  };
  const renderTableRuleTotalTraffic = (rule: any) => <div className="flex min-w-0 items-center justify-center whitespace-nowrap text-xs">{renderRuleTotalTraffic(rule)}</div>;
  const renderLatestLatency = (rule: any) => {
    const t = stableProbeByRule.get(Number(rule.id));
    if (!t?.latestLatencyAt) return <span className="whitespace-nowrap text-xs text-muted-foreground">{translateText("未测试")}</span>;
    if (t.latestLatencyIsTimeout) return <LatencyRating isTimeout timeoutText={translateText("超时")} className="whitespace-nowrap" />;
    return typeof t.latestLatencyMs === "number" && Number.isFinite(t.latestLatencyMs)
      ? <LatencyRating latencyMs={t.latestLatencyMs} className="whitespace-nowrap" />
      : <span className="whitespace-nowrap text-xs text-muted-foreground">{translateText("未测试")}</span>;
  };

  const renderRuleActions = (rule: any, centered = false) => {
    const justifyClass = centered ? "justify-center" : "justify-end", supported = isRuleSupported(rule);
    const openLatencyDetail = () => setTrafficDetailRule({ id: rule.id, name: rule.name, isForwardChain: getRuleCategory(rule, forwardGroupById) === "chain" });
    const iconBtn = (key: string, title: string, onClick: () => void, icon: ReactNode, extra?: { className?: string; disabled?: boolean; aria?: boolean }) => (
      <Button key={key} variant="ghost" size="icon" className={cn("h-8 w-8", extra?.className)} onClick={onClick} disabled={extra?.disabled} title={title} aria-label={extra?.aria ? title : undefined}>{icon}</Button>
    );
    if (user?.role !== "admin" && isAdminManagedRule(rule)) {
      return (
        <div className={cn("flex items-center gap-1", justifyClass)}>
          <span className="text-[11px] text-muted-foreground">{translateText("仅可查看")}</span>
          {iconBtn("detail", translateText("查看链路延迟历史"), openLatencyDetail, <PulseIcon className="h-3.5 w-3.5" />, { aria: true })}
          {supported && iconBtn("test", translateText("检测链路延迟"), () => setSelfTestRule({ id: rule.id, name: rule.name }), <StethoscopeIcon className="h-3.5 w-3.5" />, { aria: true })}
        </div>
      );
    }
    if (!supported) {
      return (
        <div className={cn("flex items-center gap-1 whitespace-nowrap", justifyClass)}>
          {iconBtn("edit", translateText("编辑并切换到可用转发资源"), () => openEdit(rule), <PencilSimpleIcon className="h-3.5 w-3.5" />)}
          {iconBtn("del", translateText("删除规则"), () => setDeleteRule(rule), <TrashIcon className="h-3.5 w-3.5" />, { className: "text-destructive hover:text-destructive" })}
        </div>
      );
    }
    const resettingThis = resetTrafficMutation.isPending && resetTrafficTarget?.scope === "rule" && Number(resetTrafficTarget.rule?.id) === Number(rule.id);
    return (
      <div className={cn("flex items-center gap-1 whitespace-nowrap", justifyClass)}>
        {iconBtn("detail", translateText("查看链路延迟历史"), openLatencyDetail, <PulseIcon className="h-3.5 w-3.5" />, { aria: true })}
        {iconBtn("test", translateText("检测链路延迟"), () => setSelfTestRule({ id: rule.id, name: rule.name }), <StethoscopeIcon className="h-3.5 w-3.5" />, { aria: true })}
        {iconBtn("reset", resetTrafficMutation.isPending ? translateText("正在重置统计数据") : translateText("重置规则数据"), () => setResetTrafficTarget({ scope: "rule", rule }), resettingThis ? <SpinnerGapIcon className="h-3.5 w-3.5 animate-spin" /> : <ArrowCounterClockwiseIcon className="h-3.5 w-3.5" />, { disabled: resetTrafficMutation.isPending })}
        {iconBtn("edit", translateText("编辑规则"), () => openEdit(rule), <PencilSimpleIcon className="h-3.5 w-3.5" />, { aria: true })}
        {iconBtn("del", translateText("删除规则"), () => setDeleteRule(rule), <TrashIcon className="h-3.5 w-3.5" />, { className: "text-destructive hover:text-destructive", aria: true })}
      </div>
    );
  };

  const handleDisplayModeChange = (nextMode: RuleDisplayMode) => {
    if (nextMode === "table") { setViewMode("table"); storeRuleViewMode("table"); return; }
    setViewMode("card"); storeRuleViewMode("card"); setRuleCardSize(nextMode); storeRuleCardSize(nextMode);
  };
  const displayMode: RuleDisplayMode = effectiveViewMode === "table" ? effectiveViewMode : effectiveRuleCardSize;
  const handleRuleCategoryChange = (value: string) => {
    const next = (value === "local" || value === "tunnel" ? value : "all") as RuleCategory;
    setRuleCategory(next);
    const selected = parseRuleResourceFilter(filterResource);
    if (next === "all" && selected.type) { setFilterResource("all"); storeString(filterResourceStorageKey, "all"); }
    else if (next !== "all" && selected.type !== next) { setFilterResource(next); storeString(filterResourceStorageKey, next); setRuleResourceMenuType(next); }
  };
  const handleFilterUserChange = (value: string) => {
    setCopyRuleIds([]); setSelectedRuleIds([]); setShowCopyDialog(false); setShowDialog(false); resetForm(); setResetTrafficTarget(null); setFilterUser(value);
  };
  const handleFilterResourceChange = (value: string) => {
    const next = normalizeRuleResourceFilter(value), parsed = parseRuleResourceFilter(next);
    setFilterResource(next); storeString(filterResourceStorageKey, next);
    if (parsed.type) { setRuleResourceMenuType(parsed.type); setRuleCategory(parsed.type); } else setRuleCategory("all");
    setRuleResourceMenuOpen(false);
  };
  const clearRuleFilters = () => { setRuleSearchQuery(""); setRuleCategory("all"); handleFilterResourceChange("all"); if (user?.role === "admin") setFilterUser("self"); };
  const handleRulePageSizeChange = (value: string) => { const n = Number(value) as RulePageSize; if (RULE_PAGE_SIZE_OPTIONS.includes(n)) { setRulePageSize(n); storeRulePageSize(n); } };
  const toggleRuleGroupCollapsed = (type: RuleGroupType) => setRuleGroupCollapsed((prev) => { const next = { ...prev, [type]: !prev[type] }; storeRuleGroupCollapsed(next); return next; });

  const groupedRuleCardGridClass = effectiveRuleCardSize === "compact" ? "standard-card-grid-compact rule-card-grid-static rule-card-grid-static-compact gap-3" : "standard-card-grid rule-card-grid-static rule-card-grid-static-standard gap-4";
  const sortableRuleCardGridClass = effectiveRuleCardSize === "compact" ? "standard-card-grid-compact gap-3" : "standard-card-grid gap-4";
  const groupedRuleMobileGridClass = effectiveRuleCardSize === "compact" ? "grid rule-card-grid-static rule-card-grid-static-compact gap-2" : "grid rule-card-grid-static rule-card-grid-static-standard gap-3";
  const sortableRuleMobileGridClass = effectiveRuleCardSize === "compact" ? "grid gap-2" : "grid gap-3";
  const ruleContentTransitionKey = `${ruleCategory}-${effectiveViewMode === "card" ? "card" : displayMode}`;

  function renderRuleGroupIcon(type: RuleGroupType, className = "h-4 w-4") {
    if (type === "chain") return <GitBranchIcon className={`${className} text-amber-600`} />;
    if (type === "group") return <StackIcon className={`${className} text-emerald-600`} />;
    if (type === "tunnel") return <GraphIcon className={`${className} text-chart-4`} />;
    return <ArrowsLeftRightIcon className={`${className} text-primary`} />;
  }
  const renderRuleGroupHeader = (group: { type: RuleGroupType; label: string; rules: any[] }, compact = false) => {
    const collapsed = !!ruleGroupCollapsed[group.type];
    return (
      <button type="button" aria-expanded={!collapsed} onClick={() => toggleRuleGroupCollapsed(group.type)}
        className="flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-2 text-left transition-colors hover:bg-muted/45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
        <CaretRightIcon className={`h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-200 ${collapsed ? "" : "rotate-90"}`} />
        {renderRuleGroupIcon(group.type, compact ? "h-3.5 w-3.5" : "h-4 w-4")}
        <span className="truncate text-sm font-semibold">{group.label}</span>
        <Badge variant="secondary" className="h-5 shrink-0 px-1.5 text-[11px]">{group.rules.length}</Badge>
        {!compact && <span className="min-w-0 truncate text-xs text-muted-foreground">{ruleTypeDescriptions[group.type]}</span>}
      </button>
    );
  };
  const renderRuleTableCell = (rule: any, column: RuleTableColumnId) => {
    switch (column) {
      case "status": return <div className="flex justify-center">{renderRuleTableStatus(rule)}</div>;
      case "name": {
        const warning = [!isRuleSupported(rule) && `${protocolUnsupportedLabel(getRuleProtocolKey(rule))}${translateText(" 当前不支持")}`, rule.protocolBlockReason || (rule.resourceAccessAllowed === false && revokedResourceTitle)].filter(Boolean).join(" · ");
        return <><span className="block truncate font-medium" title={rule.name}>{rule.name}</span>{warning && <span className="mt-1 block truncate text-[11px] leading-4 text-destructive" title={warning}>{warning}</span>}</>;
      }
      case "owner": return <span className="block truncate text-sm text-muted-foreground" title={getRuleOwnerName(rule)}>{getRuleOwnerName(rule)}</span>;
      case "resource": return <span className="block truncate text-sm text-muted-foreground" title={getRuleResourceName(rule)}>{getRuleResourceName(rule)}</span>;
      case "entry": return renderTableTransferEntry(rule);
      case "exit": return renderTableTransferExit(rule);
      case "route": return renderRouteBadge(rule, true);
      case "protocol": return <Badge variant="secondary" className="max-w-full truncate whitespace-nowrap text-[11px]" title={formatForwardRuleProtocol(rule.protocol)}>{formatForwardRuleProtocol(rule.protocol)}</Badge>;
      case "total": return renderTableRuleTotalTraffic(rule);
      case "quota": return isAdminManagedRule(rule) ? <RuleUsageSummary rule={rule} totals={totalTrafficByRule.get(rule.id)} compact /> : <span className="text-muted-foreground">—</span>;
      case "daily": return <div className="mx-auto inline-flex min-w-0 flex-col items-center gap-0.5 whitespace-nowrap text-xs leading-4">{renderRuleDailyTrafficValue(rule, "in")}{renderRuleDailyTrafficValue(rule, "out")}</div>;
      case "latency": return <div className="flex min-w-0 items-center justify-center whitespace-nowrap text-xs">{renderLatestLatency(rule)}</div>;
      case "enabled": return <div className="flex justify-center">{renderRuleEnabledSwitch(rule)}</div>;
      case "actions": return renderRuleActions(rule, true);
    }
  };
  const isRuleCheckboxDisabled = (selectable: boolean, isSelected: boolean) =>
    !selectable || inlineBatchWorking || selectingAllFiltered || copyActionPending || (!isSelected && selectedRuleIds.length >= MAX_RULE_BATCH_SELECTION);
  const renderRuleTableRow = (rule: any, sortable?: RuleSortableRenderState) => {
    const supported = isRuleSupported(rule), ruleId = Number(rule.id), isSelected = selectedRuleIdSet.has(ruleId), selectable = canSelectRule(rule);
    return (
      <TableRow key={rule.id} data-state={isSelected ? "selected" : undefined} {...(sortable?.itemProps || {})}
        className={cn("group/sortable h-16", !supported && "opacity-70", sortable?.isDragging && "opacity-55", sortable?.isDropTarget && "bg-primary/5")}
        title={!supported ? unsupportedProtocolTitle : undefined}>
        <TableCell className="w-[44px] px-2 py-2">
          {sortable && <SortableDragHandle dragHandleProps={sortable.handleProps} visible={sortable.isDragging} busy={ruleReorderPending} className="mx-auto" />}
        </TableCell>
        <TableCell className="w-[36px] px-1.5 py-2 text-center [&:has([role=checkbox])]:pr-1.5">
          <div className="flex items-center justify-center" onClick={(e) => e.stopPropagation()}>
            <Checkbox aria-label={rule.name} className="after:-inset-1.5" checked={isSelected} disabled={isRuleCheckboxDisabled(selectable, isSelected)} onCheckedChange={(c) => toggleSelectedRule(ruleId, Boolean(c))} />
          </div>
        </TableCell>
        {effectiveRuleColumns.map(column => <TableCell key={column.id} className="overflow-hidden px-3 py-2 text-center">{renderRuleTableCell(rule, column.id)}</TableCell>)}
      </TableRow>
    );
  };
  const renderRuleCardHeader = (rule: any, isCompact: boolean, supported: boolean, isSelected: boolean, selectable: boolean, sortable?: RuleSortableRenderState, blockMsg?: string) => (
    <div className={cn("flex min-w-0 items-start justify-between", isCompact ? "gap-2" : "gap-3")}>
      <div className="flex min-w-0 flex-1 items-start gap-2">
        <div className={cn("flex shrink-0 items-center", isCompact ? "mt-1" : "mt-1.5")} onClick={(e) => e.stopPropagation()}>
          <Checkbox aria-label={rule.name} className="after:-inset-1.5" checked={isSelected} disabled={isRuleCheckboxDisabled(selectable, isSelected)} onCheckedChange={(c) => toggleSelectedRule(Number(rule.id), Boolean(c))} />
        </div>
        <div className={cn("flex shrink-0 items-center justify-center", isCompact ? "mt-1.5 h-3.5 w-3.5" : "mt-2 h-4 w-4")}>
          {supported ? renderStatusDot(rule) : <span className="h-2.5 w-2.5 rounded-full bg-destructive/60" />}
        </div>
        <div className="min-w-0">
          <div className={cn("truncate font-medium", isCompact && "text-sm")}>{rule.name}</div>
          {!isCompact && user?.role === "admin" && <div className="mt-1 text-xs text-muted-foreground">{translateText("用户: ")}{getRuleOwnerName(rule)}</div>}
          <div className={cn("text-muted-foreground", isCompact ? "mt-0.5 truncate text-[11px]" : "mt-1 text-xs")}>{getRuleResourceName(rule)}</div>
          {!isCompact && !supported && <div className="mt-1 text-[11px] text-destructive">{protocolUnsupportedLabel(getRuleProtocolKey(rule))}{translateText(" 当前不支持")}</div>}
          {!isCompact && blockMsg && <div className="mt-1 text-[11px] leading-4 text-destructive">{blockMsg}</div>}
        </div>
      </div>
      <RuleCardControls dragHandle={sortable && <SortableDragHandle dragHandleProps={sortable.handleProps} visible={sortable.isDragging} busy={ruleReorderPending} className="h-6 w-6 bg-card/70" />}>
        {renderRuleEnabledSwitch(rule)}
      </RuleCardControls>
    </div>
  );
  const renderRuleCard = (rule: any, sortable?: RuleSortableRenderState) => {
    const supported = isRuleSupported(rule), isSelected = selectedRuleIdSet.has(Number(rule.id)), selectable = canSelectRule(rule);
    const blockMsg = rule.protocolBlockReason || (rule.resourceAccessAllowed === false ? revokedResourceTitle : "");
    const cardBaseClass = cn("group/sortable relative action-card bg-kumo-base", !supported && "opacity-70", isSelected && "border-primary/50 ring-1 ring-primary/30", sortable?.isDragging && "opacity-55 ring-1 ring-primary/35", sortable?.isDropTarget && "ring-1 ring-primary/45");
    if (effectiveRuleCardSize === "compact") {
      return (
        <Card key={rule.id} disableEnterAnimation interactive={supported && !sortable?.isDragging} {...(sortable?.itemProps || {})} className={cn(cardBaseClass, "border-border transition-[box-shadow,opacity]")} title={!supported ? unsupportedProtocolTitle : undefined}>
          <CardContent className="action-card-content space-y-2.5 p-3">
            {renderRuleCardHeader(rule, true, supported, isSelected, selectable, sortable)}
            <div className="min-w-0">{renderTransfer(rule, true)}</div>
            {renderRuleCardMetadata(rule)}
            {blockMsg && <div className="line-clamp-2 text-[11px] leading-4 text-destructive">{blockMsg}</div>}
            <div className="grid grid-cols-[minmax(0,1fr)_auto] items-end gap-2 border-t border-border/40 pt-1.5 text-xs">
              <div className="min-w-0">
                <div className="mb-0.5 flex h-4 items-center gap-1 text-[11px] text-muted-foreground">{translateText("累计流量")}<RuleUsageSummary rule={rule} totals={totalTrafficByRule.get(rule.id)} iconOnly /></div>
                {renderMobileRuleTotalTraffic(rule)}
              </div>
              <div className="min-w-0 text-right">
                <div className="mb-0.5 text-[11px] text-muted-foreground">24H</div>
                <div className="flex flex-wrap justify-end gap-x-2 gap-y-0.5">{renderRuleDailyTrafficValue(rule, "in")}{renderRuleDailyTrafficValue(rule, "out")}</div>
              </div>
            </div>
            <div className="action-card-footer flex justify-end border-t border-border/40 pt-1.5">{renderRuleActions(rule)}</div>
          </CardContent>
        </Card>
      );
    }
    return (
      <Card key={rule.id} disableEnterAnimation interactive={supported && !sortable?.isDragging} {...(sortable?.itemProps || {})} className={cn(cardBaseClass, "rule-standard-card border-kumo-hairline transition-[border-color,box-shadow,opacity]")} title={!supported ? unsupportedProtocolTitle : undefined}>
        <CardContent className="action-card-content rule-standard-card-content p-4">
          {renderRuleCardHeader(rule, false, supported, isSelected, selectable, sortable, blockMsg)}
          <div className="rule-standard-card-transfer min-w-0">{renderTransfer(rule, true)}</div>
          {renderRuleCardMetadata(rule)}
          <div className="pearl-readout grid grid-cols-2 gap-x-3 gap-y-2 rounded-lg border border-kumo-hairline bg-kumo-recessed p-3 text-xs">
            <div className="min-w-0"><div className="mb-1 text-muted-foreground">{translateText("24H 入向")}</div>{renderRuleDailyTrafficValue(rule, "in")}</div>
            <div className="min-w-0"><div className="mb-1 text-muted-foreground">{translateText("24H 出向")}</div>{renderRuleDailyTrafficValue(rule, "out")}</div>
            <div className="min-w-0">
              <div className="mb-1 flex h-4 items-center gap-1 text-muted-foreground">{translateText("累计流量")}<RuleUsageSummary rule={rule} totals={totalTrafficByRule.get(rule.id)} iconOnly /></div>
              {renderMobileRuleTotalTraffic(rule)}
            </div>
            <div className="min-w-0"><div className="mb-1 text-muted-foreground">{translateText("链路延迟")}</div>{renderLatestLatency(rule)}</div>
          </div>
          <div className="action-card-footer flex justify-end border-t border-kumo-hairline pt-2.5">{renderRuleActions(rule)}</div>
        </CardContent>
      </Card>
    );
  };
  const renderCardCollection = (mobile: boolean) => (
    <RuleCardModeTransition mode={effectiveRuleCardSize} className={mobile ? "sm:hidden" : undefined}>
      {shouldGroupRuleCards ? (
        <AutoAnimateContainer layout={mobile ? false : undefined} className={mobile ? groupedRuleMobileGridClass : "space-y-5"}>
          {desktopRuleGroups.map((group) => (
            <section key={group.type} className="space-y-2">
              {renderRuleGroupHeader(group)}
              <RuleGroupItems open={!ruleGroupCollapsed[group.type]} className={mobile ? groupedRuleMobileGridClass : groupedRuleCardGridClass}>
                {group.rules.map((rule: any) => renderRuleCard(rule))}
              </RuleGroupItems>
            </section>
          ))}
        </AutoAnimateContainer>
      ) : (
        <SortableReorderContext sortable={ruleSortable} ids={pagedRules.map((r: any) => Number(r.id))} strategy={mobile ? "vertical" : "rect"} restrictToList={mobile}>
          <div className={mobile ? sortableRuleMobileGridClass : sortableRuleCardGridClass}>
            {pagedRules.map((rule: any) => <SortableItem key={rule.id} id={Number(rule.id)} disabled={ruleSortable.disabled}>{(s) => renderRuleCard(rule, ruleSortingEnabled ? s : undefined)}</SortableItem>)}
          </div>
        </SortableReorderContext>
      )}
    </RuleCardModeTransition>
  );
  const renderGroupMemberChips = (members: any[], chipClassName: string) => (
    <>
      {members.slice(0, 4).map((m: any, i: number) => <span key={m.id} className={chipClassName}>{i + 1}. {getForwardGroupMemberLabel(m)}</span>)}
      {members.length > 4 && <span>+{members.length - 4}</span>}
    </>
  );
  const renderConflictStrategySelect = (disabled: boolean, hint?: string) => (
    <div className="space-y-2">
      <Label>{translateText("端口冲突处理")}</Label>
      <Select value={copyConflictStrategy} onValueChange={(v) => setCopyConflictStrategy(v as any)} disabled={disabled}>
        <SelectTrigger className="h-9 text-xs"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="skip">{translateText("跳过冲突规则")}</SelectItem>
          <SelectItem value="auto">{translateText("自动分配新端口")}</SelectItem>
          <SelectItem value="error">{translateText("遇到冲突时报错")}</SelectItem>
        </SelectContent>
      </Select>
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );

  const renderScopeResourceFields = (opts: {
    scope: RuleTransferScopeType; onScopeChange: (next: RuleTransferScopeType) => void;
    resourceId: string; onResourceChange: (id: string) => void; resources: any[]; disabled?: boolean; showCounts?: boolean;
  }) => (
    <div className="grid gap-3 sm:grid-cols-[minmax(0,10rem)_minmax(0,1fr)]">
      <div className="space-y-2">
        <Label>{translateText("类型")}</Label>
        <Select value={opts.scope} disabled={opts.disabled} onValueChange={(v) => opts.onScopeChange(v as RuleTransferScopeType)}>
          <SelectTrigger><SelectValue /></SelectTrigger>
          <SelectContent>{ruleTransferScopeOptions.map((o) => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}</SelectContent>
        </Select>
      </div>
      <div className="space-y-2">
        <Label>{ruleTransferScopeLabels[opts.scope]}</Label>
        <Select value={opts.resourceId || undefined} disabled={opts.disabled || opts.resources.length === 0} onValueChange={opts.onResourceChange}>
          <SelectTrigger><SelectValue placeholder={translateText("请选择{0}", [ruleTransferScopeLabels[opts.scope]])} /></SelectTrigger>
          <SelectContent>
            {opts.resources.map((r: any) => {
              const label = getTransferResourceLabel(opts.scope, r);
              return <SelectItem key={r.id} value={String(r.id)} textValue={label}>{opts.showCounts ? `${label} (${getRulesForTransferScope(opts.scope, String(r.id)).length})` : label}</SelectItem>;
            })}
          </SelectContent>
        </Select>
      </div>
    </div>
  );

  const renderTrafficSummaryCard = (title: string, totalNode: ReactNode, dailyNode: ReactNode, icon: ReactNode) => (
    <Card hoverable disableEnterAnimation className="border-kumo-hairline bg-kumo-base">
      <CardContent className="relative flex min-w-0 items-center justify-between p-3 sm:gap-3 sm:p-4">
        <div className="w-full min-w-0 sm:flex-1">
          <p className="rule-traffic-title text-xs leading-relaxed text-muted-foreground">{title}</p>
          <div className="mt-1 grid min-w-0 gap-0.5 sm:mt-0.5 sm:flex sm:flex-wrap sm:items-baseline sm:gap-x-2 sm:gap-y-1">
            <div className="rule-traffic-total flex min-w-0 flex-wrap items-baseline gap-x-1 gap-y-0.5">
              <span className="shrink-0 whitespace-nowrap text-[11px] text-muted-foreground"><span className="sm:hidden">{translateText("总")}</span><span className="hidden sm:inline">{translateText("累计")}</span></span>
              {totalNode}
            </div>
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-1 gap-y-0.5">
              <span className="shrink-0 whitespace-nowrap text-[11px] text-muted-foreground">24H</span>
              {dailyNode}
            </div>
          </div>
        </div>
        {icon}
      </CardContent>
    </Card>
  );
  const currentFilterResourceLabel = (() => {
    const selected = parseRuleResourceFilter(filterResource);
    if (!selected.type) return translateText("所有链路");
    if (!selected.id) return translateText("全部{0}", [ruleTransferScopeLabels[selected.type]]);
    const resource = getRuleFilterResources(selected.type).find((item: any) => Number(item.id) === selected.id);
    return resource?.name || `${ruleTransferScopeLabels[selected.type]} #${selected.id}`;
  })();
  const formGroupsForCurrentMode = availableGroupsForMode(form.routeMode);

  return (
    <div className="space-y-6">
      <div className="pearl-page-header flex flex-col justify-between gap-3 sm:flex-row sm:items-start">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold sm:text-2xl">{translateText("转发规则")}</h1>
          <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1.5">
              <LightningIcon className="h-3.5 w-3.5 text-chart-2" />
              <AnimatedStatValue value={translateText("{0} / {1} 已启用", [activeCount, filteredRuleTotal])} loading={rulesHeaderLoading} cacheKey={`rules.header.active.${trafficTotalsCacheScope}`} fallbackValue={translateText("0 / 0 已启用")} />
            </span>
          </div>
        </div>
        <div className="responsive-actions pearl-toolbar grid min-w-0 w-full grid-cols-2 gap-2 sm:flex sm:w-auto sm:flex-wrap sm:items-center sm:justify-end">
          <HostViewSelect className="hidden md:inline-flex" value={displayMode === "table" ? "table" : "card"} onChange={(m) => handleDisplayModeChange(m === "table" ? "table" : "standard")} />
          <Button variant="outline" onClick={() => setResetTrafficTarget({ scope: "all" })} className="gap-2" disabled={ruleScopeTotal === 0 || resetTrafficMutation.isPending}>
            {resetTrafficMutation.isPending && resetTrafficTarget?.scope === "all" ? <SpinnerGapIcon className="h-4 w-4 animate-spin" /> : <ArrowCounterClockwiseIcon className="h-4 w-4" />}{translateText("重置数据")}
          </Button>
          <Button variant="outline" onClick={openImportDialog} className="gap-2" disabled={!canAdd || !canCreateRule} title={!canAdd ? translateText("需要管理员授权后才能添加规则") : !canCreateRule ? translateText("暂无可用转发资源") : undefined}>
            <UploadSimpleIcon className="h-4 w-4" />{translateText("导入")}
          </Button>
          <Button variant="outline" onClick={openExportDialog} className="gap-2" disabled={transferSourceRules.length === 0 && ruleScopeTotal === 0} title={transferSourceRules.length === 0 && ruleScopeTotal === 0 ? translateText("暂无可导出的转发规则") : undefined}>
            <DownloadSimpleIcon className="h-4 w-4" />{translateText("导出")}
          </Button>
          <Button variant="outline" onClick={openCopyDialog} className="gap-2" disabled={!canOpenBatchManage} title={!canOpenBatchManage ? translateText("暂无可批量管理的规则") : undefined}>
            <ClipboardTextIcon className="h-4 w-4" />{translateText("批量管理")}
          </Button>
          {rulePermissionLoading ? (
            <Button disabled className="gap-2"><SpinnerGapIcon className="h-4 w-4 animate-spin" />{translateText("权限加载中")}</Button>
          ) : canAdd ? (
            <Button onClick={() => openCreate()} className="gap-2" disabled={!canCreateRule} title={!canCreateRule ? translateText("暂无可用转发资源") : undefined}><PlusIcon className="h-4 w-4" />{translateText("添加规则")}</Button>
          ) : (
            <Button disabled className="gap-2" title={translateText("需要管理员授权后才能添加规则")}><PlusIcon className="h-4 w-4" />{translateText("添加规则")}</Button>
          )}
        </div>
      </div>

      {!canAdd && !rulePermissionLoading && (
        <div role="alert" className="flex items-center gap-2 rounded-lg border border-kumo-line bg-kumo-recessed p-3 text-sm text-kumo-default">
          <WarningCircleIcon className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
          <span className="font-medium">{translateText("当前账号没有添加转发规则的权限")}</span>
        </div>
      )}

      {/* 转发流量汇总 */}
      <div className="rule-traffic-summary grid grid-cols-3 gap-2 sm:gap-4">
        {renderTrafficSummaryCard(
          translateText("入向流量"),
          <AnimatedStatValue as="span" value={formatBytes(totalTrafficTotals.bytesIn)} loading={totalTrafficTotalsLoading} cacheKey={`rules.traffic.${trafficTotalsCacheScope}.total.bytesIn`} fallbackCacheKeys={[`rules.traffic.${trafficTotalsLastCacheScope}.total.last.bytesIn`, "rules.traffic.total.last.bytesIn"]} mirrorCacheKeys={[`rules.traffic.${trafficTotalsLastCacheScope}.total.last.bytesIn`, "rules.traffic.total.last.bytesIn"]} fallbackValue="0 B" className="min-w-0 break-words text-base font-semibold tabular-nums [overflow-wrap:anywhere] sm:text-xl" />,
          <AnimatedStatValue as="span" value={formatBytes(dailyTrafficTotals.bytesIn)} loading={dailyTrafficTotalsLoading} cacheKey={`rules.traffic.${trafficTotalsCacheScope}.daily.bytesIn`} fallbackCacheKeys={[`rules.traffic.${trafficTotalsLastCacheScope}.daily.last.bytesIn`, "rules.traffic.daily.last.bytesIn"]} mirrorCacheKeys={[`rules.traffic.${trafficTotalsLastCacheScope}.daily.last.bytesIn`, "rules.traffic.daily.last.bytesIn"]} fallbackValue="0 B" className="min-w-0 break-words text-xs font-medium tabular-nums text-foreground [overflow-wrap:anywhere]" />,
          <ArrowLineDownIcon className="hidden h-4 w-4 shrink-0 text-chart-1 sm:block" />,
        )}
        {renderTrafficSummaryCard(
          translateText("出向流量"),
          <AnimatedStatValue as="span" value={formatBytes(totalTrafficTotals.bytesOut)} loading={totalTrafficTotalsLoading} cacheKey={`rules.traffic.${trafficTotalsCacheScope}.total.bytesOut`} fallbackCacheKeys={[`rules.traffic.${trafficTotalsLastCacheScope}.total.last.bytesOut`, "rules.traffic.total.last.bytesOut"]} mirrorCacheKeys={[`rules.traffic.${trafficTotalsLastCacheScope}.total.last.bytesOut`, "rules.traffic.total.last.bytesOut"]} fallbackValue="0 B" className="min-w-0 break-words text-base font-semibold tabular-nums [overflow-wrap:anywhere] sm:text-xl" />,
          <AnimatedStatValue as="span" value={formatBytes(dailyTrafficTotals.bytesOut)} loading={dailyTrafficTotalsLoading} cacheKey={`rules.traffic.${trafficTotalsCacheScope}.daily.bytesOut`} fallbackCacheKeys={[`rules.traffic.${trafficTotalsLastCacheScope}.daily.last.bytesOut`, "rules.traffic.daily.last.bytesOut"]} mirrorCacheKeys={[`rules.traffic.${trafficTotalsLastCacheScope}.daily.last.bytesOut`, "rules.traffic.daily.last.bytesOut"]} fallbackValue="0 B" className="min-w-0 break-words text-xs font-medium tabular-nums text-foreground [overflow-wrap:anywhere]" />,
          <ArrowLineUpIcon className="hidden h-4 w-4 shrink-0 text-chart-2 sm:block" />,
        )}
        {renderTrafficSummaryCard(
          translateText("连接次数"),
          <AnimatedStatValue as="span" value={totalTrafficTotals.connections.toLocaleString(getFormatLocale())} loading={totalTrafficTotalsLoading} cacheKey={`rules.traffic.${trafficTotalsCacheScope}.total.connections`} fallbackCacheKeys={[`rules.traffic.${trafficTotalsLastCacheScope}.total.last.connections`, "rules.traffic.total.last.connections"]} mirrorCacheKeys={[`rules.traffic.${trafficTotalsLastCacheScope}.total.last.connections`, "rules.traffic.total.last.connections"]} fallbackValue="0" className="min-w-0 break-words text-base font-semibold tabular-nums [overflow-wrap:anywhere] sm:text-xl" />,
          <AnimatedStatValue as="span" value={dailyTrafficTotals.connections.toLocaleString(getFormatLocale())} loading={dailyTrafficTotalsLoading} cacheKey={`rules.traffic.${trafficTotalsCacheScope}.daily.connections`} fallbackCacheKeys={[`rules.traffic.${trafficTotalsLastCacheScope}.daily.last.connections`, "rules.traffic.daily.last.connections"]} mirrorCacheKeys={[`rules.traffic.${trafficTotalsLastCacheScope}.daily.last.connections`, "rules.traffic.daily.last.connections"]} fallbackValue="0" className="min-w-0 break-words text-xs font-medium tabular-nums text-foreground [overflow-wrap:anywhere]" />,
          <PulseIcon className="hidden h-4 w-4 shrink-0 text-muted-foreground sm:block" />,
        )}
      </div>

      {(user?.role === "admin" || ruleScopeTotal > 0 || hasActiveRuleFilter || (rules && rules.length > 0)) && (
        <div className="space-y-3">
          <div className="grid gap-2 sm:flex sm:flex-wrap sm:items-center sm:gap-3">
            <div className="hidden items-center gap-2 sm:flex">
              <FunnelIcon className="h-4 w-4 text-muted-foreground" />
              <span className="text-sm text-muted-foreground">{translateText("筛选：")}</span>
            </div>
            <div className="flex items-center gap-2 sm:contents">
              <ClearableSearchInput value={ruleSearchQuery} onChange={setRuleSearchQuery} placeholder={translateText("搜索端口、IP、域名或备注")} clearLabel={translateText("清空搜索")} wrapperClassName="relative min-w-0 flex-1 sm:w-[260px] sm:flex-none lg:w-[320px]" inputClassName="h-9 w-full pl-9 pr-8 text-sm" iconClassName="left-3 h-4 w-4" clearBtnClassName="right-2.5" />
              <MobileFilterToggle open={mobileFiltersOpen} onOpenChange={setMobileFiltersOpen} activeCount={Number(filterResource !== "all") + Number(user?.role === "admin" && filterUser !== "self")} />
            </div>
            <div className={mobileFilterPanelClass(mobileFiltersOpen)}>
              {user?.role === "admin" && (
                <UserSelect value={filterUser} onValueChange={handleFilterUserChange} excludeUserId={user?.id} className="h-9 w-full text-xs sm:w-[180px]"
                  specialOptions={[{ value: "self", label: translateText("我的规则") }, { value: "all", label: translateText("所有用户") }]} />
              )}
              <DropdownMenu open={ruleResourceMenuOpen} onOpenChange={setRuleResourceMenuOpen} modal={false}>
                <DropdownMenuTrigger asChild>
                  <Button type="button" variant="outline" className="h-9 w-full justify-between px-3 text-xs font-normal sm:w-[190px]">
                    {currentFilterResourceLabel}<CaretRightIcon className="h-3.5 w-3.5 rotate-90 text-muted-foreground" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="w-[min(34rem,calc(100vw-2rem))] p-1">
                  <div className="grid min-h-[13rem] grid-cols-[8.5rem_minmax(0,1fr)]">
                    <div className="border-r border-border/60 p-1">
                      <button type="button" onClick={() => handleFilterResourceChange("all")} className={`flex h-8 w-full items-center gap-2 rounded px-2 text-left text-xs transition-colors ${filterResource === "all" ? "bg-accent text-accent-foreground" : "hover:bg-muted"}`}>
                        <GridFourIcon className="h-3.5 w-3.5" />{translateText("全部")}
                      </button>
                      {ruleTransferScopeOptions.map((option) => {
                        const Icon = option.value === "local" ? ArrowsLeftRightIcon : option.value === "tunnel" ? GraphIcon : option.value === "chain" ? GitBranchIcon : StackIcon;
                        return (
                          <button key={option.value} type="button" onMouseEnter={() => setRuleResourceMenuType(option.value)} onFocus={() => setRuleResourceMenuType(option.value)} onClick={() => setRuleResourceMenuType(option.value)}
                            className={`flex h-8 w-full items-center gap-2 rounded px-2 text-left text-xs transition-colors ${ruleResourceMenuType === option.value ? "bg-accent text-accent-foreground" : "hover:bg-muted"}`}>
                            <Icon className="h-3.5 w-3.5" />{option.label}<CaretRightIcon className="ml-auto h-3.5 w-3.5 text-muted-foreground" />
                          </button>
                        );
                      })}
                    </div>
                    <div className="min-w-0 p-1">
                      <button type="button" onClick={() => handleFilterResourceChange(ruleResourceMenuType)} className={`flex h-8 w-full items-center rounded px-2 text-left text-xs font-medium transition-colors ${filterResource === ruleResourceMenuType ? "bg-accent text-accent-foreground" : "hover:bg-muted"}`}>
                        {translateText("全部")}{ruleTransferScopeLabels[ruleResourceMenuType]}
                      </button>
                      <div className="mt-1 max-h-64 overflow-y-auto">
                        {getRuleFilterResources(ruleResourceMenuType).length > 0 ? getRuleFilterResources(ruleResourceMenuType).map((resource: any) => {
                          const value = `${ruleResourceMenuType}:${Number(resource.id)}` as RuleResourceFilter;
                          const detail = ruleResourceMenuType === "tunnel" ? getTunnelRouteText(resource, hosts || []) : resource?.domain || resource?.displayRemark || resource?.remark || resource?.description || "";
                          return (
                            <button key={value} type="button" onClick={() => handleFilterResourceChange(value)}
                              className={`flex min-h-9 w-full flex-col justify-center rounded px-2 text-left transition-colors ${filterResource === value ? "bg-accent text-accent-foreground" : "hover:bg-muted"}`}>
                              <span className="truncate text-xs font-medium">{resource?.name || `${ruleTransferScopeLabels[ruleResourceMenuType]} #${resource?.id}`}</span>
                              {detail ? <span className="truncate text-[11px] text-muted-foreground">{detail}</span> : null}
                            </button>
                          );
                        }) : <div className="px-2 py-6 text-center text-xs text-muted-foreground">{translateText("暂无可筛选的")}{ruleTransferScopeLabels[ruleResourceMenuType]}</div>}
                      </div>
                    </div>
                  </div>
                </DropdownMenuContent>
              </DropdownMenu>
              <Select value={String(rulePageSize)} onValueChange={handleRulePageSizeChange}>
                <SelectTrigger aria-label={translateText("每页数量")} className="h-9 w-full shrink-0 whitespace-nowrap text-xs sm:w-auto"><SelectValue placeholder={translateText("每页数量")} /></SelectTrigger>
                <SelectContent>{RULE_PAGE_SIZE_OPTIONS.map((ps) => <SelectItem key={ps} value={String(ps)}>{translateText("每页 ")}{ps}{translateText(" 条")}</SelectItem>)}</SelectContent>
              </Select>
            </div>
          </div>

          <Tabs value={ruleCategory} onValueChange={handleRuleCategoryChange}>
            <SlidingTabsList items={ruleCategoryItems} activeValue={ruleCategory} onValueChange={handleRuleCategoryChange} ariaLabel={translateText("转发规则分类")} minItemWidthRem={6} />
          </Tabs>
        </div>
      )}

      {selectedRuleIds.length > 0 && (
        <div role="region" aria-label={translateText("批量操作")} className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-primary/30 bg-primary/5 px-3 py-2.5 shadow-2xs">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 text-sm font-medium text-foreground">
              <span className="inline-flex h-2 w-2 rounded-full bg-primary" aria-hidden="true" />
              {translateText("已选 {0} 条规则", [selectedRuleIds.length])}
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button type="button" variant="outline" size="sm" className="h-7 px-2 text-xs" disabled={inlineBatchWorking || selectingAllFiltered || copyActionPending || selectablePagedRuleIds.length === 0} onClick={() => toggleSelectCurrentPage(!allPagedRulesSelected)}>
                {allPagedRulesSelected ? translateText("取消本页") : translateText("全选本页")}
              </Button>
              {filteredRuleTotal > selectablePagedRuleIds.length && (
                <Button type="button" variant="outline" size="sm" className="h-7 gap-1 px-2 text-xs" disabled={inlineBatchWorking || selectingAllFiltered || copyActionPending} onClick={handleSelectAllFilteredRules}>
                  {selectingAllFiltered && <SpinnerGapIcon className="h-3.5 w-3.5 animate-spin" />}{translateText("全选筛选结果 ({0})", [filteredRuleTotal])}
                </Button>
              )}
              <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground" disabled={inlineBatchWorking || selectingAllFiltered || copyActionPending} onClick={() => setSelectedRuleIds([])}>
                {translateText("清空选择")}
              </Button>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {([
              { key: "enable", label: translateText("启用"), icon: <PlayIcon className="h-3.5 w-3.5" />, variant: "outline" as const, onClick: () => handleSelectedRuleOperation("enable") },
              { key: "pause", label: translateText("暂停"), icon: <PauseIcon className="h-3.5 w-3.5" />, variant: "outline" as const, onClick: () => handleSelectedRuleOperation("pause") },
              { key: "restart", label: translateText("重启"), icon: <ArrowCounterClockwiseIcon className="h-3.5 w-3.5" />, variant: "outline" as const, onClick: () => handleSelectedRuleOperation("restart") },
              { key: "delete", label: translateText("删除"), icon: inlineBatchWorking ? <SpinnerGapIcon className="h-3.5 w-3.5 animate-spin" /> : <TrashIcon className="h-3.5 w-3.5" />, variant: "destructive" as const, onClick: handleSelectedDeleteRules },
            ]).map((action) => (
              <Button key={action.key} type="button" variant={action.variant} size="sm" className="h-8 gap-1.5 px-2.5 text-xs"
                disabled={inlineBatchWorking || selectingAllFiltered || copyActionPending || writableSelectedRuleIds.length === 0}
                title={writableSelectedRuleIds.length === 0 ? translateText("管理员自定义规则仅可查看，请联系管理员修改") : undefined}
                onClick={action.onClick}>{action.icon}{action.label}</Button>
            ))}
          </div>
        </div>
      )}
      <ContentTransition transitionKey={ruleContentTransitionKey}>
      {rulePageQuery.isError ? (
        <Card role="alert" className="border-destructive/40 bg-destructive/5">
          <CardContent className="flex flex-col items-center justify-center gap-2 py-10 text-center">
            <p className="text-sm font-medium text-destructive">{translateErrorNotificationText(rulePageQuery.error?.message || "加载转发规则失败")}</p>
            <Button variant="outline" size="sm" onClick={() => void rulePageQuery.refetch()}>{translateText("重试")}</Button>
          </CardContent>
        </Card>
      ) : isLoading || (!ruleStatusSnapshotReady && !hasCachedRuleStatus) ? (
        <DataSectionLoading label={isLoading ? translateText("正在加载转发规则") : translateText("正在加载规则状态")} />
      ) : filteredRules.length > 0 ? (
        <>
          {effectiveViewMode === "card" ? renderCardCollection(false) : (
            <>
              {renderCardCollection(true)}
              <Card className="hidden border-kumo-hairline bg-kumo-base sm:block">
                <CardContent className="p-0">
                  <div className="overflow-x-auto">
                    <Table floatingScrollbar ref={ruleTableRef} className="table-fixed" style={{
                      ...Object.fromEntries(effectiveRuleColumns.map(c => [`--list-col-${c.id}`, `${c.width}px`])),
                      width: `max(100%, calc(${["44px", "36px", ...effectiveRuleColumns.map(c => `var(--list-col-${c.id})`)].join(" + ")}))`,
                    } as CSSProperties}>
                      <colgroup>
                        <col className="w-[44px]" />
                        <col className="w-[36px]" />
                        {effectiveRuleColumns.map(column => <col key={column.id} data-autofit-col={column.id} style={{ width: column.id === effectiveRuleColumns.at(-1)?.id ? undefined : `var(--list-col-${column.id})` }} />)}
                      </colgroup>
                      <TableHeader>
                        <TableRow className="hover:bg-transparent">
                          <TableHead className="sticky left-0 z-20 w-[44px] bg-kumo-recessed px-2 text-center">
                            <ListSettings columns={tableLayout.allColumns} layout={tableLayout.layout} onChange={tableLayout.setLayout} onReset={tableLayout.reset} />
                          </TableHead>
                          <TableHead className="w-[36px] px-1.5 text-center [&:has([role=checkbox])]:pr-1.5">
                            <div className="flex items-center justify-center" onClick={(e) => e.stopPropagation()}>
                              <Checkbox aria-label={translateText("全选当前页")} className="after:-inset-1.5" checked={allPagedRulesSelected} indeterminate={somePagedRulesSelected && !allPagedRulesSelected}
                                disabled={selectablePagedRuleIds.length === 0 || inlineBatchWorking || selectingAllFiltered || copyActionPending}
                                onCheckedChange={(c) => toggleSelectCurrentPage(Boolean(c))} />
                            </div>
                          </TableHead>
                          {effectiveRuleColumns.map(column => <TableHead key={column.id} data-col-id={column.id} className="relative overflow-hidden whitespace-nowrap px-3.5 text-center">
                            <span className="block truncate" title={translateText(column.label)}>{translateText(column.label)}</span>
                            <ColumnResizeHandle column={column} onResize={width => tableLayout.setLayout({ ...tableLayout.layout, widths: { ...tableLayout.layout.widths, [column.id]: width } })} onReset={() => {
                              const widths = { ...tableLayout.layout.widths }; delete widths[column.id]; tableLayout.setLayout({ ...tableLayout.layout, widths });
                            }} />
                          </TableHead>)}
                        </TableRow>
                      </TableHeader>
                      {shouldGroupRuleCards ? (
                        <TableBody>
                          {desktopRuleGroups.map((group) => (
                            <Fragment key={group.type}>
                              <TableRow className="border-border/40 bg-muted/35 hover:bg-muted/50">
                                <TableCell colSpan={tableLayout.columns.length + 2} className="p-1">{renderRuleGroupHeader(group, true)}</TableCell>
                              </TableRow>
                              {!ruleGroupCollapsed[group.type] && group.rules.map((rule: any) => renderRuleTableRow(rule))}
                            </Fragment>
                          ))}
                        </TableBody>
                      ) : (
                        <SortableReorderContext sortable={ruleSortable} ids={pagedRules.map((r: any) => Number(r.id))} strategy="vertical" restrictToList>
                          <TableBody>
                            {pagedRules.map((rule: any) => <SortableItem key={rule.id} id={Number(rule.id)} disabled={ruleSortable.disabled} itemKind="row">{(s) => renderRuleTableRow(rule, ruleSortingEnabled ? s : undefined)}</SortableItem>)}
                          </TableBody>
                        </SortableReorderContext>
                      )}
                    </Table>
                  </div>
                </CardContent>
              </Card>
            </>
          )}
          <PersistentPagination pagination={rulePagination} itemName={translateText("条规则")} className="mt-5" />
        </>
      ) : (
        <Card className="border-kumo-hairline bg-kumo-base">
          <CardContent className="p-0">
            {(rules && rules.length > 0) || ruleScopeTotal > 0 || hasActiveRuleFilter ? (
              <div className="flex flex-col items-center justify-center py-16 text-muted-foreground">
                <FunnelIcon className="mb-3 h-10 w-10 opacity-30" />
                <p className="text-base font-medium">{translateText("没有匹配的规则")}</p>
                <p className="mt-1 text-sm text-muted-foreground/80">{translateText("尝试调整筛选条件")}</p>
                {hasActiveRuleFilter && <Button type="button" variant="outline" className="mt-4 gap-2" onClick={clearRuleFilters}><XCircleIcon className="h-4 w-4" />{translateText("清除筛选")}</Button>}
              </div>
            ) : (
              <div className="flex flex-col items-center justify-center px-4 py-20 text-center text-muted-foreground">
                <div className="mb-4 flex h-16 w-16 items-center justify-center rounded-2xl bg-muted/30"><ArrowsLeftRightIcon className="h-8 w-8 opacity-40" /></div>
                <p className="text-lg font-medium">{translateText("暂无转发规则")}</p>
                <p className="mt-1 text-sm text-muted-foreground/80">
                  {canCreateRule
                    ? translateText("创建第一条转发规则")
                    : user?.role === "admin"
                      ? translateText("请先添加主机并创建隧道或端口转发，再配置转发规则")
                      : translateText("当前账号没有可用的转发资源")}
                </p>
                {canAdd && canCreateRule ? (
                  <Button onClick={() => openCreate()} variant="outline" className="mt-4 gap-2"><PlusIcon className="h-4 w-4" />{translateText("创建第一条规则")}</Button>
                ) : !canCreateRule && user?.role === "admin" ? (
                  <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                    <Button type="button" size="sm" onClick={() => setLocation("/hosts")} className="gap-1.5"><HardDrivesIcon className="h-4 w-4" />{translateText("添加主机")}</Button>
                    <Button type="button" size="sm" variant="outline" onClick={() => setLocation("/tunnels")} className="gap-1.5"><GraphIcon className="h-4 w-4" />{translateText("隧道管理")}</Button>
                  </div>
                ) : null}
              </div>
            )}
          </CardContent>
        </Card>
      )}
      </ContentTransition>

      {trafficDetailRule && <TcpingDetailDialog ruleId={trafficDetailRule.id} ruleName={trafficDetailRule.name} isForwardChain={!!trafficDetailRule.isForwardChain} open={!!trafficDetailRule} onOpenChange={(v) => { if (!v) setTrafficDetailRule(null); }} />}
      {selfTestRule && <SelfTestDialog ruleId={selfTestRule.id} ruleName={selfTestRule.name} isUdpOnly={isUdpOnlyProtocol(selfTestRuleDetail?.protocol)} sourceLabel={selfTestLinkTestNodeData.sourceLabel} targetLabel={selfTestLinkTestNodeData.targetLabel} nodeMeta={selfTestLinkTestNodeData.nodeMeta} plannedSegments={selfTestLinkTestNodeData.plannedSegments} open={!!selfTestRule} onOpenChange={(v) => { if (!v) setSelfTestRule(null); }} />}

      <Dialog open={showDialog} onOpenChange={(open) => { if (!open) resetForm(); setShowDialog(open); }}>
        <DialogContent className="max-h-[min(92svh,calc(100svh-1.5rem))] w-[calc(100vw-1rem)] grid-rows-[auto_minmax(0,1fr)_auto] gap-3.5 overflow-hidden p-4 sm:max-h-[min(92svh,calc(100svh-3rem))] sm:w-full sm:max-w-2xl sm:p-6">
          <DialogHeader>
            <DialogTitle>{editingId ? translateText("编辑规则") : translateText("添加转发规则")}</DialogTitle>
            {!editingId && user?.role === "admin" && <DialogDescription>{translateText("新增规则归属：")}{ruleOperationOwnerLabel}</DialogDescription>}
          </DialogHeader>
          <div className="-mx-4 min-h-0 touch-pan-y scroll-pb-6 space-y-3.5 overflow-y-auto overscroll-contain px-4 py-1 sm:-mx-6 sm:px-6">
            <Tabs value={form.routeMode} onValueChange={(v) => setRouteMode(v as RuleRouteMode)} className="space-y-3">
              <SlidingTabsList items={routeModeTabItems} activeValue={form.routeMode} onValueChange={setRouteMode} ariaLabel={translateText("转发规则类型")} minItemWidthRem={5.75} fullWidth />
            </Tabs>

            <RuleRouteTransition transitionKey={`rule-route-${form.routeMode}-${isForwardGroupRouteMode ? "resource" : "direct"}`} className="space-y-3">
              {form.routeMode === "tunnel" && (
                <div className="space-y-2">
                  <div className="flex min-h-5 items-center"><Label>{translateText("使用隧道")}</Label></div>
                  <Select value={form.tunnelId ? String(form.tunnelId) : undefined} disabled={availableTunnels.length === 0} onValueChange={(v) => {
                    const nextTunnelId = Number(v), tunnel = nextTunnelId ? tunnels?.find((t: any) => t.id === nextTunnelId) : null;
                    setForm({ ...form, tunnelId: nextTunnelId, hostId: tunnel ? tunnel.entryHostId : null });
                  }}>
                    <SelectTrigger><SelectValue placeholder={translateText("请选择隧道")} /></SelectTrigger>
                    <SelectContent>{availableTunnels.map((t: any) => <SelectItem key={t.id} value={String(t.id)} textValue={getTunnelSelectText(t)}>{renderTunnelSelectLabel(t)}</SelectItem>)}</SelectContent>
                  </Select>
                  {availableTunnels.length === 0 && <p className="text-xs text-amber-600">{translateText("暂无可用隧道，请先在隧道管理中创建隧道。")}</p>}
                  {selectedTunnel && (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-kumo-hairline bg-kumo-recessed/70 px-3 py-2 text-xs text-kumo-subtle">
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">{renderTunnelRoute(selectedTunnel, true)}</div>
                      {sourcePortRangeText && <span className="shrink-0 rounded bg-kumo-base px-1.5 py-0.5 font-mono tabular-nums text-kumo-default ring-1 ring-kumo-hairline">{translateText("端口 ")}{sourcePortRangeText}</span>}
                    </div>
                  )}
                </div>
              )}

              {isForwardGroupRouteMode && (
                <div className="space-y-2">
                  <div className="flex min-h-5 items-center"><Label>{routeModeUseLabel(form.routeMode, isLegacyLocalRuleEdit)}</Label></div>
                  <Select value={form.forwardGroupId ? String(form.forwardGroupId) : undefined} disabled={formGroupsForCurrentMode.length === 0} onValueChange={(v) => {
                    const nextGroupId = Number(v), group = nextGroupId ? forwardGroupById.get(nextGroupId) : null;
                    setForm({ ...form, forwardGroupId: nextGroupId, forwardType: getForwardGroupRuleForwardType(group, form.forwardType), hostId: null, tunnelId: null, failoverEnabled: isForwardChainGroup(group) ? false : form.failoverEnabled });
                  }}>
                    <SelectTrigger><SelectValue placeholder={routeModeSelectPrompt(form.routeMode)} /></SelectTrigger>
                    <SelectContent>{formGroupsForCurrentMode.map((g: any) => <SelectItem key={g.id} value={String(g.id)} textValue={getForwardGroupSelectText(g)}>{renderForwardGroupSelectLabel(g)}</SelectItem>)}</SelectContent>
                  </Select>
                  {isLegacyLocalRuleEdit && form.routeMode === "local" && <p className="text-xs text-amber-600">{translateText("旧版端口转发规则需要选择新版端口转发，保存后会保留当前目标地址和端口配置。")}</p>}
                  {form.routeMode === "local" && availablePortForwardGroups.length === 0 && <p className="text-xs text-amber-600">{translateText("暂无可用端口转发，请先在隧道管理中创建并启用。")}</p>}
                  {selectedForwardGroup && (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-kumo-hairline bg-kumo-recessed/70 px-3 py-2 text-xs text-kumo-subtle">
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <Badge variant="outline" className="h-5 font-mono text-[11px] font-normal">{FORWARD_TYPE_LABELS[effectiveRouteForwardType] || effectiveRouteForwardType}</Badge>
                        {renderGroupMemberChips(selectedForwardGroup.members || [], "rounded bg-kumo-base px-1.5 py-0.5 text-kumo-default ring-1 ring-kumo-hairline")}
                      </div>
                      {sourcePortRangeText && <span className="shrink-0 rounded bg-kumo-base px-1.5 py-0.5 font-mono tabular-nums text-kumo-default ring-1 ring-kumo-hairline">{translateText("端口 ")}{sourcePortRangeText}</span>}
                    </div>
                  )}
                </div>
              )}
            </RuleRouteTransition>
            <div className="grid min-w-0 grid-cols-1 items-start gap-3 sm:grid-cols-2 [&>*]:min-w-0">
              <div className={cn("space-y-2", !isForwardGroupRouteMode && form.routeMode === "local" && "sm:col-span-2")}>
                <div className="flex min-h-5 items-center"><Label>{translateText("规则名称")}</Label></div>
                <Input placeholder={translateText("例如: Web 服务转发")} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
              </div>
              {!isForwardGroupRouteMode && form.routeMode === "local" && (
                <div className="space-y-2">
                  <div className="flex min-h-5 items-center"><Label>{translateText("转发工具")}</Label></div>
                  <Select value={form.forwardType} onValueChange={(v) => setForm({ ...form, forwardType: v as any, tunnelId: null })}>
                    <SelectTrigger><SelectValue /></SelectTrigger>
                    <SelectContent>{usableForwardTypes.map((t) => <SelectItem key={t} value={t}>{FORWARD_TYPE_LABELS[t]}</SelectItem>)}</SelectContent>
                  </Select>
                </div>
              )}
              <div className="space-y-2">
                <div className="flex min-h-5 items-center justify-between gap-2">
                  <Label>{translateText("源端口")}</Label>
                  {hasSelectedPortResource && sourcePortRangeText && (
                    <span className="truncate font-mono text-[11px] tabular-nums text-kumo-subtle" title={translateText("允许端口范围: {0}", [sourcePortRangeText])}>{translateText("允许端口范围: {0}", [sourcePortRangeText])}</span>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <div className="relative min-w-0 flex-1">
                    <Input type="text" pattern="[0-9]*" placeholder={translateText("留空自动分配")} value={form.sourcePort || ""} inputMode="numeric"
                      onChange={(e) => { latestPortCheckRef.current += 1; setPortRangeError(null); setPortStatus("idle"); setForm({ ...form, sourcePort: parseInt(e.target.value) || 0 }); }}
                      className={`pr-20 font-mono tabular-nums ${portStatus === "used" ? "border-destructive" : portStatus === "available" ? "border-emerald-500" : ""}`} />
                    {portStatus !== "idle" && (
                      <div className={cn("absolute right-2.5 top-1/2 inline-flex max-w-[5rem] -translate-y-1/2 items-center gap-1 text-[11px] font-medium",
                        portStatus === "checking" ? "text-muted-foreground" : portStatus === "used" ? "text-destructive" : "text-emerald-600")} title={portStatusHint?.title}>
                        {portStatus === "checking" ? <SpinnerGapIcon className="h-3.5 w-3.5 shrink-0 animate-spin" /> : portStatus === "used" ? <XCircleIcon className="h-3.5 w-3.5 shrink-0" /> : <CheckCircleIcon className="h-3.5 w-3.5 shrink-0" />}
                        <span className="truncate">{portStatus === "checking" ? translateText("检测中") : portStatusHint?.text || translateText(portStatus === "used" ? "不可用" : "可用")}</span>
                      </div>
                    )}
                  </div>
                  <Button type="button" variant="outline" size="icon" className="h-9 w-9 shrink-0" onClick={handleRandomPort} title={translateText("随机分配端口")} aria-label={translateText("随机分配端口")} disabled={isForwardGroupRouteMode ? !form.forwardGroupId : !form.hostId}>
                    <ShuffleIcon className="h-4 w-4" />
                  </Button>
                </div>
                {(portConfigurationError || portRangeError) && (
                  <p role="status" aria-live="polite" className="text-xs text-destructive" data-testid="rule-port-diagnostic">{translateErrorNotificationText(portConfigurationError || portRangeError || "")}</p>
                )}
              </div>
            </div>
            <div className="space-y-2">
              <div className="flex min-h-5 items-center justify-between gap-2">
                <Label>{translateText("远程地址")} <span className="text-destructive">*</span></Label>
                {remoteAddressCount > 1 && <Badge variant="secondary" className="h-5 px-1.5 text-[11px] font-normal">{translateText("共 {0} 个地址", [remoteAddressCount])}</Badge>}
              </div>
              <Textarea rows={3} className="min-h-24 font-mono text-sm leading-relaxed" spellCheck={false} placeholder={"192.168.1.1:3000\nexample.com:8000"} value={form.remoteAddressesText}
                onChange={(e) => {
                  const nextText = e.target.value, parsed = parseRemoteAddressesInput(nextText), first = parsed.targets[0];
                  setForm((prev) => ({ ...prev, remoteAddressesText: nextText, targetIp: first?.targetIp ?? "", targetPort: first?.targetPort ?? 0, failoverEnabled: parsed.targets.length > 1 }));
                }} />
              <p className="text-xs text-muted-foreground">{translateText("格式: IP:端口、[IPv6]:端口 或 域名:端口，多个地址用换行分隔")}</p>
              {parsedRemoteAddresses.error && <p role="status" aria-live="polite" className="text-xs text-destructive">{parsedRemoteAddresses.error}</p>}
            </div>
            {kernelForwardWarning && <AmberWarningBox text={kernelForwardWarning} className="text-sm" />}
            {remoteAddressCount > 1 && !canUseMainBackup && <AmberWarningBox text={mainBackupDisabledText} />}
            {canUseMainBackup && (
              <div className="space-y-2">
                <Label>{translateText("负载策略")}</Label>
                <Select value={form.failoverStrategy || "fallback"} onValueChange={(raw) => setForm((prev) => ({ ...prev, failoverEnabled: parseRemoteAddressesInput(prev.remoteAddressesText).targets.length > 1, failoverStrategy: normalizeFailoverStrategy(raw) }))}>
                  <SelectTrigger className="h-9 w-full"><SelectValue /></SelectTrigger>
                  <SelectContent>{failoverStrategyOptions.map((o) => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}</SelectContent>
                </Select>
              </div>
            )}
            {user?.role === "admin" && <RuleLimitsForm key={`${showDialog}-${editingId}`} value={form.limits} onChange={limits => setForm(prev => ({ ...prev, limits }))} />}
          </div>
          <DialogFooter className="shrink-0 gap-2 border-t border-border/60 bg-background/95 pt-3">
            <Button variant="outline" onClick={() => { setShowDialog(false); resetForm(); }}>{translateText("取消")}</Button>
            <Button onClick={handleSubmit} disabled={isPending || !form.name || (!isForwardGroupRouteMode && !form.hostId) || remoteAddressCount === 0 || !!parsedRemoteAddresses.error || (remoteAddressCount > 1 && !canUseMainBackup) || portStatus === "used" || (form.routeMode === "local" && !canUseLocalForward) || (form.routeMode === "tunnel" && !form.tunnelId) || (isForwardGroupRouteMode && !form.forwardGroupId)}>
              {isPending ? translateText("处理中...") : editingId ? translateText("保存") : translateText("创建")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={showExportDialog} onOpenChange={setShowExportDialog}>
        <DialogContent className="grid-rows-[auto_minmax(0,1fr)_auto] gap-3 overflow-hidden sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2"><DownloadSimpleIcon className="h-5 w-5" />{translateText("导出转发数据")}</DialogTitle>
            <DialogDescription>{translateText("格式：目标地址|转发名称|入口端口")}</DialogDescription>
          </DialogHeader>
          <div className="min-h-0 touch-pan-y space-y-4 overflow-x-hidden overflow-y-auto overscroll-contain px-1 py-0.5">
            {renderScopeResourceFields({
              scope: exportScopeType, resources: exportResources, resourceId: exportResourceId, showCounts: true,
              onScopeChange: (nextScope) => {
                exportUserPickedRef.current = true; setExportScopeType(nextScope);
                const list = getTransferResources(nextScope), withRules = list.find((r: any) => getRulesForTransferScope(nextScope, String(r.id)).length > 0);
                setExportResourceId(withRules ? String(withRules.id) : list[0] ? String(list[0].id) : "");
              },
              onResourceChange: (v) => { exportUserPickedRef.current = true; setExportResourceId(v); },
            })}
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <Label>{translateText("导出内容")}</Label>
                <span className="text-xs tabular-nums text-muted-foreground">{fullRulesQuery.isFetching && !fullRulesQuery.data ? translateText("读取中...") : translateText("共 {0} 条规则", [exportableRules.length])}</span>
              </div>
              <Textarea value={exportText} readOnly rows={10} spellCheck={false} placeholder={translateText("当前选择没有可导出的规则")} className="min-h-48 max-h-80 font-mono text-xs leading-relaxed" />
            </div>
          </div>
          <DialogFooter className="gap-2 border-t border-border/50 pt-3">
            <Button type="button" variant="outline" onClick={() => setShowExportDialog(false)}>{translateText("关闭")}</Button>
            <Button type="button" variant="outline" onClick={handleCopyExportText} disabled={!exportText} className="gap-2"><CopyIcon className="h-4 w-4" />{translateText("复制内容")}</Button>
            <Button type="button" onClick={handleDownloadExportTxt} disabled={!exportText} className="gap-2"><DownloadSimpleIcon className="h-4 w-4" />{translateText("下载 TXT")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={showImportDialog} onOpenChange={(open) => { if (!importingRules || ruleTaskEnqueued) setShowImportDialog(open); }}>
        <DialogContent className="grid-rows-[auto_minmax(0,1fr)_auto] gap-3 overflow-hidden sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2"><UploadSimpleIcon className="h-5 w-5" />{translateText("导入转发数据")}</DialogTitle>
            <DialogDescription>{translateText("格式：目标地址|转发名称|入口端口，每行一条，入口端口留空将自动分配可用端口")}</DialogDescription>
          </DialogHeader>
          <div className="min-h-0 touch-pan-y space-y-4 overflow-x-hidden overflow-y-auto overscroll-contain px-1 py-0.5">
            {renderScopeResourceFields({
              scope: importScopeType, resources: importResources, resourceId: importResourceId, disabled: importingRules,
              onScopeChange: (nextScope) => { setImportScopeType(nextScope); const first = getImportResources(nextScope)[0]; setImportResourceId(first ? String(first.id) : ""); },
              onResourceChange: setImportResourceId,
            })}
            {selectedImportResource && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-kumo-hairline bg-kumo-recessed/70 px-3 py-2 text-xs text-kumo-subtle">
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <Badge variant="outline" className="h-5 font-mono text-[11px] font-normal">{forwardTypeDisplayLabel(importTargetForwardType)}</Badge>
                  {!importTargetSupportsMultiTarget && <span>{translateText("仅支持单目标地址")}</span>}
                </div>
                <span className="shrink-0 font-mono tabular-nums text-kumo-default">{translateText("允许端口范围: {0}", [importAllowedPortRangeText])}</span>
              </div>
            )}
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor="flux-import-textarea">{translateText("导入数据")}</Label>
                <div className="flex items-center gap-2">
                  <input ref={importFileInputRef} key={importFileInputKey} type="file" accept=".txt,text/plain" onChange={handleLoadImportTxtFile} disabled={importingRules} className="sr-only" />
                  <Button type="button" variant="outline" size="sm" className="h-7 gap-1.5 px-2.5 text-xs" disabled={importingRules} onClick={() => importFileInputRef.current?.click()}><UploadSimpleIcon className="h-3.5 w-3.5" />{translateText("读取 TXT 文件")}</Button>
                </div>
              </div>
              <Textarea id="flux-import-textarea" value={importText} onChange={(e) => setImportText(e.target.value)} disabled={importingRules} rows={8} spellCheck={false}
                placeholder={translateText("example.com:8080|Web 服务|10001\n[2001:db8::1]:443|IPv6 转发\n3.3.3.3:80,4.4.4.4:80|多目标负载|10002")}
                className="min-h-40 max-h-64 font-mono text-xs leading-relaxed" />
              <p className="text-xs text-muted-foreground">{translateText("目标地址支持单个地址（如 example.com:8080、[2001:db8::1]:443）或多个地址用逗号分隔（如 3.3.3.3:80,4.4.4.4:80）。")}</p>
            </div>
            {importResults.length > 0 && (
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <Label>{translateText("导入结果")}</Label>
                  <span className="text-xs tabular-nums text-muted-foreground">{translateText("成功 {0} / 总计 {1}", [importResults.filter((i) => i.success).length, importResults.length])}</span>
                </div>
                <div className="max-h-48 space-y-1.5 overflow-y-auto rounded-md border border-border/60 p-2">
                  {importResults.map((r) => (
                    <div key={`${r.lineNumber}-${r.line}`} className={cn("rounded-md border px-2.5 py-2 text-xs", r.success ? "border-emerald-500/30 bg-emerald-500/5 text-emerald-700 dark:text-emerald-300" : "border-destructive/30 bg-destructive/5 text-destructive")}>
                      <div className="flex items-start gap-2">
                        {r.success ? <CheckCircleIcon className="mt-0.5 h-3.5 w-3.5 shrink-0" /> : <XCircleIcon className="mt-0.5 h-3.5 w-3.5 shrink-0" />}
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="flex items-center gap-1.5"><span className="shrink-0 font-medium">#{r.lineNumber}</span><code className="truncate font-mono text-foreground/80">{r.line}</code></div>
                          <p className="break-words">{r.message}</p>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
          <DialogFooter className="gap-2 border-t border-border/50 pt-3">
            <Button type="button" variant="outline" onClick={() => setShowImportDialog(false)} disabled={importingRules && !ruleTaskEnqueued}>{translateText(ruleTaskEnqueued ? "后台执行" : "关闭")}</Button>
            <Button type="button" onClick={handleImportRules} disabled={!importText.trim() || !selectedImportResource || importingRules} className="gap-2">
              {importingRules && <SpinnerGapIcon className="h-4 w-4 animate-spin" />}{translateText("开始导入")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={showCopyDialog} onOpenChange={(open) => (!copyActionPending || ruleTaskEnqueued) && setShowCopyDialog(open)}>
        <DialogContent className="grid-rows-[auto_minmax(0,1fr)_auto] gap-3 overflow-hidden sm:max-w-[640px]">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2"><ClipboardTextIcon className="h-5 w-5" />{translateText("批量管理转发规则")}</DialogTitle>
            <DialogDescription>{translateText("复制归属：")}{ruleOperationOwnerLabel}{translateText("；编辑不改变归属。")}</DialogDescription>
            <div className="flex min-w-0 items-center gap-3 pt-2 text-left">
              <Label htmlFor="batch-manage-operation" className="shrink-0">{translateText("操作方式")}</Label>
              <Select value={copyManageMode} onValueChange={(mode) => switchCopyManageMode(mode as RuleBatchManageMode)} disabled={copyActionPending}>
                <SelectTrigger id="batch-manage-operation" className="min-w-0 flex-1"><SelectValue /></SelectTrigger>
                <SelectContent>{ruleBatchModes().map((mode) => <SelectItem key={mode} value={mode} disabled={!ruleBatchModeAvailable(mode, batchAccess)}>{batchModeLabels[mode]}</SelectItem>)}</SelectContent>
              </Select>
            </div>
          </DialogHeader>
          <div ref={copyBodyRef} className="-mx-1 min-h-0 touch-pan-y space-y-3 overflow-x-hidden overflow-y-auto overscroll-contain px-1 py-0.5">
            {batchSteps.length > 1 && <div className="flex items-center justify-between gap-2 text-sm font-medium"><span>{batchStepLabels[batchSteps[batchStep - 1]]}</span><span className="text-xs tabular-nums text-muted-foreground">{batchStep} / {batchSteps.length}</span></div>}
            {batchStep > 1 && batchSelectionSummary}

            {batchIsFinalStep && isBatchCopyMode ? (
              <div className="space-y-3">
                <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-3 rounded-lg border border-border/60 p-3 text-sm">
                  <dt className="text-muted-foreground">{translateText("操作")}</dt><dd>{translateText("批量复制")}</dd>
                  <dt className="text-muted-foreground">{translateText("所属用户")}</dt><dd className="break-words">{ruleOperationOwnerLabel}</dd>
                  <dt className="text-muted-foreground">{translateText("目标资源")}</dt>
                  <dd className="min-w-0 space-y-1 break-words">
                    {selectedCopyTargetResources.slice(0, 4).map((r: any) => <p key={r.id}>{getTransferResourceLabel(copyTargetScopeType, r)}</p>)}
                    {selectedBatchTargetCount > 4 && <p className="text-xs text-muted-foreground">{translateText("共 {0} 个目标", [selectedBatchTargetCount])}</p>}
                  </dd>
                  <dt className="text-muted-foreground">{translateText("预计新增")}</dt><dd className="tabular-nums">{translateText("{0} 条规则", [selectedBatchRuleCount * selectedBatchTargetCount])}</dd>
                  <dt className="text-muted-foreground">{translateText("端口冲突处理")}</dt><dd>{copyConflictStrategy === "auto" ? translateText("自动分配新端口") : copyConflictStrategy === "skip" ? translateText("跳过冲突规则") : translateText("遇到冲突时报错")}</dd>
                </dl>
                <p className="text-xs leading-5 text-muted-foreground">{translateText("复制会保留原规则基础配置，并按当前选择的目标资源生成副本。")}</p>
              </div>
            ) : isBatchOperateMode ? (
              <div className="space-y-3">
                {batchRuleSelectionPanel}
                <p className="text-xs leading-5 text-muted-foreground">{translateText("重启会重新下发已启用规则，已暂停规则保持暂停，不清空统计。")}</p>
                {copyWorking && <div role="status" className="flex items-center gap-2 text-xs text-muted-foreground"><SpinnerGapIcon className="h-4 w-4 animate-spin" />{translateText("处理中...")}</div>}
              </div>
            ) : (
            <>
            <div className="space-y-3">
              {batchStep === 1 && batchRuleSelectionPanel}
              {batchStep === 2 && <div className="space-y-3">
                {isBatchEditMode ? (
                <div className="space-y-3">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1 basis-40 space-y-1">
                      <Label>{translateText("批量编辑内容")}</Label>
                      <div className="text-xs text-muted-foreground">{translateText("入口资源和目标地址可独立替换；未填写的项会保留每条规则原来的值。")}</div>
                    </div>
                    <div className="inline-flex shrink-0 items-center gap-2 self-start whitespace-nowrap rounded-full bg-amber-500/10 px-3 py-1 text-xs font-medium text-amber-700 dark:text-amber-300">
                      {hasBatchEditChanges ? translateText("按填写项替换") : translateText("未设置替换项")}
                    </div>
                  </div>
                  <div className="space-y-3 rounded-md border border-border/60 bg-muted/20 p-3">
                    <div className="flex items-center justify-between gap-2">
                      <Label className="text-sm">{translateText("替换入口资源")}</Label>
                      <span className="text-xs text-muted-foreground">{hasBatchEditRouteSelection ? translateText("已设置新入口") : translateText("保持原入口")}</span>
                    </div>
                    <div className="space-y-2">
                      <Label>{translateText("入口类型")}</Label>
                      <Select value={batchEditForm.routeMode} onValueChange={(v) => setBatchEditRouteMode(v as RuleRouteMode)} disabled={copyActionPending}>
                        <SelectTrigger className="h-9 text-xs"><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value="tunnel" disabled={!canUseGost}>{translateText("隧道转发")}</SelectItem>
                          <SelectItem value="local" disabled={!canUseSavedLocalForward}>{translateText("端口转发")}</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    {batchEditForm.routeMode === "tunnel" ? (
                      <div className="space-y-2">
                        <Label>{translateText("使用隧道")}</Label>
                        <Select value={batchEditForm.tunnelId ? String(batchEditForm.tunnelId) : "none"} disabled={copyActionPending} onValueChange={(v) => {
                          const nextId = v === "none" ? null : Number(v), nextTunnel = nextId ? supportedTunnels.find((t: any) => Number(t.id) === nextId) : null;
                          setBatchEditForm((prev) => ({ ...prev, tunnelId: nextId, forwardGroupId: null, forwardType: tunnelRuleForwardType(nextTunnel) }));
                        }}>
                          <SelectTrigger className="h-9 text-xs"><SelectValue /></SelectTrigger>
                          <SelectContent>
                            <SelectItem value="none">{translateText("不替换入口")}</SelectItem>
                            {supportedTunnels.map((t: any) => <SelectItem key={t.id} value={String(t.id)} textValue={getTunnelSelectText(t)}>{renderTunnelSelectLabel(t)}</SelectItem>)}
                          </SelectContent>
                        </Select>
                        {selectedBatchEditTunnel && <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">{renderTunnelRoute(selectedBatchEditTunnel, true)}<span className="rounded bg-background/60 px-1.5 py-0.5">{selectedBatchEditTunnelDisplay.shortLabel}</span></div>}
                      </div>
                    ) : (
                      <div className="space-y-2">
                        <Label>{routeModeUseLabel(batchEditForm.routeMode)}</Label>
                        <Select value={batchEditForm.forwardGroupId ? String(batchEditForm.forwardGroupId) : "none"} disabled={copyActionPending} onValueChange={(v) => {
                          const nextGroupId = v === "none" ? null : Number(v), group = nextGroupId ? forwardGroupById.get(nextGroupId) : null;
                          setBatchEditForm((prev) => ({ ...prev, forwardGroupId: nextGroupId, tunnelId: null, forwardType: getForwardGroupRuleForwardType(group, prev.forwardType) }));
                        }}>
                          <SelectTrigger className="h-9 text-xs"><SelectValue /></SelectTrigger>
                          <SelectContent>
                            <SelectItem value="none">{translateText("不替换入口")}</SelectItem>
                            {batchEditAvailableGroups.map((g: any) => <SelectItem key={g.id} value={String(g.id)} textValue={getForwardGroupSelectText(g)}>{renderForwardGroupSelectLabel(g)}</SelectItem>)}
                          </SelectContent>
                        </Select>
                        {selectedBatchEditForwardGroup && <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">{renderGroupMemberChips(selectedBatchEditForwardGroup.members || [], "rounded bg-background/60 px-1.5 py-0.5")}</div>}
                      </div>
                    )}
                  </div>
                  <div className="space-y-3 rounded-md border border-border/60 bg-muted/20 p-3">
                    <div className="flex items-center justify-between gap-2">
                      <Label className="text-sm">{translateText("替换目标地址")}</Label>
                      <span className="text-xs text-muted-foreground">{hasBatchEditTargetIpChange || hasBatchEditTargetPortChange ? translateText("按填写项替换") : translateText("保持原目标")}</span>
                    </div>
                    <div className="grid gap-3 sm:grid-cols-2">
                      <div className="space-y-2">
                        <Label>{translateText("目标地址")}</Label>
                        <Input placeholder={translateText("留空则保持原目标地址")} value={batchEditForm.targetIp} onChange={(e) => setBatchEditForm((prev) => ({ ...prev, targetIp: e.target.value }))} disabled={copyActionPending} />
                      </div>
                      <div className="space-y-2">
                        <Label>{translateText("目标端口")}</Label>
                        <Input type="number" min={1} max={65535} step={1} placeholder={translateText("留空则保持原目标端口")} value={batchEditForm.targetPort || ""} onChange={(e) => setBatchEditForm((prev) => ({ ...prev, targetPort: parseInt(e.target.value) || 0 }))} disabled={copyActionPending} />
                      </div>
                    </div>
                  </div>
                  {renderConflictStrategySelect(!hasBatchEditRouteSelection, translateText("仅在替换入口资源且原源端口冲突时生效。"))}
                </div>
                ) : (
                <div className="space-y-3">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1 basis-40 space-y-1">
                      <Label>{translateText("复制目标")}</Label>
                      <div className="text-xs text-muted-foreground">{translateText("可同时选择多个")}{copyTargetScopeLabel}{translateText("；搜索仅筛选显示，不会取消已选目标。")}</div>
                    </div>
                    <div className="inline-flex shrink-0 items-center gap-2 self-start whitespace-nowrap rounded-full bg-emerald-500/10 px-3 py-1 text-xs font-medium text-emerald-700 dark:text-emerald-300">
                      <span>{translateText("已选目标")}</span>
                      <span className="rounded-full bg-background/90 px-2 py-0.5 tabular-nums">{selectedBatchTargetCount}</span>
                    </div>
                  </div>
                  <div className="grid gap-2 sm:grid-cols-[10rem_minmax(0,1fr)]">
                    <Select value={copyTargetScopeType} disabled={copyActionPending} onValueChange={(v) => { commitCopyTargetSelection(v as RuleTransferScopeType, []); setCopyTargetSearch(""); }}>
                      <SelectTrigger className="h-9 text-xs"><SelectValue /></SelectTrigger>
                      <SelectContent>{ruleTransferScopeOptions.map((o) => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}</SelectContent>
                    </Select>
                    <ClearableSearchInput value={copyTargetSearch} onChange={setCopyTargetSearch} disabled={copyActionPending} placeholder={translateText("查找") + copyTargetScopeLabel} clearLabel={translateText("清空目标查找")} />
                  </div>
                  {renderConflictStrategySelect(copyActionPending)}
                  <div className="flex flex-wrap items-center gap-2">
                    <Button type="button" variant="outline" size="sm" className="h-8 px-2 text-xs" disabled={filteredCopyTargetResources.length === 0 || copyActionPending} onClick={() => {
                      const visibleIds = filteredCopyTargetResources.map((r: any) => Number(r.id)), visibleSet = new Set(visibleIds);
                      const current = copyTargetSelectionRef.current, renderedScopeType = copyTargetScopeType;
                      const currentIds = current.scopeType === renderedScopeType ? current.resourceIds : [];
                      const visibleSelected = visibleIds.length > 0 && visibleIds.every((id) => currentIds.includes(id));
                      commitCopyTargetSelection(renderedScopeType, visibleSelected ? currentIds.filter((id) => !visibleSet.has(id)) : Array.from(new Set([...currentIds, ...visibleIds])));
                    }}>{allVisibleCopyTargetsSelected ? translateText("取消") : translateText("全选")}</Button>
                    <Button type="button" variant="ghost" size="sm" className="h-8 px-2 text-xs" onClick={() => commitCopyTargetSelection(copyTargetScopeType, [])} disabled={copyTargetResourceIds.length === 0 || copyActionPending}>{translateText("清空目标")}</Button>
                    <span className="text-xs text-muted-foreground tabular-nums">{filteredCopyTargetResources.length}{translateText(" 项")}</span>
                  </div>
                  <div className="space-y-2 rounded-md border border-kumo-hairline p-2">
                    {filteredCopyTargetResources.length > 0 ? filteredCopyTargetResources.map((r: any) => {
                      const checked = copyTargetResourceIds.includes(Number(r.id));
                      return (
                        <label key={`${copyTargetScopeType}:${r.id}`} className={cn("flex cursor-pointer items-start gap-3 rounded-md border p-2 transition-colors hover:bg-kumo-tint", checked ? "border-primary/45 bg-kumo-tint shadow-2xs" : "border-kumo-hairline bg-kumo-base")}>
                          <Checkbox aria-label={String(r.name || r.id)} className="mt-0.5" checked={checked} disabled={copyActionPending} onCheckedChange={(c) => toggleCopyTargetResource(Number(r.id), c, copyTargetScopeType)} />
                          <span className="min-w-0 flex-1">{renderTransferResourceOption(copyTargetScopeType, r, { showStatus: true })}</span>
                        </label>
                      );
                    }) : <div className="py-10 text-center text-sm text-muted-foreground">{translateText("没有可选择的")}{copyTargetScopeLabel}</div>}
                  </div>
                  <div className="rounded-md border border-emerald-500/20 bg-emerald-500/5 px-3 py-2 text-xs leading-5 text-emerald-800 dark:text-emerald-200">
                    {selectedCopyTargetResources.length > 0 ? (
                      <>
                        <span className="font-medium">{translateText("本次复制目标：")}</span>
                        <span>
                          {selectedCopyTargetResources.slice(0, 4).map((r: any, i: number) => <span key={`${copyTargetScopeType}-summary-${r.id}`}>{i > 0 ? "、" : ""}{getTransferResourceLabel(copyTargetScopeType, r)} (#{Number(r.id)})</span>)}
                          {selectedCopyTargetResources.length > 4 ? translateText(" 等 {0} 个目标", [selectedCopyTargetResources.length]) : ""}
                        </span>
                      </>
                    ) : <span>{translateText("尚未选择复制目标")}</span>}
                  </div>
                </div>
                )}
              </div>}
            </div>
            {batchStep === 2 && <p className="text-xs leading-5 text-muted-foreground">{isBatchEditMode ? translateText("仅覆盖已填写项；未选择的入口和留空的目标保持不变。") : translateText("复制会保留原规则基础配置，并按当前选择的目标资源生成副本。")}</p>}
            </>
            )}
          </div>
          <DialogFooter className="gap-2 border-t border-border/50 pt-3 sm:justify-between">
            {ruleTaskEnqueued ? <Button variant="outline" onClick={() => setShowCopyDialog(false)}>{translateText("后台执行")}</Button> : isBatchOperateMode ? <div className="flex w-full flex-wrap items-center justify-between gap-2">
              <div className="grid w-full grid-cols-2 gap-2 sm:flex sm:w-auto sm:flex-wrap">
                <Button variant="outline" onClick={() => handleBatchRuleOperation("enable")} disabled={copyActionPending || !selectedBatchRuleCount}><PlayIcon className="h-4 w-4" />{translateText("启用")}</Button>
                <Button variant="outline" onClick={() => handleBatchRuleOperation("pause")} disabled={copyActionPending || !selectedBatchRuleCount}><PauseIcon className="h-4 w-4" />{translateText("暂停")}</Button>
                <Button variant="outline" onClick={() => handleBatchRuleOperation("restart")} disabled={copyActionPending || !selectedBatchRuleCount}><ArrowCounterClockwiseIcon className="h-4 w-4" />{translateText("重启")}</Button>
                <Button variant="destructive" onClick={handleBatchDeleteRules} disabled={copyActionPending || !selectedBatchRuleCount}><TrashIcon className="h-4 w-4" />{translateText("删除所选")}</Button>
              </div>
              <Button variant="outline" className="w-full sm:w-auto" disabled={copyActionPending} onClick={() => setShowCopyDialog(false)}>{translateText("关闭")}</Button>
            </div> : !batchIsFinalStep ? <>
              <Button variant="outline" disabled={copyActionPending} onClick={() => batchStep > 1 ? setBatchStep(batchStep - 1) : setShowCopyDialog(false)}>{batchStep > 1 ? translateText("上一步") : translateText("取消")}</Button>
              <Button type="button" disabled={!batchCanAdvance} onClick={() => setBatchStep(batchStep + 1)}>{translateText("下一步")}</Button>
            </> : (
              <>
                <Button variant="outline" onClick={() => setBatchStep(batchStep - 1)} disabled={copyActionPending}>{translateText("上一步")}</Button>
                <div className="flex flex-wrap gap-2">
                  <Button variant="outline" onClick={() => setShowCopyDialog(false)} disabled={copyActionPending}>{translateText("取消")}</Button>
                  <Button type="button" variant={isBatchEditMode ? "default" : "outline"} onClick={isBatchEditMode ? handleBatchEditRules : handleCopyRules} disabled={isBatchEditMode ? batchEditDisabled : batchCopyDisabled}>
                    {copyActionPending ? <SpinnerGapIcon className="h-4 w-4 animate-spin" /> : isBatchEditMode ? <PencilSimpleIcon className="h-4 w-4" /> : <ClipboardTextIcon className="h-4 w-4" />}
                    {isBatchEditMode ? translateText("应用批量编辑") : translateText("复制所选规则")}
                  </Button>
                </div>
              </>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!resetTrafficTarget} onOpenChange={(open) => !open && !resetTrafficMutation.isPending && setResetTrafficTarget(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{resetTrafficTarget?.scope === "all" ? translateText("重置全部规则数据") : translateText("重置规则数据")}</DialogTitle>
            <DialogDescription>
              {resetTrafficTarget?.scope === "all"
                ? translateText("确认重置{0}的全部规则统计数据？此操作包含其他分页中的规则，不受链路和搜索筛选影响。", [filterUser === "all" ? translateText("所有用户") : filterUser === "self" ? translateText("我的规则") : translateText("所选用户")])
                : translateText("确认重置规则 \"{0}\" 的所有统计数据？", [resetTrafficTarget?.rule?.name || ""])}
            </DialogDescription>
          </DialogHeader>
          <div className="rounded-md border border-amber-500/20 bg-amber-500/10 p-3 text-xs leading-5 text-amber-700 dark:text-amber-300">{translateText("这里只清除规则页面展示的统计数据，不会清除用户账户的已用流量配额。")}</div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setResetTrafficTarget(null)} disabled={resetTrafficMutation.isPending}>{translateText("取消")}</Button>
            <Button variant="destructive" onClick={handleConfirmResetTraffic} disabled={!resetTrafficTarget || resetTrafficMutation.isPending || (resetTrafficTarget.scope === "all" && ruleScopeTotal === 0)} className="gap-2">
              {resetTrafficMutation.isPending ? <SpinnerGapIcon className="h-4 w-4 animate-spin" /> : <ArrowCounterClockwiseIcon className="h-4 w-4" />}
              {resetTrafficMutation.isPending ? translateText("重置中...") : translateText("确认重置")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!deleteRule} onOpenChange={(open) => !open && setDeleteRule(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{translateText("删除转发规则")}</DialogTitle>
            <DialogDescription>{translateText("确认删除 \"{0}\"？", [deleteRule?.name || ""])}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleteRule(null)}>{translateText("取消")}</Button>
            <Button variant="destructive" disabled={!deleteRule || deleteMutation.isPending} onClick={() => { if (!deleteRule) return; deleteMutation.mutate({ id: deleteRule.id }); setDeleteRule(null); }}>{translateText("删除")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export default function RulesPage() {
  return <DashboardLayout><RulesContent /></DashboardLayout>;
}
