import type { ReactNode } from "react";
import { createKumoToastManager, type KumoToastManagerAddOptions } from "@cloudflare/kumo/components/toast";
import { translateErrorNotificationText, translateNotificationText } from "../i18n/messages";

export const kumoToastManager = createKumoToastManager();

type KumoVariant = NonNullable<KumoToastManagerAddOptions<any>["variant"]>;

export interface ExternalToastOptions {
  id?: string | number;
  description?: ReactNode;
  duration?: number;
  dismissible?: boolean;
  onDismiss?: () => void;
  onAutoClose?: () => void;
  onClose?: () => void;
  action?: { label: ReactNode; onClick: () => void };
}

type PromiseToastOptions<T> = {
  loading: ReactNode;
  success: ReactNode | ((data: T) => ReactNode);
  error: ReactNode | ((error: unknown) => ReactNode);
  description?: ReactNode;
  duration?: number;
};

const activeToastIds = new Set<string>();
let customToastCounter = 0;

const translateMaybe = (value: ReactNode, isError = false): ReactNode =>
  typeof value !== "string" ? value : isError ? translateErrorNotificationText(value) : translateNotificationText(value);

const mapTimeout = (duration?: number): number | undefined =>
  duration === undefined ? undefined : duration === Infinity || duration <= 0 ? 0 : duration;

const closeHandler = (id: string | undefined, options?: ExternalToastOptions) => () => {
  if (id) activeToastIds.delete(id);
  options?.onClose?.();
  options?.onDismiss?.();
  options?.onAutoClose?.();
};

function dispatchToast(message: ReactNode, variant: KumoVariant, options?: ExternalToastOptions, isError = false): string {
  const id = options?.id !== undefined ? String(options.id) : undefined;
  const timeout = mapTimeout(options?.duration);
  const description = options?.description !== undefined ? translateMaybe(options.description, isError) : undefined;
  const payload: KumoToastManagerAddOptions<any> = {
    ...(id ? { id } : {}),
    variant,
    title: translateMaybe(message, isError),
    ...(description !== undefined ? { description } : {}),
    ...(timeout !== undefined ? { timeout } : {}),
    ...(options?.action ? { actions: [{ children: options.action.label, onClick: options.action.onClick, size: "sm" as const, variant: "secondary" as const }] } : {}),
    onClose: closeHandler(id, options),
  };
  if (id && activeToastIds.has(id)) { kumoToastManager.update(id, payload); return id; }
  const createdId = String(kumoToastManager.add(payload) ?? id ?? "");
  if (createdId) activeToastIds.add(createdId);
  return createdId;
}

function toastFn(message: ReactNode, options?: ExternalToastOptions): string {
  return dispatchToast(message, "default", options, false);
}

toastFn.success = (message: ReactNode, options?: ExternalToastOptions) => dispatchToast(message, "success", options, false);
toastFn.error = (message: ReactNode, options?: ExternalToastOptions) => dispatchToast(message, "error", options, true);
toastFn.info = (message: ReactNode, options?: ExternalToastOptions) => dispatchToast(message, "info", options, false);
toastFn.warning = (message: ReactNode, options?: ExternalToastOptions) => dispatchToast(message, "warning", options, false);
toastFn.loading = (message: ReactNode, options?: ExternalToastOptions) => dispatchToast(message, "info", { duration: Infinity, ...options }, false);
toastFn.message = (message: ReactNode, options?: ExternalToastOptions) => dispatchToast(message, "default", options, false);

toastFn.custom = (renderFn: (id: string) => ReactNode, options?: ExternalToastOptions): string => {
  const id = options?.id !== undefined ? String(options.id) : `custom-toast-${++customToastCounter}`;
  const timeout = mapTimeout(options?.duration);
  const payload: KumoToastManagerAddOptions<any> = {
    id, variant: "default", content: renderFn(id),
    ...(timeout !== undefined ? { timeout } : {}),
    onClose: closeHandler(id, options),
  };
  if (activeToastIds.has(id)) { kumoToastManager.update(id, payload); return id; }
  activeToastIds.add(id);
  kumoToastManager.add(payload);
  return id;
};

toastFn.dismiss = (id?: string | number): void => {
  if (id !== undefined) { const key = String(id); activeToastIds.delete(key); kumoToastManager.close(key); return; }
  activeToastIds.clear();
  kumoToastManager.close();
};

toastFn.promise = <T,>(promise: Promise<T>, options: PromiseToastOptions<T>): Promise<T> => {
  const timeout = mapTimeout(options.duration);
  const buildEntry = (node: ReactNode, variant: KumoVariant, isError: boolean, fixedTimeout?: number): KumoToastManagerAddOptions<any> => {
    const translated = translateMaybe(node, isError);
    const t = fixedTimeout ?? timeout;
    return { variant, title: typeof translated === "string" ? translated : undefined, content: typeof node === "string" ? undefined : node, ...(t !== undefined ? { timeout: t } : {}) };
  };
  return kumoToastManager.promise(promise, {
    loading: buildEntry(options.loading, "info", false, 0),
    success: (data: T) => buildEntry(typeof options.success === "function" ? options.success(data) : options.success, "success", false),
    error: (err: Error) => buildEntry(typeof options.error === "function" ? options.error(err) : options.error, "error", true),
  }) as Promise<T>;
};

export const toast = toastFn;
