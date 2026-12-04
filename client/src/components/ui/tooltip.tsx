import * as React from "react"
import { Tooltip as TooltipPrimitive } from "@cloudflare/kumo/primitives/tooltip"
import { cn } from "@/lib/utils"
import { useOverlayContainer } from "@/components/ui/overlay-root"

type TooltipProviderProps = Omit<React.ComponentProps<typeof TooltipPrimitive.Provider>, "delay"> & {
  delay?: number
  delayDuration?: number
}

const TooltipProvider = ({ delay, delayDuration, ...props }: TooltipProviderProps) => (
  <TooltipPrimitive.Provider delay={delay ?? delayDuration ?? 200} {...props} />
)
TooltipProvider.displayName = "TooltipProvider"

const Tooltip = TooltipPrimitive.Root

type TooltipTriggerProps = React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Trigger> & {
  asChild?: boolean
}

const TooltipTrigger = React.forwardRef<HTMLButtonElement, TooltipTriggerProps>(
  ({ asChild, children, render, ...props }, ref) => {
    if (asChild && React.isValidElement(children)) {
      return <TooltipPrimitive.Trigger ref={ref as any} render={children} {...props} />
    }
    return (
      <TooltipPrimitive.Trigger ref={ref as any} render={render} {...props}>
        {children}
      </TooltipPrimitive.Trigger>
    )
  },
)
TooltipTrigger.displayName = "TooltipTrigger"

const TooltipPortal = ({ container, ...props }: React.ComponentProps<typeof TooltipPrimitive.Portal>) => {
  const overlayContainer = useOverlayContainer()
  return <TooltipPrimitive.Portal container={container ?? overlayContainer} {...props} />
}
TooltipPortal.displayName = "TooltipPortal"

type TooltipContentProps = React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Popup> & {
  side?: "top" | "bottom" | "left" | "right"
  align?: "start" | "center" | "end"
  sideOffset?: number
  collisionPadding?: number
  hidden?: boolean
}

const TooltipContent = React.forwardRef<HTMLDivElement, TooltipContentProps>(
  ({ className, side = "top", align = "center", sideOffset = 4, collisionPadding = 12, hidden, ...props }, ref) => {
    if (hidden) return null
    return (
      <TooltipPortal>
        <TooltipPrimitive.Positioner
          side={side}
          align={align}
          sideOffset={sideOffset}
          collisionPadding={collisionPadding}
          className="z-50"
        >
          <TooltipPrimitive.Popup
            ref={ref}
            className={cn(
              "pearl-tooltip z-50 overflow-hidden rounded-md border border-kumo-line bg-kumo-base px-3 py-1.5 text-sm text-kumo-default shadow-md",
              className,
            )}
            {...props}
          />
        </TooltipPrimitive.Positioner>
      </TooltipPortal>
    )
  },
)
TooltipContent.displayName = "TooltipContent"

export { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider, TooltipPortal }
