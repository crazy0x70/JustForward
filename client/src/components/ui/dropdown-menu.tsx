import * as React from "react"
import { DropdownMenu as KumoDropdownMenu } from "@cloudflare/kumo/components/dropdown"
import { cn } from "@/lib/utils"
import { useOverlayContainer } from "@/components/ui/overlay-root"

const DropdownMenu = KumoDropdownMenu
const DropdownMenuGroup = KumoDropdownMenu.Group
const DropdownMenuSub = KumoDropdownMenu.Sub
const DropdownMenuSubTrigger = KumoDropdownMenu.SubTrigger
const DropdownMenuSubContent = KumoDropdownMenu.SubContent

const DropdownMenuTrigger = React.forwardRef<HTMLButtonElement, React.ComponentPropsWithoutRef<typeof KumoDropdownMenu.Trigger> & { asChild?: boolean }>(
  ({ asChild, children, render, ...props }, ref) => asChild && React.isValidElement(children)
    ? <KumoDropdownMenu.Trigger ref={ref} render={children} {...props} />
    : <KumoDropdownMenu.Trigger ref={ref} render={render} {...props}>{children}</KumoDropdownMenu.Trigger>,
)
DropdownMenuTrigger.displayName = "DropdownMenuTrigger"

const DropdownMenuPortal = ({ container, ...props }: React.ComponentProps<typeof KumoDropdownMenu.Portal>) => {
  const overlayContainer = useOverlayContainer()
  return <KumoDropdownMenu.Portal container={container ?? overlayContainer} {...props} />
}
DropdownMenuPortal.displayName = "DropdownMenuPortal"

const DropdownMenuRadioGroup = React.forwardRef<
  HTMLDivElement,
  Omit<React.ComponentPropsWithoutRef<typeof KumoDropdownMenu.RadioGroup>, "onValueChange"> & { onValueChange?: (value: string) => void }
>(({ className, onValueChange, ...props }, ref) => (
  <KumoDropdownMenu.RadioGroup ref={ref} data-hit-gap-col="xs" className={cn("flex flex-col gap-0.5", className)} onValueChange={onValueChange ? (val) => onValueChange(String(val)) : undefined} {...props} />
))
DropdownMenuRadioGroup.displayName = "DropdownMenuRadioGroup"

const DropdownMenuRadioItem = React.forwardRef<HTMLElement, React.ComponentPropsWithoutRef<typeof KumoDropdownMenu.RadioItem>>(
  ({ className, closeOnClick = true, ...props }, ref) => <KumoDropdownMenu.RadioItem ref={ref} closeOnClick={closeOnClick} className={cn("action-menu-item relative", className)} {...props} />,
)
DropdownMenuRadioItem.displayName = "DropdownMenuRadioItem"

const DropdownMenuCheckboxItem = React.forwardRef<HTMLElement, React.ComponentPropsWithoutRef<typeof KumoDropdownMenu.CheckboxItem>>(
  ({ className, ...props }, ref) => <KumoDropdownMenu.CheckboxItem ref={ref} className={cn("action-menu-item relative", className)} {...props} />,
)
DropdownMenuCheckboxItem.displayName = "DropdownMenuCheckboxItem"

const DropdownMenuContent = React.forwardRef<HTMLDivElement, React.ComponentPropsWithoutRef<typeof KumoDropdownMenu.Content>>(
  ({ className, sideOffset = 6, container, ...props }, ref) => {
    const overlayContainer = useOverlayContainer()
    return (
      <KumoDropdownMenu.Content
        ref={ref}
        sideOffset={sideOffset}
        container={container ?? overlayContainer}
        data-hit-gap-col="xs"
        className={cn("action-menu-content z-50 flex min-w-48 flex-col gap-0.5 rounded-lg border border-kumo-line bg-kumo-base p-1.5 text-kumo-default shadow-lg", className)}
        {...props}
      />
    )
  },
)
DropdownMenuContent.displayName = "DropdownMenuContent"

const DropdownMenuItem = React.forwardRef<
  HTMLElement,
  Omit<React.ComponentPropsWithoutRef<typeof KumoDropdownMenu.Item>, "variant"> & { inset?: boolean; variant?: "default" | "destructive" | "danger"; onSelect?: (event: Event) => void }
>(({ className, inset, variant = "default", onSelect, onClick, ...props }, ref) => {
  const kumoVariant = variant === "destructive" || variant === "danger" ? "danger" : "default"
  return (
    <KumoDropdownMenu.Item
      ref={ref}
      inset={inset}
      variant={kumoVariant}
      className={cn(
        "action-menu-item relative flex min-h-9 cursor-pointer select-none items-center gap-2 rounded-md px-2.5 py-2 text-sm font-medium leading-5 outline-none [&_svg]:shrink-0",
        "data-[disabled]:pointer-events-none data-[disabled]:opacity-40",
        kumoVariant === "danger" && "action-menu-item-destructive",
        inset && "pl-8",
        className,
      )}
      onClick={(e) => { onSelect?.(e.nativeEvent); onClick?.(e) }}
      {...props}
    />
  )
})
DropdownMenuItem.displayName = "DropdownMenuItem"

const DropdownMenuSeparator = React.forwardRef<HTMLDivElement, React.ComponentPropsWithoutRef<typeof KumoDropdownMenu.Separator>>(
  ({ className, ...props }, ref) => <KumoDropdownMenu.Separator ref={ref} className={cn("-mx-1.5 my-1.5 h-px bg-kumo-hairline", className)} {...props} />,
)
DropdownMenuSeparator.displayName = "DropdownMenuSeparator"

const DropdownMenuLabel = React.forwardRef<HTMLDivElement, React.ComponentPropsWithoutRef<typeof KumoDropdownMenu.Label>>(
  ({ className, inset, ...props }, ref) => <KumoDropdownMenu.Label ref={ref} inset={inset} className={cn("px-2.5 py-1.5 text-xs font-semibold text-kumo-subtle", inset && "pl-8", className)} {...props} />,
)
DropdownMenuLabel.displayName = "DropdownMenuLabel"

export {
  DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuCheckboxItem,
  DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuLabel,
  DropdownMenuGroup, DropdownMenuPortal, DropdownMenuSub, DropdownMenuSubTrigger, DropdownMenuSubContent,
}
