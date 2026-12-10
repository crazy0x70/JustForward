import { useMemo } from "react";
import { t as translateText } from "@/i18n";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { cn } from "@/lib/utils";

export type HostMultiSelectOption = {
  id: number;
  name: string;
  ip?: string | null;
  ipv4?: string | null;
  ipv6?: string | null;
  entryIp?: string | null;
  isOnline?: boolean | null;
};

function hostPrimaryIp(host?: HostMultiSelectOption | null): string {
  if (!host) return "-";
  return String(host.entryIp || host.ipv4 || host.ip || host.ipv6 || "-").trim() || "-";
}

export function HostMultiSelect({
  hosts,
  value,
  onChange,
  disabledHostIds,
  disabledReason,
  emptyLabel,
  placeholder,
}: {
  hosts: HostMultiSelectOption[];
  value: number[];
  onChange: (nextIds: number[]) => void;
  disabledHostIds?: Set<number>;
  disabledReason?: string;
  emptyLabel?: string;
  placeholder?: string;
}) {
  const selectedSet = useMemo(() => new Set(value), [value]);

  const toggleHost = (hostId: number) => {
    if (selectedSet.has(hostId)) {
      onChange(value.filter((id) => id !== hostId));
    } else {
      onChange([...value, hostId]);
    }
  };

  const selectableHosts = useMemo(
    () => hosts.filter((h) => !disabledHostIds?.has(Number(h.id))),
    [hosts, disabledHostIds],
  );

  return (
    <div className="overflow-hidden rounded-lg border border-kumo-line bg-kumo-control">
      {(selectableHosts.length > 0 || placeholder) && (
        <div className="flex items-center justify-between gap-2 border-b border-kumo-hairline bg-kumo-recessed px-3 py-1.5 text-xs text-kumo-subtle">
          <span className="tabular-nums">
            {value.length > 0
              ? translateText("已选 {0} 台", [value.length])
              : (placeholder || translateText("请选择主机（可多选）"))}
          </span>
          {selectableHosts.length > 1 && (
            <div className="flex shrink-0 items-center gap-2.5">
              {value.length < selectableHosts.length && (
                <button
                  type="button"
                  className="font-medium text-primary transition-colors hover:underline"
                  onClick={() => onChange(selectableHosts.map((h) => Number(h.id)))}
                >
                  {translateText("全选")}
                </button>
              )}
              {value.length > 0 && (
                <button
                  type="button"
                  className="text-kumo-subtle transition-colors hover:text-kumo-strong hover:underline"
                  onClick={() => onChange([])}
                >
                  {translateText("清空")}
                </button>
              )}
            </div>
          )}
        </div>
      )}
      <div className="max-h-44 space-y-1 overflow-y-auto p-1.5">
        {hosts.length === 0 ? (
          <div className="py-4 text-center text-xs text-kumo-subtle">
            {emptyLabel || translateText("暂无可用主机")}
          </div>
        ) : (
          hosts.map((host) => {
            const hid = Number(host.id);
            const checked = selectedSet.has(hid);
            const isDisabled = !checked && !!disabledHostIds?.has(hid);
            const primaryIp = hostPrimaryIp(host);
            return (
              <div
                key={hid}
                role="checkbox"
                aria-checked={checked}
                aria-disabled={isDisabled || undefined}
                tabIndex={isDisabled ? -1 : 0}
                onClick={() => {
                  if (!isDisabled) toggleHost(hid);
                }}
                onKeyDown={(event) => {
                  if (isDisabled) return;
                  if (event.key === " " || event.key === "Enter") {
                    event.preventDefault();
                    toggleHost(hid);
                  }
                }}
                className={cn(
                  "flex select-none items-center justify-between gap-2.5 rounded-md px-2.5 py-2 text-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-kumo-brand/45",
                  isDisabled
                    ? "cursor-not-allowed opacity-50"
                    : checked
                      ? "cursor-pointer bg-primary/10 text-kumo-strong"
                      : "cursor-pointer text-kumo-default hover:bg-kumo-tint",
                )}
              >
                <span className="flex min-w-0 items-center gap-2.5">
                  <span className="pointer-events-none inline-flex shrink-0 items-center" aria-hidden="true">
                    <Checkbox
                      aria-label={host.name}
                      checked={checked}
                      disabled={isDisabled}
                    />
                  </span>
                  <span className={cn("h-2 w-2 shrink-0 rounded-full", host.isOnline ? "bg-emerald-500" : "bg-destructive/80")} />
                  <span className="truncate font-medium" title={host.name}>{host.name}</span>
                </span>
                <span className="flex max-w-[45%] shrink-0 items-center gap-1.5">
                  {isDisabled && disabledReason ? (
                    <Badge variant="outline" className="px-1.5 py-0 text-[11px] font-normal">
                      {disabledReason}
                    </Badge>
                  ) : (
                    <span className="truncate font-mono text-xs tabular-nums text-kumo-subtle" title={primaryIp}>{primaryIp}</span>
                  )}
                </span>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
