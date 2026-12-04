import { DatePicker } from "@cloudflare/kumo/components/date-picker";
import { CalendarBlankIcon } from "@phosphor-icons/react";
import { useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { getFormatLocale, t as translateText } from "@/i18n";
import { cn } from "@/lib/utils";

function padDatePart(value: number) {
  return String(value).padStart(2, "0");
}

export function formatDateInputValue(value: unknown) {
  if (!value) return "";
  const date = value instanceof Date ? value : new Date(String(value));
  const time = date.getTime();
  if (!Number.isFinite(time) || time <= 0) return "";
  return `${date.getFullYear()}-${padDatePart(date.getMonth() + 1)}-${padDatePart(date.getDate())}`;
}

export function parseDateInputValue(value: string) {
  const text = String(value || "").trim();
  if (!text) return null;
  const match = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(text);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(year, month - 1, day, 0, 0, 0, 0);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
  return date;
}

function formatPickerLabel(value: string) {
  const date = parseDateInputValue(value);
  if (!date) return "";
  return translateText("{0}年{1}月{2}日", [date.getFullYear(), padDatePart(date.getMonth() + 1), padDatePart(date.getDate())]);
}

type DatePickerInputProps = {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  align?: "start" | "end";
  className?: string;
  placeholder?: string;
  min?: string;
  max?: string;
  allowClear?: boolean;
};

export default function DatePickerInput({
  id,
  value,
  onChange,
  align = "start",
  className,
  placeholder = translateText("年/月/日"),
  min,
  max,
  allowClear = true,
}: DatePickerInputProps) {
  const selected = useMemo(() => parseDateInputValue(value), [value]);
  const minDate = useMemo(() => (min ? parseDateInputValue(min) : null), [min]);
  const maxDate = useMemo(() => (max ? parseDateInputValue(max) : null), [max]);
  const [open, setOpen] = useState(false);
  const [viewDate, setViewDate] = useState(() => selected || new Date());

  const disabledMatchers = useMemo(() => {
    const matchers: Array<{ before: Date } | { after: Date }> = [];
    if (minDate) matchers.push({ before: minDate });
    if (maxDate) matchers.push({ after: maxDate });
    return matchers.length ? matchers : undefined;
  }, [minDate, maxDate]);

  const inRange = (date: Date) => {
    const text = formatDateInputValue(date);
    return (!min || text >= min) && (!max || text <= max);
  };

  const commitDate = (date: Date) => {
    if (!inRange(date)) return;
    const next = new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, 0, 0);
    onChange(formatDateInputValue(next));
    setViewDate(next);
    setOpen(false);
  };

  const label = formatPickerLabel(value);
  const formatLocale = getFormatLocale();

  return (
    <div className={cn("relative", className)}>
      <Popover
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (next) setViewDate(selected || new Date());
        }}
      >
        <PopoverTrigger asChild>
          <button
            id={id}
            type="button"
            data-date-picker-trigger=""
            className="flex h-9 w-full items-center justify-between gap-2 rounded-lg bg-kumo-control px-3 py-1.5 text-left text-sm text-kumo-default ring-1 ring-kumo-line transition-shadow duration-150 hover:ring-kumo-interact focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-brand/45"
            aria-expanded={open}
          >
            <span className={label ? "truncate text-foreground" : "truncate text-muted-foreground"}>{label || placeholder}</span>
            <CalendarBlankIcon className="h-4 w-4 shrink-0 text-muted-foreground" />
          </button>
        </PopoverTrigger>
        <PopoverContent align={align} sideOffset={6} collisionPadding={12} className="w-fit p-3">
          <DatePicker
            mode="single"
            selected={selected ?? undefined}
            month={viewDate}
            onMonthChange={setViewDate}
            onChange={(date) => {
              if (date) commitDate(date);
            }}
            disabled={disabledMatchers}
            startMonth={minDate ?? undefined}
            endMonth={maxDate ?? undefined}
            weekStartsOn={1}
            formatters={{
              formatCaption: (date) => date.toLocaleDateString(formatLocale, { year: "numeric", month: "long" }),
              formatWeekdayName: (date) => date.toLocaleDateString(formatLocale, { weekday: "short" }),
            }}
          />
          <div className={`mt-3 grid gap-2 border-t border-kumo-hairline pt-2.5 ${allowClear ? "grid-cols-2" : "grid-cols-1"}`}>
            <Button type="button" size="sm" variant="outline" disabled={!inRange(new Date())} className="h-8" onClick={() => commitDate(new Date())}>
              {translateText("今天")}
            </Button>
            {allowClear && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 text-muted-foreground"
                onClick={() => {
                  onChange("");
                  setOpen(false);
                }}
              >
                {translateText("清除")}
              </Button>
            )}
          </div>
        </PopoverContent>
      </Popover>
    </div>
  );
}
