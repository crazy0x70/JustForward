import { useEffect, useLayoutEffect, useMemo, useState, type DependencyList, type RefObject } from "react";
import type { TableColumn } from "@shared/tableLayout";

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

export const AUTO_FIT_BREATHING_PX = 16;
export const AUTO_FIT_CHANGE_THRESHOLD_PX = 2;

export function clampAutoFitWidth(
  measuredWidth: number,
  column: Pick<TableColumn, "width" | "max">,
  breathingPx = AUTO_FIT_BREATHING_PX,
): number {
  if (!Number.isFinite(measuredWidth) || measuredWidth <= 0) return column.width;
  const target = Math.ceil(measuredWidth + breathingPx);
  return Math.min(column.max, Math.max(column.width, target));
}

export function resolveEffectiveColumns<T extends TableColumn<string>>(
  columns: readonly T[],
  userWidths: Partial<Record<string, number>>,
  autoWidths: Partial<Record<string, number>>,
): T[] {
  return columns.map((col) => {
    const userWidth = userWidths[col.id];
    const autoWidth = autoWidths[col.id];
    const resolved = userWidth !== undefined
      ? Math.min(col.max, Math.max(col.min, Math.round(userWidth)))
      : autoWidth !== undefined
        ? Math.min(col.max, Math.max(col.width, Math.round(autoWidth)))
        : col.width;
    return resolved === col.width ? col : { ...col, width: resolved };
  });
}

export function mergeAutoFitWidths(
  previous: Record<string, number>,
  measured: Record<string, number>,
  columns: readonly Pick<TableColumn, "id" | "width">[],
  thresholdPx = AUTO_FIT_CHANGE_THRESHOLD_PX,
): Record<string, number> {
  const defaultById = new Map(columns.map((col) => [col.id, col.width]));
  let changed = false;
  for (const [id, nextWidth] of Object.entries(measured)) {
    const baseline = previous[id] ?? defaultById.get(id) ?? nextWidth;
    if (Math.abs(nextWidth - baseline) > thresholdPx) {
      changed = true;
      break;
    }
  }
  if (!changed) {
    for (const id of Object.keys(previous)) {
      if (!(id in measured)) {
        changed = true;
        break;
      }
    }
  }
  return changed ? measured : previous;
}

export function measureTableAutoFitWidths<T extends TableColumn<string>>(
  table: HTMLTableElement,
  columns: readonly T[],
  userWidths: Partial<Record<string, number>>,
): Record<string, number> | null {
  const columnsToMeasure = columns.filter((col) => userWidths[col.id] === undefined);
  if (columnsToMeasure.length === 0) return {};

  const prevTableLayout = table.style.tableLayout;
  const prevTableWidth = table.style.width;
  const prevAutofitAttr = table.dataset.autofitMeasure;

  const cols = Array.from(table.querySelectorAll<HTMLTableColElement>("col[data-autofit-col]"));
  const prevColWidths = cols.map((el) => ({ el, width: el.style.width }));

  const measured: Record<string, number> = {};
  let measuredAnyPositive = false;

  try {
    table.dataset.autofitMeasure = "1";
    table.style.tableLayout = "auto";
    table.style.width = "max-content";

    for (const colEl of cols) {
      const colId = colEl.dataset.autofitCol;
      if (!colId) continue;
      const userWidth = userWidths[colId];
      colEl.style.width = userWidth !== undefined ? `${userWidth}px` : "auto";
    }

    for (const col of columnsToMeasure) {
      const escapedId = typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(col.id)
        : col.id.replace(/["\\]/g, "\\$&");
      const th = table.querySelector<HTMLTableCellElement>(`th[data-col-id="${escapedId}"]`);
      if (!th) continue;
      const rectWidth = th.getBoundingClientRect().width;
      if (rectWidth > 0) {
        measuredAnyPositive = true;
        measured[col.id] = clampAutoFitWidth(rectWidth, col);
      }
    }
  } finally {
    for (const { el, width } of prevColWidths) {
      el.style.width = width;
    }
    table.style.tableLayout = prevTableLayout || "fixed";
    table.style.width = prevTableWidth;
    if (prevAutofitAttr === undefined) {
      delete table.dataset.autofitMeasure;
    } else {
      table.dataset.autofitMeasure = prevAutofitAttr;
    }
  }

  return measuredAnyPositive ? measured : null;
}

export type UseAutoFitTableColumnsOptions<T extends TableColumn<string>> = {
  tableRef: RefObject<HTMLTableElement | null>;
  columns: readonly T[];
  userWidths: Partial<Record<T["id"], number>>;
  deps?: DependencyList;
};

export function useAutoFitTableColumns<T extends TableColumn<string>>({
  tableRef,
  columns,
  userWidths,
  deps = [],
}: UseAutoFitTableColumnsOptions<T>): T[] {
  const [autoWidths, setAutoWidths] = useState<Record<string, number>>({});

  const columnsKey = useMemo(
    () => columns.map((col) => `${col.id}:${col.width}:${col.min}:${col.max}`).join("|"),
    [columns],
  );
  const userWidthsKey = useMemo(
    () => Object.entries(userWidths)
      .filter(([, value]) => value !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([id, value]) => `${id}:${value}`)
      .join("|"),
    [userWidths],
  );

  useIsomorphicLayoutEffect(() => {
    const table = tableRef.current;
    if (!table || columns.length === 0) return;

    const measure = () => {
      const measured = measureTableAutoFitWidths(table, columns, userWidths);
      if (measured === null) return false;
      setAutoWidths((previous) => mergeAutoFitWidths(previous, measured, columns));
      return true;
    };

    if (measure()) return;
    if (typeof ResizeObserver === "undefined") return;

    const observer = new ResizeObserver(() => {
      if (measure()) observer.disconnect();
    });
    observer.observe(table);
    return () => observer.disconnect();
  }, [tableRef, columnsKey, userWidthsKey, ...deps]);

  return useMemo(
    () => resolveEffectiveColumns(columns, userWidths, autoWidths),
    [columns, userWidths, autoWidths],
  );
}
