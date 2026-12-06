import { Fragment } from "react";
import { ArrowRightIcon, GitBranchIcon } from "@phosphor-icons/react";
import { t as translateText } from "@/i18n";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

export type ChainedRouteHopItem = {
  ruleId: number;
  ruleName: string;
  routeType: "tunnel" | "port" | "chain" | "group";
  sourcePort: number;
  targetIp: string;
  targetPort: number;
};

export type ChainedNodeTooltipPayload = {
  title: string;
  lines: string[];
  items?: Array<{
    kind: "cross" | "same-virtual" | "same-dnat";
    routeType: ChainedRouteHopItem["routeType"];
    ruleName: string;
    sourcePort: number;
    targetAddr: string;
    hostLabel?: string;
  }>;
};

function routeTypeLabel(routeType: ChainedRouteHopItem["routeType"]) {
  if (routeType === "tunnel") return translateText("隧道转发");
  if (routeType === "chain") return translateText("转发链");
  if (routeType === "group") return translateText("转发组");
  return translateText("端口转发");
}

export function formatChainedNodeTooltipLines(payload: ChainedNodeTooltipPayload | null | undefined): string[] {
  if (!payload) return [];
  if (Array.isArray(payload.items) && payload.items.length > 0) {
    return payload.items.map((item) => {
      const typeLabel = routeTypeLabel(item.routeType);
      if (item.kind === "same-virtual") {
        return translateText("{0} · {1} :{2} → {3}", [
          item.hostLabel || "",
          typeLabel,
          item.sourcePort,
          item.targetAddr,
        ]);
      }
      if (item.kind === "same-dnat") {
        return translateText("本机串联 {0}：{1} (:{2} → {3})", [
          typeLabel,
          item.ruleName,
          item.sourcePort,
          item.targetAddr,
        ]);
      }
      return translateText("{0}：{1} (:{2} → {3})", [
        typeLabel,
        item.ruleName,
        item.sourcePort,
        item.targetAddr,
      ]);
    });
  }
  return Array.isArray(payload.lines) ? payload.lines : [];
}

function routeTypeBadgeClass(routeType: ChainedRouteHopItem["routeType"]) {
  if (routeType === "tunnel") {
    return "border-primary/30 bg-primary/10 text-primary";
  }
  return "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400";
}

export function ChainedRouteBanner({
  items,
  finalTarget,
  className,
}: {
  items: readonly ChainedRouteHopItem[];
  finalTarget?: string | null;
  className?: string;
}) {
  if (!items || items.length < 2) return null;
  const targetText = String(finalTarget || "").trim();
  return (
    <div
      data-chained-route-banner="true"
      className={cn(
        "rounded-lg border border-border/70 bg-muted/25 px-3 py-2 text-xs leading-5",
        className,
      )}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="inline-flex shrink-0 items-center gap-1 font-medium text-muted-foreground">
          <GitBranchIcon className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
          {translateText("串联链路")}
        </span>
        {items.map((item, index) => (
          <Fragment key={`${item.ruleId}-${index}`}>
            {index > 0 ? (
              <ArrowRightIcon className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />
            ) : null}
            <span className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-md border border-border/60 bg-background/90 px-2 py-0.5">
              <Badge
                variant="outline"
                className={cn("h-4 shrink-0 rounded px-1 text-[10px] font-medium leading-none", routeTypeBadgeClass(item.routeType))}
              >
                {routeTypeLabel(item.routeType)}
              </Badge>
              <span className="max-w-[11rem] truncate font-medium text-foreground" title={item.ruleName}>
                {item.ruleName}
              </span>
              {index > 0 && item.sourcePort > 0 ? (
                <span className="shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
                  :{item.sourcePort}
                </span>
              ) : null}
            </span>
          </Fragment>
        ))}
        {targetText ? (
          <>
            <ArrowRightIcon className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span
              className="inline-flex max-w-full items-center rounded-md border border-border/60 bg-background/90 px-2 py-0.5 font-mono text-[11px] text-muted-foreground tabular-nums"
              title={targetText}
            >
              <span className="truncate">{targetText}</span>
            </span>
          </>
        ) : null}
      </div>
    </div>
  );
}
