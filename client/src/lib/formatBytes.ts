export function formatBytes(bytes: number | string | null | undefined): string {
  const num = Number(bytes);
  if (!Number.isFinite(num) || num === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  const index = Math.max(0, Math.min(units.length - 1, Math.floor(Math.log(Math.abs(num)) / Math.log(1024))));
  return `${parseFloat((num / 1024 ** index).toFixed(index === 0 ? 0 : 2))} ${units[index]}`;
}

export function formatBytesInGB(bytes: number | string | null | undefined): string {
  const num = Number(bytes);
  if (!Number.isFinite(num) || num <= 0) return "0 GB";
  return `${parseFloat((num / (1024 ** 3)).toFixed(2))} GB`;
}
