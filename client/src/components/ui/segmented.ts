import { cn } from "@/lib/utils";

export const segmentedControlClassName = "pearl-segmented rounded-lg border border-kumo-hairline bg-kumo-recessed p-1";

export function segmentedOptionClassName(active: boolean, disabled = false, className?: string) {
  return cn(
    "group flex h-8 min-w-0 items-center justify-center gap-2 rounded-md border px-3 text-center text-sm font-medium transition-colors",
    active
      ? "border-kumo-line bg-kumo-base text-kumo-strong shadow-2xs"
      : "border-transparent text-kumo-subtle hover:bg-kumo-tint/60 hover:text-kumo-default",
    disabled && "cursor-not-allowed opacity-50 hover:bg-transparent hover:text-kumo-subtle",
    className,
  );
}

export function segmentedIconClassName(active: boolean, className?: string) {
  return cn("h-4 w-4 shrink-0", active ? "text-primary" : "text-current", className);
}
