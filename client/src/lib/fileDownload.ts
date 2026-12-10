import { t as translateText } from "@/i18n";

export type TextDownloadFile = { filename: string; content: string; mimeType?: string };
type DownloadLink = { href: string; download: string; rel: string; style: { display: string }; click: () => void };
export type FileDownloadMethod = "blob" | "data";
export type FileDownloadRuntime = {
  createBlob: (content: string, mimeType: string) => unknown;
  createObjectUrl: (blob: unknown) => string;
  revokeObjectUrl: (url: string) => void;
  createLink: () => DownloadLink;
  appendLink: (link: DownloadLink) => void;
  removeLink: (link: DownloadLink) => void;
  schedule: (callback: () => void, delayMs: number) => unknown;
};

export const DOWNLOAD_LINK_CLEANUP_DELAY_MS = 1_000;
export const DOWNLOAD_OBJECT_URL_REVOKE_DELAY_MS = 60_000;
export const MAX_DATA_URL_FALLBACK_LENGTH = 512 * 1024;

const safeRun = (fn: () => void) => { try { fn(); } catch {} };

function normalizeDownloadMimeType(mimeType: string) {
  const normalized = String(mimeType || "").trim();
  return /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*(?:;\s*charset=[a-z0-9._-]+)?$/i.test(normalized)
    ? normalized : "application/octet-stream";
}

export function sanitizeDownloadFilename(filename: string) {
  return String(filename || "").trim().replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").replace(/[. ]+$/g, "").slice(0, 180) || "justforward-download.txt";
}

function getBrowserDownloadRuntime(): FileDownloadRuntime {
  if (typeof document === "undefined" || !document.body) throw new Error(translateText("当前环境不支持浏览器文件下载"));
  return {
    createBlob: (content, mimeType) => {
      if (typeof Blob === "undefined") throw new Error(translateText("当前浏览器不支持 Blob 文件下载"));
      return new Blob([content], { type: mimeType });
    },
    createObjectUrl: (blob) => {
      if (typeof globalThis.URL?.createObjectURL !== "function") throw new Error(translateText("当前浏览器不支持 Blob 文件下载"));
      return globalThis.URL.createObjectURL(blob as Blob);
    },
    revokeObjectUrl: (url) => globalThis.URL?.revokeObjectURL?.(url),
    createLink: () => document.createElement("a"),
    appendLink: (link) => document.body.appendChild(link as HTMLAnchorElement),
    removeLink: (link) => (link as HTMLAnchorElement).remove(),
    schedule: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
  };
}

function triggerDownloadLink(runtime: FileDownloadRuntime, href: string, filename: string) {
  const link = runtime.createLink();
  link.href = href;
  link.download = filename;
  link.rel = "noopener";
  link.style.display = "none";
  runtime.appendLink(link);
  try { link.click(); } catch (error) { safeRun(() => runtime.removeLink(link)); throw error; }
  safeRun(() => runtime.schedule(() => safeRun(() => runtime.removeLink(link)), DOWNLOAD_LINK_CLEANUP_DELAY_MS));
}

function triggerObjectUrlDownload(runtime: FileDownloadRuntime, blob: unknown, filename: string) {
  let objectUrl = "";
  try {
    objectUrl = runtime.createObjectUrl(blob);
    triggerDownloadLink(runtime, objectUrl, filename);
    safeRun(() => runtime.schedule(() => safeRun(() => runtime.revokeObjectUrl(objectUrl)), DOWNLOAD_OBJECT_URL_REVOKE_DELAY_MS));
  } catch (error) {
    if (objectUrl) safeRun(() => runtime.revokeObjectUrl(objectUrl));
    throw error;
  }
}

export function downloadTextFile(filename: string, content: string, mimeType = "text/plain;charset=utf-8", injectedRuntime?: FileDownloadRuntime): FileDownloadMethod {
  const runtime = injectedRuntime || getBrowserDownloadRuntime();
  const safeFilename = sanitizeDownloadFilename(filename);
  const safeMimeType = normalizeDownloadMimeType(mimeType);
  try {
    triggerObjectUrlDownload(runtime, runtime.createBlob(content, safeMimeType), safeFilename);
    return "blob";
  } catch {}
  try {
    if (content.length > MAX_DATA_URL_FALLBACK_LENGTH) throw new Error(translateText("文件过大，无法使用兼容下载"));
    triggerDownloadLink(runtime, `data:${safeMimeType},${encodeURIComponent(content)}`, safeFilename);
    return "data";
  } catch {
    throw new Error(translateText("浏览器未能保存文件，请检查下载权限后重试"));
  }
}

export function downloadBlobFile(filename: string, blob: Blob, injectedRuntime?: FileDownloadRuntime) {
  try {
    triggerObjectUrlDownload(injectedRuntime || getBrowserDownloadRuntime(), blob, sanitizeDownloadFilename(filename));
  } catch {
    throw new Error(translateText("浏览器未能保存文件，请检查下载权限后重试"));
  }
}
