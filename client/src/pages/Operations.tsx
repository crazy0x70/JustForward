import { useMemo, useState } from "react";
import { t } from "@/i18n";
import { trpc } from "@/lib/trpc";
import DashboardLayout from "@/components/DashboardLayout";
import OperationsDateFilter from "@/components/OperationsDateFilter";
import OperationsPeriodSummary from "@/components/OperationsPeriodSummary";
import OperationsRefreshSelect from "@/components/OperationsRefreshSelect";
import Ranking, { operationsBytes as bytes } from "@/components/OperationsRanking";
import { SummaryMetricCard } from "@/components/SummaryMetricCard";
import { useOperationsRefresh } from "@/hooks/useOperationsRefresh";
import { operationsRefreshOptions } from "@/lib/operationsRefresh";
import UserSelect from "@/components/UserSelect";
import { useAuth } from "@/_core/hooks/useAuth";
import { useMotionEnabled } from "@/components/MotionPolicy";
import { Card, CardHeader, CardTitle, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { PulseIcon, WarningCircleIcon, ArrowLineDownIcon, ArrowLineUpIcon, ArrowsClockwiseIcon, HardDrivesIcon } from "@phosphor-icons/react";
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { operationsDate } from "@shared/operations";

export default function OperationsPage() {
  const { user } = useAuth();
  const motionEnabled = useMotionEnabled();
  const autoRefresh = useOperationsRefresh(user?.id);
  const refreshInterval = autoRefresh.interval;
  const refreshOptions = operationsRefreshOptions(refreshInterval);
  const [userScope, setUserScope] = useState("self");
  const today = operationsDate();
  const minimum = operationsDate(Date.now() / 1000 - 29 * 86400);
  const [from, setFrom] = useState(today);
  const [to, setTo] = useState(today);
  const [dates, setDates] = useState({ from: today, to: today });
  const scopeUserId: "self" | "all" | number = userScope === "self" || userScope === "all" ? userScope : Number(userScope);
  const scopedDates = { ...dates, userId: scopeUserId };
  const overview = trpc.operations.overview.useQuery(scopedDates, refreshOptions);
  const utils = trpc.useUtils();
  const refresh = () => { void utils.operations.invalidate(); };
  const trend = useMemo(() => (overview.data?.trend || []).map((row: any) => ({ ...row, date: operationsDate(Number(row.dayStart)), bytesIn: Number(row.bytesIn), bytesOut: Number(row.bytesOut) })), [overview.data]);
  const totalIn = trend.reduce((sum: number, row: any) => sum + row.bytesIn, 0);
  const totalOut = trend.reduce((sum: number, row: any) => sum + row.bytesOut, 0);
  const online = (overview.data?.current || []).filter((row: any) => row.isOnline === true || Number(row.isOnline) === 1).reduce((sum: number, row: any) => sum + Number(row.count), 0);
  const hostCount = (overview.data?.current || []).reduce((sum: number, row: any) => sum + Number(row.count), 0);
  const cards = [
    { title: t("入向流量"), value: bytes(totalIn), icon: ArrowLineDownIcon, direction: "inbound" as const },
    { title: t("出向流量"), value: bytes(totalOut), icon: ArrowLineUpIcon, direction: "outbound" as const },
    { title: t("总流量"), value: bytes(totalIn + totalOut), icon: PulseIcon },
    { title: t("当前在线主机"), value: `${online}/${hostCount}`, icon: HardDrivesIcon, hint: t("实时状态，不随日期范围变化") },
  ];

  return (
    <DashboardLayout>
      <div className="w-full min-w-0 space-y-6">
        <div className="pearl-page-header">
          <div>
            <h1 className="text-xl font-semibold sm:text-2xl">{t("运维看板")}</h1>
            <OperationsPeriodSummary {...dates} />
          </div>
          <div className="pearl-toolbar flex flex-wrap items-center gap-2">
            <OperationsRefreshSelect seconds={autoRefresh.seconds} onChange={autoRefresh.onChange} />
            <Button variant="outline" onClick={refresh} disabled={overview.isFetching}>
              <ArrowsClockwiseIcon className="size-4" />
              {t("刷新")}
            </Button>
          </div>
        </div>
        {(import.meta as any).env?.VITE_JUSTFORWARD_DEV_PANEL === "1" && (
          <p className="rounded-lg border border-primary/20 bg-primary/5 px-4 py-2 text-sm text-muted-foreground">
            {t("本地演示数据，不代表真实流量或 IP 位置。")}
          </p>
        )}
        <OperationsDateFilter
          from={from}
          to={to}
          minimum={minimum}
          today={today}
          onFromChange={setFrom}
          onToChange={setTo}
          onApply={() => { setDates({ from, to }); }}
          onToday={() => { const value = operationsDate(); setFrom(value); setTo(value); setDates({ from: value, to: value }); }}
          onMonth={() => { setFrom(minimum); setTo(today); setDates({ from: minimum, to: today }); }}
        >
          <div className="min-w-0 space-y-2 lg:w-56">
            <Label htmlFor="operations-user" className="block leading-5">{t("用户")}</Label>
            <UserSelect
              id="operations-user"
              className="h-9"
              value={userScope}
              excludeUserId={user?.id}
              specialOptions={[{ value: "all", label: t("所有用户") }, { value: "self", label: t("管理员") }]}
              onValueChange={value => { setUserScope(value); }}
            />
          </div>
        </OperationsDateFilter>
        {overview.error && (
          <div role="alert" className="flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive">
            <WarningCircleIcon className="size-4 shrink-0" />
            {overview.error.message}
          </div>
        )}
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          {cards.map(card => <SummaryMetricCard key={card.title} {...card} value={overview.isLoading ? "—" : card.value} />)}
        </div>
        <Card>
          <CardHeader>
            <CardTitle className="text-base">{t("流量趋势")}</CardTitle>
            <p className="text-xs text-muted-foreground">
              {overview.data?.since
                ? t("数据自 {0} 起积累，升级前的历史不会补算。", [operationsDate(Number(overview.data.since))])
                : t("数据将在接收流量上报后开始积累。")}
            </p>
          </CardHeader>
          <CardContent>
            <div className="h-64 min-w-0 overflow-hidden">
              {trend.length ? (
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={trend}>
                    <CartesianGrid strokeDasharray="3 3" stroke="var(--color-kumo-hairline)" vertical={false} />
                    <XAxis
                      dataKey="date"
                      tick={{ fontSize: 11, fill: "var(--text-color-kumo-subtle)" }}
                      axisLine={{ stroke: "var(--color-kumo-hairline)" }}
                      tickLine={false}
                    />
                    <YAxis
                      tickFormatter={bytes}
                      width={80}
                      tick={{ fontSize: 11, fill: "var(--text-color-kumo-subtle)" }}
                      axisLine={{ stroke: "var(--color-kumo-hairline)" }}
                      tickLine={false}
                    />
                    <Tooltip
                      formatter={value => bytes(value)}
                      contentStyle={{
                        backgroundColor: "var(--color-kumo-overlay)",
                        borderColor: "var(--color-kumo-line)",
                        borderRadius: "0.5rem",
                        color: "var(--text-color-kumo-default)",
                      }}
                      labelStyle={{ color: "var(--text-color-kumo-subtle)" }}
                    />
                    <Area isAnimationActive={motionEnabled} type="monotone" dataKey="bytesIn" name={t("入向流量")} stroke="var(--chart-1)" fill="var(--chart-1)" fillOpacity={0.15} />
                    <Area isAnimationActive={motionEnabled} type="monotone" dataKey="bytesOut" name={t("出向流量")} stroke="var(--chart-2)" fill="var(--chart-2)" fillOpacity={0.12} />
                  </AreaChart>
                </ResponsiveContainer>
              ) : (
                <div className="flex h-full items-center justify-center text-sm text-muted-foreground">{t("暂无数据")}</div>
              )}
            </div>
          </CardContent>
        </Card>
        <div className="grid items-start gap-4 md:grid-cols-2 xl:grid-cols-4">
          <Ranking title={t("用户流量排行")} rows={overview.data?.users || []} />
          <Ranking title={t("主机流量排行")} rows={overview.data?.hosts || []} />
          <Ranking title={t("规则流量排行")} rows={overview.data?.rules || []} ruleLabels />
          <Ranking title={t("资源流量排行")} rows={overview.data?.resources || []} />
        </div>
      </div>
    </DashboardLayout>
  );
}
