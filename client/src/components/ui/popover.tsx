import * as React from "react"
import { Popover as KumoPopover } from "@cloudflare/kumo/components/popover"
import { cn } from "@/lib/utils"
import { useOverlayContainer } from "@/components/ui/overlay-root"

const Popover = KumoPopover.Root

type PopoverTriggerProps = React.ComponentPropsWithoutRef<typeof KumoPopover.Trigger> & {
  asChild?: boolean
}

const PopoverTrigger = ({ asChild, children, render, ...props }: PopoverTriggerProps) => {
  if (asChild && React.isValidElement(children)) {
    return <KumoPopover.Trigger render={children} {...props} />
  }
  return (
    <KumoPopover.Trigger render={render} {...props}>
      {children}
    </KumoPopover.Trigger>
  )
}
PopoverTrigger.displayName = "PopoverTrigger"

type PopoverContentProps = Omit<React.ComponentPropsWithoutRef<typeof KumoPopover.Popup>, "className"> & {
  className?: string
  side?: "top" | "bottom" | "left" | "right"
  align?: "start" | "center" | "end"
  sideOffset?: number
  alignOffset?: number
  collisionPadding?: number
  container?: React.ComponentProps<typeof KumoPopover.Portal>["container"]
  onOpenAutoFocus?: (event: Event) => void
}

const PopoverContent = ({
  className,
  side = "bottom",
  align = "center",
  sideOffset = 6,
  alignOffset = 0,
  collisionPadding = 12,
  container,
  onOpenAutoFocus: _onOpenAutoFocus,
  children,
  ...props
}: PopoverContentProps) => {
  const overlayContainer = useOverlayContainer()
  return (
    <KumoPopover.Portal container={container ?? overlayContainer}>
      <KumoPopover.Positioner
        side={side}
        align={align}
        sideOffset={sideOffset}
        alignOffset={alignOffset}
        collisionPadding={collisionPadding}
        className="z-50"
      >
        <KumoPopover.Popup
          className={cn(
            "z-50 rounded-xl border border-kumo-line bg-kumo-base p-4 text-kumo-default shadow-lg outline-none",
            className,
          )}
          {...props}
        >
          {children}
        </KumoPopover.Popup>
      </KumoPopover.Positioner>
    </KumoPopover.Portal>
  )
}
PopoverContent.displayName = "PopoverContent"

type PopoverCloseProps = React.ComponentPropsWithoutRef<typeof KumoPopover.Close> & {
  asChild?: boolean
}

const PopoverClose = ({ asChild, children, render, ...props }: PopoverCloseProps) => {
  if (asChild && React.isValidElement(children)) {
    return <KumoPopover.Close render={children} {...props} />
  }
  return (
    <KumoPopover.Close render={render} {...props}>
      {children}
    </KumoPopover.Close>
  )
}
PopoverClose.displayName = "PopoverClose"

export { Popover, PopoverTrigger, PopoverContent, PopoverClose }
