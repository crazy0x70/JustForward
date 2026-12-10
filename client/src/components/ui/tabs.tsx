import * as React from "react"
import { Tabs as TabsPrimitive } from "@cloudflare/kumo/primitives/tabs"
import { cn } from "@/lib/utils"

type TabsProps = Omit<React.ComponentPropsWithoutRef<typeof TabsPrimitive.Root>, "onValueChange"> & {
  onValueChange?: (value: string) => void
}

const Tabs = React.forwardRef<HTMLDivElement, TabsProps>(
  ({ className, onValueChange, ...props }, ref) => (
    <TabsPrimitive.Root
      ref={ref}
      className={cn("min-w-0", className)}
      onValueChange={onValueChange ? (val) => onValueChange(String(val)) : undefined}
      {...props}
    />
  ),
)
Tabs.displayName = "Tabs"

const TabsList = React.forwardRef<
  HTMLDivElement,
  React.ComponentPropsWithoutRef<typeof TabsPrimitive.List>
>(({ className, ...props }, ref) => (
  <TabsPrimitive.List
    ref={ref}
    className={cn(
      "pearl-tabs-list inline-flex min-h-10 shrink-0 flex-wrap items-center justify-center gap-1 rounded-lg bg-kumo-recessed p-1 text-kumo-subtle",
      className,
    )}
    {...props}
  />
))
TabsList.displayName = "TabsList"

const TabsTrigger = React.forwardRef<
  HTMLButtonElement,
  React.ComponentPropsWithoutRef<typeof TabsPrimitive.Tab>
>(({ className, ...props }, ref) => (
  <TabsPrimitive.Tab
    ref={ref}
    className={cn(
      "relative inline-flex min-w-0 items-center justify-center gap-1.5 whitespace-normal text-center [overflow-wrap:anywhere] [&_svg]:shrink-0 rounded-md border border-transparent px-3 py-1.5 text-sm font-medium text-kumo-subtle transition-colors hover:text-kumo-default focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-brand focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50 aria-selected:bg-kumo-base aria-selected:font-semibold aria-selected:text-kumo-strong aria-selected:ring-1 aria-selected:ring-kumo-line data-[active]:bg-kumo-base data-[active]:font-semibold data-[active]:text-kumo-strong data-[active]:ring-1 data-[active]:ring-kumo-line",
      className,
    )}
    {...props}
  />
))
TabsTrigger.displayName = "TabsTrigger"

const TabsContent = React.forwardRef<
  HTMLDivElement,
  React.ComponentPropsWithoutRef<typeof TabsPrimitive.Panel>
>(({ className, ...props }, ref) => (
  <TabsPrimitive.Panel
    ref={ref}
    className={cn(
      "tab-content-enter mt-2 ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-brand focus-visible:ring-offset-2",
      className,
    )}
    {...props}
  />
))
TabsContent.displayName = "TabsContent"

export { Tabs, TabsList, TabsTrigger, TabsContent }
