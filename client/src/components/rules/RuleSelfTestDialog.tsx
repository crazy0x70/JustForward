import { t as translateText, useLanguage } from "@/i18n";
import { forwardGroupSelfTestSource } from "@shared/forwardGroup";
import { extractLinkTestFailureReason, LinkTestProbeView, parseLinkTestMessage, type LinkTestPlannedSegment } from "@/components/LinkTestLatencySummary";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { trpc } from "@/lib/trpc";
import { pollingInterval } from "@/lib/polling";
import { adaptivePollingInterval } from "@/lib/queryPolicy";
import { handoffManualTestResult } from "@/lib/manualTestCache";
import { PulseIcon, SpinnerGapIcon } from "@phosphor-icons/react";
import { useState, useMemo, useEffect, useRef } from "react";
import { toast } from "@/lib/localizedToast";
import { buildChainedTopologyView, ChainedRouteBanner } from "@/components/rules/ChainedRouteBanner";

type HopEdge = { from: string; to: string; fromHostId?: number | null; toHostId?: number | null; hopIndex?: number | null; hopCount?: number | null };

function hasConnectedMultiHop(edges: HopEdge[]) {
  if (edges.length < 2) return false;
  if (edges.some((e) => Number(e.hopCount || 0) >= 2 || (e.hopIndex != null && Number(e.hopIndex) >= 1))) return true;
  const norm = (v: string) => v.replace(/^第\s*\d+\s*跳\s*/i, "").replace(/^\d+\s*\/\s*\d+\s*/, "").replace(/\s+/g, " ").trim().toLowerCase();
  const keyOf = (id: number | null | undefined, label: string) => (id && Number(id) > 0 ? `host:${Number(id)}` : norm(label));
  const fromKeys = new Set<string>(), fromLabels = new Set<string>();
  const normalized = edges.map((e) => {
    const fromKey = keyOf(e.fromHostId, e.from), toKey = keyOf(e.toHostId, e.to), fromLabel = norm(e.from), toLabel = norm(e.to);
    if (fromKey && toKey && fromKey !== toKey) {
      fromKeys.add(fromKey);
      if (fromLabel) fromLabels.add(fromLabel);
    }
    return { fromKey, toKey, toLabel };
  });
  return normalized.some((e) => !!e.fromKey && !!e.toKey && e.fromKey !== e.toKey && (fromKeys.has(e.toKey) || (!!e.toLabel && fromLabels.has(e.toLabel))));
}

export function SelfTestDialog({
  ruleId, ruleName, isUdpOnly, sourceLabel, targetLabel, nodeMeta, plannedSegments, open, onOpenChange,
}: {
  ruleId: number; ruleName: string; isUdpOnly?: boolean; sourceLabel?: string; targetLabel?: string;
  nodeMeta?: Record<string, any>; plannedSegments?: LinkTestPlannedSegment[];
  open: boolean; onOpenChange: (v: boolean) => void;
}) {
  const utils = trpc.useUtils();
  const [optimisticTesting, setOptimisticTesting] = useState(false);
  const [activeTestId, setActiveTestId] = useState<number | null>(null);
  const manualTestRef = useRef(false);
  const lastFailureToastKey = useRef("");

  const { data: latest } = trpc.rules.latestTest.useQuery(
    { ruleId, includeActive: optimisticTesting },
    { enabled: open, refetchInterval: adaptivePollingInterval(pollingInterval("interactive", open)), refetchOnWindowFocus: false },
  );
  const { data: linkTopology } = trpc.rules.linkTopology.useQuery(
    { ruleId },
    { enabled: open, staleTime: 10_000, refetchOnMount: "always", refetchOnWindowFocus: false },
  );
  const chainedFinalTargetIp = linkTopology?.isChained ? String(linkTopology.finalTargetIp || "").trim() : "";
  const { data: chainedTargetGeoRows } = trpc.rules.targetGeoBatch.useQuery(
    { targets: chainedFinalTargetIp ? [chainedFinalTargetIp] : [] },
    { enabled: open && !!linkTopology?.isChained && !!chainedFinalTargetIp, staleTime: 24 * 60 * 60 * 1000, refetchOnWindowFocus: false },
  );

  const resetManualState = () => { setOptimisticTesting(false); setActiveTestId(null); manualTestRef.current = false; };
  const startMutation = trpc.rules.startSelfTest.useMutation({
    onSuccess: (data) => {
      const nextTestId = Number(data?.id) || 0;
      if (nextTestId > 0) setActiveTestId(nextTestId);
      else resetManualState();
      utils.rules.latestTest.invalidate({ ruleId });
      utils.rules.linkTopology.invalidate({ ruleId });
    },
    onError: (e) => { resetManualState(); toast.error(e?.message || translateText("下发失败")); },
  });

  const status = latest?.status as string | undefined;
  const isServerTesting = status === "pending" || status === "running";
  const isTerminalStatus = !!status && !isServerTesting;
  const latestTestId = Number((latest as any)?.id) || 0;

  useEffect(() => { if (!open) resetManualState(); }, [open]);
  useEffect(() => {
    if (!optimisticTesting || !activeTestId || !isTerminalStatus || latestTestId < activeTestId) return;
    handoffManualTestResult(latest, (result) => utils.rules.latestTest.setData({ ruleId, includeActive: false }, result), () => setOptimisticTesting(false));
    void Promise.all([
      utils.rules.trafficSummary.invalidate(),
      utils.rules.tcpingSeries.invalidate({ ruleId }),
      utils.rules.probeStatistics.invalidate({ ruleId }),
      utils.rules.listPage.invalidate(),
      utils.rules.list.invalidate(),
    ]);
    setActiveTestId(null);
    if (status === "success") manualTestRef.current = false;
  }, [activeTestId, isTerminalStatus, latest, latestTestId, optimisticTesting, ruleId, status, utils]);
  useEffect(() => { if (startMutation.isError) { setOptimisticTesting(false); setActiveTestId(null); } }, [startMutation.isError]);

  const language = useLanguage();
  const isTesting = startMutation.isPending || optimisticTesting || isServerTesting;
  const isSuccess = status === "success";
  const awaitingNewTest = optimisticTesting && (!activeTestId || latestTestId < activeTestId);
  const parsedMessage = useMemo(() => parseLinkTestMessage(awaitingNewTest ? null : latest?.message), [awaitingNewTest, latest?.message]);
  const testSource = forwardGroupSelfTestSource(latest);
  const chained = useMemo(() => buildChainedTopologyView(linkTopology, chainedTargetGeoRows, nodeMeta), [chainedTargetGeoRows, language, linkTopology, nodeMeta]);

  const testSegments: LinkTestPlannedSegment[] | undefined = parsedMessage.kind === "port-entry-summary"
    ? undefined
    : chained.isChained
      ? chained.plannedSegments
      : testSource
        ? [{
          from: testSource.label,
          to: testSource.targetLabel || targetLabel || ruleName,
          fromHostId: testSource.hostId,
          toHostId: null,
          fromMeta: nodeMeta?.[String(testSource.hostId)],
          toMeta: nodeMeta?.[testSource.targetLabel || targetLabel || ruleName],
        }]
        : plannedSegments;

  const hasMultiHopChain = useMemo(() => {
    if (testSegments && hasConnectedMultiHop(testSegments)) return true;
    return hasConnectedMultiHop(parsedMessage.details.map((d) => {
      const parts = String(d.routeLabel || d.hopLabel || "").replace(/^第\s*\d+\s*跳\s*/, "").replace(/\s+/g, " ").trim().split(/\s*(?:->|→|=>|至|到)\s*/).map((p) => p.trim()).filter(Boolean);
      return { from: parts[0] || "", to: parts.slice(1).join(" -> "), fromHostId: d.fromHostId, toHostId: d.toHostId, hopIndex: d.hopIndex, hopCount: d.hopCount };
    }));
  }, [parsedMessage.details, testSegments]);

  const plannedSegmentCount = testSegments?.length || parsedMessage.details.length || 0;
  const probeDialogSizeClass = hasMultiHopChain || plannedSegmentCount >= 3 ? "sm:max-w-4xl" : plannedSegmentCount >= 2 ? "sm:max-w-3xl" : "sm:max-w-xl";

  useEffect(() => {
    if (!open) { lastFailureToastKey.current = ""; return; }
    if (!isTesting && manualTestRef.current && latest && !isSuccess && isTerminalStatus) {
      const failureReason = extractLinkTestFailureReason(parsedMessage);
      const key = `${ruleId}:${status}:${latest?.updatedAt || ""}:${failureReason}`;
      if (lastFailureToastKey.current !== key) {
        lastFailureToastKey.current = key;
        manualTestRef.current = false;
        toast.error(status === "timeout" ? translateText("转发链路自测超时") : translateText("转发链路自测失败"), {
          ...(failureReason ? { description: failureReason } : {}),
          duration: 5000,
        });
      }
    }
  }, [open, isTesting, isSuccess, isTerminalStatus, latest, latest?.updatedAt, parsedMessage, ruleId, status]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className={`${probeDialogSizeClass} min-w-0`}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><PulseIcon className="h-5 w-5" />{translateText("链路延迟")}</DialogTitle>
          <DialogDescription>{ruleName}</DialogDescription>
        </DialogHeader>

        {isUdpOnly && <p className="text-xs leading-5 text-muted-foreground">{translateText("UDP 延迟仅供参考，不代表实际延迟。")}</p>}
        {chained.isChained && linkTopology && (linkTopology.chainItems?.length ?? 0) >= 2 && (
          <ChainedRouteBanner items={linkTopology.chainItems} finalTarget={linkTopology.finalTarget} />
        )}

        <LinkTestProbeView
          parsed={parsedMessage}
          fallbackLatencyMs={!awaitingNewTest && typeof latest?.latencyMs === "number" && latest.latencyMs > 0 ? latest.latencyMs : null}
          isSuccess={isSuccess} isTesting={isTesting}
          sourceLabel={(chained.isChained && linkTopology?.sourceLabel) || testSource?.label || sourceLabel}
          targetLabel={(chained.isChained && linkTopology?.targetLabel) || targetLabel}
          nodeMeta={chained.nodeMeta} nodeTooltips={chained.nodeTooltips} plannedSegments={testSegments}
          ignorePlannedResultsWhenDetailsPresent compactFrom={3} roomyNodes mobileStacked wrapDesktopRows
        />

        <DialogFooter className="gap-2">
          <Button
            className="w-full min-w-0 gap-2 sm:w-auto sm:min-w-[112px]"
            disabled={isTesting}
            onClick={() => { manualTestRef.current = true; setOptimisticTesting(true); setActiveTestId(null); startMutation.mutate({ ruleId }); }}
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
