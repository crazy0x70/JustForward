import type { ReactNode } from "react";
import {
  createKumoToastManager,
  type KumoToastManagerAddOptions,
} from "@cloudflare/kumo/components/toast";
import {
  translateErrorNotificationText,
  translateNotificationText,
} from "../i18n/messages";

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
  action?: {
    label: ReactNode;
    onClick: () => void;
  };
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

function translateMaybe(value: ReactNode, isError = false): ReactNode {
  if (typeof value !== "string") return value;
  return isError
    ? translateErrorNotificationText(value)
    : translateNotificationText(value);
}

function mapTimeout(duration?: number): number | undefined {
  if (duration === undefined) return undefined;
  if (duration === Infinity || duration <= 0) return 0;
  return duration;
}

function dispatchToast(
  message: ReactNode,
  variant: KumoVariant,
  options?: ExternalToastOptions,
  isError = false,
): string {
  const translatedTitle = translateMaybe(message, isError);
  const translatedDescription =
    options?.description !== undefined
      ? translateMaybe(options.description, isError)
      : undefined;
  const id = options?.id !== undefined ? String(options.id) : undefined;
  const timeout = mapTimeout(options?.duration);
  const handleClose = () => {
    if (id) activeToastIds.delete(id);
    options?.onClose?.();
    options?.onDismiss?.();
    options?.onAutoClose?.();
  };

  const payload: KumoToastManagerAddOptions<any> = {
    ...(id ? { id } : {}),
    variant,
    title: translatedTitle,
    ...(translatedDescription !== undefined
      ? { description: translatedDescription }
      : {}),
    ...(timeout !== undefined ? { timeout } : {}),
    ...(options?.action
      ? {
          actions: [
            {
              children: options.action.label,
              onClick: options.action.onClick,
              size: "sm" as const,
              variant: "secondary" as const,
            },
          ],
        }
      : {}),
    onClose: handleClose,
  };

  if (id && activeToastIds.has(id)) {
    kumoToastManager.update(id, payload);
    return id;
  }

  const createdId = String(kumoToastManager.add(payload) ?? id ?? "");
  if (createdId) activeToastIds.add(createdId);
  return createdId;
}

function toastFn(message: ReactNode, options?: ExternalToastOptions): string {
  return dispatchToast(message, "default", options, false);
}

toastFn.success = (message: ReactNode, options?: ExternalToastOptions): string =>
  dispatchToast(message, "success", options, false);

toastFn.error = (message: ReactNode, options?: ExternalToastOptions): string =>
  dispatchToast(message, "error", options, true);

toastFn.info = (message: ReactNode, options?: ExternalToastOptions): string =>
  dispatchToast(message, "info", options, false);

toastFn.warning = (message: ReactNode, options?: ExternalToastOptions): string =>
  dispatchToast(message, "warning", options, false);

toastFn.loading = (message: ReactNode, options?: ExternalToastOptions): string =>
  dispatchToast(
    message,
    "info",
    { duration: Infinity, ...options },
    false,
  );

toastFn.message = (message: ReactNode, options?: ExternalToastOptions): string =>
  dispatchToast(message, "default", options, false);

toastFn.custom = (
  renderFn: (id: string) => ReactNode,
  options?: ExternalToastOptions,
): string => {
  const id =
    options?.id !== undefined
      ? String(options.id)
      : `custom-toast-${++customToastCounter}`;
  const timeout = mapTimeout(options?.duration);
  const payload: KumoToastManagerAddOptions<any> = {
    id,
    variant: "default",
    content: renderFn(id),
    ...(timeout !== undefined ? { timeout } : {}),
    onClose: () => {
      activeToastIds.delete(id);
      options?.onClose?.();
      options?.onDismiss?.();
      options?.onAutoClose?.();
    },
  };

  if (activeToastIds.has(id)) {
    kumoToastManager.update(id, payload);
    return id;
  }

  activeToastIds.add(id);
  kumoToastManager.add(payload);
  return id;
};

toastFn.dismiss = (id?: string | number): void => {
  if (id !== undefined) {
    const key = String(id);
    activeToastIds.delete(key);
    kumoToastManager.close(key);
    return;
  }
  activeToastIds.clear();
  kumoToastManager.close();
};

toastFn.promise = <T,>(
  promise: Promise<T>,
  options: PromiseToastOptions<T>,
): Promise<T> => {
  const timeout = mapTimeout(options.duration);
  const toTitle = (node: ReactNode, isError = false): string | undefined => {
    const translated = translateMaybe(node, isError);
    return typeof translated === "string" ? translated : undefined;
  };
  return kumoToastManager.promise(promise, {
    loading: {
      variant: "info" as const,
      title: toTitle(options.loading, false),
      content: typeof options.loading === "string" ? undefined : options.loading,
      timeout: 0,
    },
    success: (data: T): KumoToastManagerAddOptions<any> => {
      const resolved =
        typeof options.success === "function"
          ? options.success(data)
          : options.success;
      return {
        variant: "success",
        title: toTitle(resolved, false),
        content: typeof resolved === "string" ? undefined : resolved,
        ...(timeout !== undefined ? { timeout } : {}),
      };
    },
    error: (err: Error): KumoToastManagerAddOptions<any> => {
      const resolved =
        typeof options.error === "function"
          ? options.error(err)
          : options.error;
      return {
        variant: "error",
        title: toTitle(resolved, true),
        content: typeof resolved === "string" ? undefined : resolved,
        ...(timeout !== undefined ? { timeout } : {}),
      };
    },
  }) as Promise<T>;
};

export const toast = toastFn;
