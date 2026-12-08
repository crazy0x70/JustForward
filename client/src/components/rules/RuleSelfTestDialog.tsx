import { t as translateText } from "@/i18n";
import { forwardGroupSelfTestSource } from "@shared/forwardGroup";
import { LinkTestProbeView, parseLinkTestMessage, type LinkTestPlannedSegment } from "@/components/LinkTestLatencySummary";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { trpc } from "@/lib/trpc";
import { pollingInterval } from "@/lib/polling";
import { adaptivePollingInterval } from "@/lib/queryPolicy";
import { handoffManualTestResult } from "@/lib/manualTestCache";
import { PulseIcon, SpinnerGapIcon } from "@phosphor-icons/react";
import { useState, useMemo, useEffect, useRef, type ReactNode } from "react";
import { toast } from "@/lib/localizedToast";
import { ChainedRouteBanner, formatChainedNodeTooltipLines } from "@/components/rules/ChainedRouteBanner";
import { addNodeMetaAliases, targetGeoNodeMeta } from "@/lib/linkTestNodeMeta";

export function SelfTestDialog({
  ruleId,
  ruleName,
  isUdpOnly,
  sourceLabel,
  targetLabel,
  nodeMeta,
  plannedSegments,
  open,
  onOpenChange,
}: {
  ruleId: number;
  ruleName: string;
  isUdpOnly?: boolean;
  sourceLabel?: string;
  targetLabel?: string;
  nodeMeta?: Record<string, any>;
  plannedSegments?: LinkTestPlannedSegment[];
  open: boolean;
  onOpenChange: (v: boolean) => void;
}) {
  const utils = trpc.useUtils();
  const [optimisticTesting, setOptimisticTesting] = useState(false);
  const [activeTestId, setActiveTestId] = useState<number | null>(null);
  const manualTestRef = useRef(false);
  const { data: latest } = trpc.rules.latestTest.useQuery(
    { ruleId, includeActive: optimisticTesting },
    {
      enabled: open,
      refetchInterval: adaptivePollingInterval(pollingInterval("interactive", open)),
      refetchOnWindowFocus: false,
    }
  );
  const { data: linkTopology } = trpc.rules.linkTopology.useQuery(
    { ruleId },
    {
      enabled: open,
      staleTime: 10_000,
      refetchOnMount: "always",
      refetchOnWindowFocus: false,
    },
  );
  const chainedFinalTargetIp = linkTopology?.isChained ? String(linkTopology.finalTargetIp || "").trim() : "";
  const { data: chainedTargetGeoRows } = trpc.rules.targetGeoBatch.useQuery(
    { targets: chainedFinalTargetIp ? [chainedFinalTargetIp] : [] },
    {
      enabled: open && !!linkTopology?.isChained && !!chainedFinalTargetIp,
      staleTime: 24 * 60 * 60 * 1000,
      refetchOnWindowFocus: false,
    },
  );
  const startMutation = trpc.rules.startSelfTest.useMutation({
    onSuccess: (data) => {
      const nextTestId = Number(data?.id) || 0;
      if (nextTestId > 0) {
        setActiveTestId(nextTestId);
      } else {
        setOptimisticTesting(false);
        setActiveTestId(null);
        manualTestRef.current = false;
      }
      utils.rules.latestTest.invalidate({ ruleId });
      utils.rules.linkTopology.invalidate({ ruleId });
    },
    onError: (e) => {
      setOptimisticTesting(false);
      setActiveTestId(null);
      manualTestRef.current = false;
      toast.error(e?.message || translateText("下发失败"));
    },
  });

  const status = latest?.status as string | undefined;
  const isServerTesting = status === "pending" || status === "running";
  const isTerminalStatus = !!status && !isServerTesting;
  const latestTestId = Number((latest as any)?.id) || 0;
  useEffect(() => {
    if (!open) {
      setOptimisticTesting(false);
      setActiveTestId(null);
      manualTestRef.current = false;
    }
  }, [open]);
  useEffect(() => {
    if (!optimisticTesting || !activeTestId || !isTerminalStatus) return;
    if (latestTestId >= activeTestId) {
      handoffManualTestResult(
        latest,
        (result) => utils.rules.latestTest.setData(
          { ruleId, includeActive: false },
          result,
        ),
        () => setOptimisticTesting(false),
      );
      void Promise.all([
        utils.rules.trafficSummary.invalidate(),
        utils.rules.tcpingSeries.invalidate({ ruleId }),
        utils.rules.probeStatistics.invalidate({ ruleId }),
        utils.rules.listPage.invalidate(),
        utils.rules.list.invalidate(),
      ]);
      setActiveTestId(null);
      if (status === "success") manualTestRef.current = false;
    }
  }, [activeTestId, isTerminalStatus, latest, latestTestId, optimisticTesting, ruleId, status, utils]);
  useEffect(() => {
    if (!startMutation.isError) return;
    setOptimisticTesting(false);
    setActiveTestId(null);
  }, [startMutation.isError]);
  const isTesting = startMutation.isPending || optimisticTesting || isServerTesting;
  const isSuccess = status === "success";
  const isTimeout = status === "timeout";
  const awaitingNewTest = optimisticTesting && (!activeTestId || latestTestId < activeTestId);
  const displayedMessage = awaitingNewTest ? null : latest?.message;
  const parsedMessage = useMemo(() => parseLinkTestMessage(displayedMessage), [displayedMessage]);
  const testSource = forwardGroupSelfTestSource(latest);
  const isChainedTopology = !!linkTopology?.isChained && Array.isArray(linkTopology.plannedSegments) && linkTopology.plannedSegments.length > 0;
  const mergedNodeMeta = useMemo(() => {
    if (!isChainedTopology || !linkTopology) return nodeMeta;
    const next: Record<string, any> = {
      ...(nodeMeta || {}),
      ...(linkTopology.nodeMeta || {}),
    };
    const geoRow = (chainedTargetGeoRows || []).find((row: any) => (
      String(row?.target || "").trim().toLowerCase() === chainedFinalTargetIp.toLowerCase()
    ));
    if (geoRow?.geo && linkTopology.targetLabel) {
      const existing = next[linkTopology.targetLabel] || next[linkTopology.targetLabel.toLowerCase()];
      if (!existing?.countryCode) {
        const enriched = targetGeoNodeMeta(
          linkTopology.targetLabel,
          linkTopology.finalTarget || chainedFinalTargetIp,
          geoRow.geo,
        );
        addNodeMetaAliases(next, [
          linkTopology.targetLabel,
          linkTopology.finalTarget,
          chainedFinalTargetIp,
          linkTopology.finalTarget ? `目标 ${linkTopology.finalTarget}` : "",
        ], enriched);
      }
    }
    return next;
  }, [chainedFinalTargetIp, chainedTargetGeoRows, isChainedTopology, linkTopology, nodeMeta]);
  const mergedNodeTooltips = useMemo<Record<string, ReactNode> | undefined>(() => {
    const raw = linkTopology?.isChained ? linkTopology.nodeTooltips : undefined;
    if (!raw || typeof raw !== "object") return undefined;
    const entries = Object.entries(raw);
    if (!entries.length) return undefined;
    const map: Record<string, ReactNode> = {};
    for (const [key, value] of entries) {
      const formattedLines = formatChainedNodeTooltipLines(value as any);
      if (!value || formattedLines.length === 0) continue;
      map[key] = (
        <div className="space-y-1">
          <div className="font-semibold text-foreground">{value.title}</div>
          {formattedLines.map((line: string, lineIndex: number) => (
            <div key={`${key}-${lineIndex}`} className="text-muted-foreground">{line}</div>
          ))}
        </div>
      );
    }
    return Object.keys(map).length > 0 ? map : undefined;
  }, [linkTopology]);
  const testSegments: LinkTestPlannedSegment[] | undefined = parsedMessage.kind === "port-entry-summary"
    ? undefined
    : isChainedTopology && linkTopology
      ? linkTopology.plannedSegments.map((segment: any) => ({
        ...segment,
        fromMeta: (segment.fromHostId ? mergedNodeMeta?.[String(segment.fromHostId)] : undefined)
          || mergedNodeMeta?.[segment.from]
          || segment.fromMeta,
        toMeta: (segment.toHostId ? mergedNodeMeta?.[String(segment.toHostId)] : undefined)
          || mergedNodeMeta?.[segment.to]
          || segment.toMeta,
      }))
      : testSource ? [{
        from: testSource.label,
        to: testSource.targetLabel || targetLabel || ruleName,
        fromHostId: testSource.hostId,
        toHostId: null,
        fromMeta: nodeMeta?.[String(testSource.hostId)],
        toMeta: nodeMeta?.[testSource.targetLabel || targetLabel || ruleName],
      }] : plannedSegments;
  const effectiveSourceLabel = isChainedTopology && linkTopology?.sourceLabel
    ? linkTopology.sourceLabel
    : testSource?.label || sourceLabel;
  const effectiveTargetLabel = isChainedTopology && linkTopology?.targetLabel
    ? linkTopology.targetLabel
    : targetLabel;
  const plannedSegmentCount = testSegments?.length || parsedMessage.details.length || 0;
  const hasMultiHopChain = useMemo(() => {
    const hasConnectedMultiHop = (
      edges: Array<{ from: string; to: string; fromHostId?: number | null; toHostId?: number | null; hopIndex?: number | null; hopCount?: number | null }>,
    ) => {
      if (edges.length < 2) return false;
      if (edges.some((edge) => Number(edge.hopCount || 0) >= 2 || (edge.hopIndex != null && Number(edge.hopIndex) >= 1))) return true;
      const normalize = (value: string) => value.replace(/^第\s*\d+\s*跳\s*/i, "").replace(/^\d+\s*\/\s*\d+\s*/, "").replace(/\s+/g, " ").trim().toLowerCase();
      const keyOf = (hostId: number | null | undefined, label: string) => (
        hostId && Number(hostId) > 0 ? `host:${Number(hostId)}` : normalize(label)
      );
      const fromKeys = new Set<string>();
      const fromLabels = new Set<string>();
      const normalized = edges.map((edge) => {
        const fromKey = keyOf(edge.fromHostId, edge.from);
        const toKey = keyOf(edge.toHostId, edge.to);
        const fromLabel = normalize(edge.from);
        const toLabel = normalize(edge.to);
        if (fromKey && toKey && fromKey !== toKey) {
          fromKeys.add(fromKey);
          if (fromLabel) fromLabels.add(fromLabel);
        }
        return { fromKey, toKey, toLabel };
      });
      return normalized.some((edge) => (
        !!edge.fromKey
        && !!edge.toKey
        && edge.fromKey !== edge.toKey
        && (fromKeys.has(edge.toKey) || (!!edge.toLabel && fromLabels.has(edge.toLabel)))
      ));
    };
    if (testSegments && hasConnectedMultiHop(testSegments)) return true;
    const detailEdges = parsedMessage.details.map((detail) => {
      const route = String(detail.routeLabel || detail.hopLabel || "").replace(/^第\s*\d+\s*跳\s*/, "").replace(/\s+/g, " ").trim();
      const parts = route.split(/\s*(?:->|→|=>|至|到)\s*/).map((part) => part.trim()).filter(Boolean);
      return {
        from: parts[0] || "",
        to: parts.slice(1).join(" -> "),
        fromHostId: detail.fromHostId,
        toHostId: detail.toHostId,
        hopIndex: detail.hopIndex,
        hopCount: detail.hopCount,
      };
    });
    return hasConnectedMultiHop(detailEdges);
  }, [parsedMessage.details, testSegments]);
  const probeDialogSizeClass = hasMultiHopChain || plannedSegmentCount >= 3 ? "sm:max-w-4xl" : plannedSegmentCount >= 2 ? "sm:max-w-3xl" : "sm:max-w-xl";
  const lastFailureToastKey = useRef("");
  useEffect(() => {
    if (!open) {
      lastFailureToastKey.current = "";
      return;
    }
    const message = parsedMessage.message.trim();
    if (!isTesting && manualTestRef.current && latest && !isSuccess && isTerminalStatus) {
      const key = `${ruleId}:${status}:${latest?.updatedAt || ""}:${message}`;
      if (lastFailureToastKey.current !== key) {
        lastFailureToastKey.current = key;
        manualTestRef.current = false;
        toast.error(isTimeout ? translateText("转发链路自测超时") : translateText("转发链路自测失败"), { duration: 5000 });
      }
    }
  }, [open, isTesting, isSuccess, isTerminalStatus, isTimeout, latest, latest?.updatedAt, parsedMessage.message, ruleId, status]);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className={`${probeDialogSizeClass} min-w-0`}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <PulseIcon className="h-5 w-5" />{translateText("链路延迟")}</DialogTitle>
          <DialogDescription>{ruleName}</DialogDescription>
        </DialogHeader>

        {isUdpOnly && <p className="text-xs leading-5 text-muted-foreground">{translateText("UDP 延迟仅供参考，不代表实际延迟。")}</p>}

        {isChainedTopology && linkTopology?.chainItems?.length >= 2 && (
          <ChainedRouteBanner items={linkTopology.chainItems} finalTarget={linkTopology.finalTarget} />
        )}

        <LinkTestProbeView
          parsed={parsedMessage}
          fallbackLatencyMs={!awaitingNewTest && typeof latest?.latencyMs === "number" && latest.latencyMs > 0 ? latest.latencyMs : null}
          isSuccess={isSuccess}
          isTesting={isTesting}
          sourceLabel={effectiveSourceLabel}
          targetLabel={effectiveTargetLabel}
          nodeMeta={mergedNodeMeta}
          nodeTooltips={mergedNodeTooltips}
          plannedSegments={testSegments}
          ignorePlannedResultsWhenDetailsPresent
          compactFrom={3}
          roomyNodes
          mobileStacked
          wrapDesktopRows
        />

        <DialogFooter className="gap-2">
          <Button
            className="w-full min-w-0 gap-2 sm:w-auto sm:min-w-[112px]"
            disabled={isTesting}
            onClick={() => {
              manualTestRef.current = true;
              setOptimisticTesting(true);
              setActiveTestId(null);
              startMutation.mutate({ ruleId });
            }}
          >
            <span aria-hidden="true" className="pointer-events-none inline-flex h-4 w-4 shrink-0 items-center justify-center">
              {isTesting ? <SpinnerGapIcon className="h-4 w-4 animate-spin" /> : <PulseIcon className="h-4 w-4" />}
            </span>
            {isTesting ? translateText("探测中...") : translateText("检测链路延迟")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
