import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { TableColumn } from "@shared/tableLayout";

export type LocalTableWidths<Id extends string = string> = Partial<Record<Id, number>>;

function sanitizeWidths<Id extends string>(
  raw: unknown,
  definitions: readonly TableColumn<Id>[],
): LocalTableWidths<Id> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const source = raw as Record<string, unknown>;
  const widths: LocalTableWidths<Id> = {};
  for (const column of definitions) {
    const value = source[column.id];
    if (typeof value === "number" && Number.isFinite(value)) {
      widths[column.id] = Math.max(column.min, Math.min(column.max, Math.round(value)));
    }
  }
  return widths;
}

function readStoredWidths<Id extends string>(
  storageKey: string,
  definitions: readonly TableColumn<Id>[],
): LocalTableWidths<Id> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw || raw.length > 16_384) return {};
    return sanitizeWidths(JSON.parse(raw), definitions);
  } catch {
    return {};
  }
}

function writeStoredWidths(storageKey: string, widths: Record<string, number | undefined>) {
  if (typeof window === "undefined") return;
  try {
    if (Object.keys(widths).length === 0) {
      window.localStorage.removeItem(storageKey);
    } else {
      window.localStorage.setItem(storageKey, JSON.stringify(widths));
    }
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

export function useLocalTableLayout<Id extends string>(
  storageKey: string,
  definitions: readonly TableColumn<Id>[],
) {
  const loadedKeyRef = useRef(storageKey);
  const [widths, setWidths] = useState<LocalTableWidths<Id>>(() => readStoredWidths(storageKey, definitions));

  useEffect(() => {
    if (loadedKeyRef.current === storageKey) return;
    loadedKeyRef.current = storageKey;
    setWidths(readStoredWidths(storageKey, definitions));
  }, [storageKey, definitions]);

  const setColumnWidth = useCallback((id: Id, width: number) => {
    const column = definitions.find((item) => item.id === id);
    if (!column || !Number.isFinite(width)) return;
    const clamped = Math.max(column.min, Math.min(column.max, Math.round(width)));
    setWidths((prev) => {
      if (prev[id] === clamped) return prev;
      const next: LocalTableWidths<Id> = { ...prev, [id]: clamped };
      writeStoredWidths(storageKey, next);
      return next;
    });
  }, [storageKey, definitions]);

  const resetColumnWidth = useCallback((id: Id) => {
    setWidths((prev) => {
      if (prev[id] === undefined) return prev;
      const next: LocalTableWidths<Id> = { ...prev };
      delete next[id];
      writeStoredWidths(storageKey, next);
      return next;
    });
  }, [storageKey]);

  const reset = useCallback(() => {
    setWidths((prev) => {
      if (Object.keys(prev).length === 0) return prev;
      writeStoredWidths(storageKey, {});
      return {};
    });
  }, [storageKey]);

  const columns = useMemo<TableColumn<Id>[]>(
    () => definitions.map((column) => (
      widths[column.id] !== undefined
        ? { ...column, width: widths[column.id]! }
        : { ...column }
    )),
    [definitions, widths],
  );

  return {
    widths,
    columns,
    setColumnWidth,
    resetColumnWidth,
    reset,
  };
}
