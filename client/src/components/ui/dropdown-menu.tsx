import * as React from "react"
import { DropdownMenu as KumoDropdownMenu } from "@cloudflare/kumo/components/dropdown"
import { cn } from "@/lib/utils"
import { useOverlayContainer } from "@/components/ui/overlay-root"

const DropdownMenu = KumoDropdownMenu

type DropdownMenuTriggerProps = React.ComponentPropsWithoutRef<typeof KumoDropdownMenu.Trigger> & {
  asChild?: boolean
}

const DropdownMenuTrigger = React.forwardRef<HTMLButtonElement, DropdownMenuTriggerProps>(
  ({ asChild, children, render, ...props }, ref) => {
    if (asChild && React.isValidElement(children)) {
      return <KumoDropdownMenu.Trigger ref={ref} render={children} {...props} />
    }
    return (
      <KumoDropdownMenu.Trigger ref={ref} render={render} {...props}>
        {children}
      </KumoDropdownMenu.Trigger>
    )
  },
)
DropdownMenuTrigger.displayName = "DropdownMenuTrigger"

const DropdownMenuGroup = KumoDropdownMenu.Group

const DropdownMenuPortal = ({ container, ...props }: React.ComponentProps<typeof KumoDropdownMenu.Portal>) => {
  const overlayContainer = useOverlayContainer()
  return <KumoDropdownMenu.Portal container={container ?? overlayContainer} {...props} />
}
DropdownMenuPortal.displayName = "DropdownMenuPortal"

const DropdownMenuSub = KumoDropdownMenu.Sub
const DropdownMenuSubTrigger = KumoDropdownMenu.SubTrigger
const DropdownMenuSubContent = KumoDropdownMenu.SubContent

type DropdownMenuRadioGroupProps = Omit<React.ComponentPropsWithoutRef<typeof KumoDropdownMenu.RadioGroup>, "onValueChange"> & {
  onValueChange?: (value: string) => void
}

const DropdownMenuRadioGroup = React.forwardRef<HTMLDivElement, DropdownMenuRadioGroupProps>(
  ({ onValueChange, ...props }, ref) => (
    <KumoDropdownMenu.RadioGroup
      ref={ref}
      onValueChange={onValueChange ? (val) => onValueChange(String(val)) : undefined}
      {...props}
    />
  ),
)
DropdownMenuRadioGroup.displayName = "DropdownMenuRadioGroup"

const DropdownMenuRadioItem = React.forwardRef<
  HTMLElement,
  React.ComponentPropsWithoutRef<typeof KumoDropdownMenu.RadioItem>
>(({ className, closeOnClick = true, ...props }, ref) => (
  <KumoDropdownMenu.RadioItem
    ref={ref}
    closeOnClick={closeOnClick}
    className={cn("action-menu-item", className)}
    {...props}
  />
))
DropdownMenuRadioItem.displayName = "DropdownMenuRadioItem"

const DropdownMenuCheckboxItem = React.forwardRef<
  HTMLElement,
  React.ComponentPropsWithoutRef<typeof KumoDropdownMenu.CheckboxItem>
>(({ className, ...props }, ref) => (
  <KumoDropdownMenu.CheckboxItem
    ref={ref}
    className={cn("action-menu-item", className)}
    {...props}
  />
))
DropdownMenuCheckboxItem.displayName = "DropdownMenuCheckboxItem"

const DropdownMenuContent = React.forwardRef<
  HTMLDivElement,
  React.ComponentPropsWithoutRef<typeof KumoDropdownMenu.Content>
>(({ className, sideOffset = 6, container, ...props }, ref) => {
  const overlayContainer = useOverlayContainer()
  return (
    <KumoDropdownMenu.Content
      ref={ref}
      sideOffset={sideOffset}
      container={container ?? overlayContainer}
      className={cn("action-menu-content z-50 min-w-48 rounded-lg border border-kumo-line bg-kumo-base p-1.5 text-kumo-default shadow-lg", className)}
      {...props}
    />
  )
})
DropdownMenuContent.displayName = "DropdownMenuContent"

type DropdownMenuItemProps = Omit<React.ComponentPropsWithoutRef<typeof KumoDropdownMenu.Item>, "variant"> & {
  inset?: boolean
  variant?: "default" | "destructive" | "danger"
  onSelect?: (event: Event) => void
}

const DropdownMenuItem = React.forwardRef<HTMLElement, DropdownMenuItemProps>(
  ({ className, inset, variant = "default", onSelect, onClick, ...props }, ref) => {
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
        onClick={(event) => {
          onSelect?.(event.nativeEvent)
          onClick?.(event)
        }}
        {...props}
      />
    )
  },
)
DropdownMenuItem.displayName = "DropdownMenuItem"

const DropdownMenuSeparator = React.forwardRef<
  HTMLDivElement,
  React.ComponentPropsWithoutRef<typeof KumoDropdownMenu.Separator>
>(({ className, ...props }, ref) => (
  <KumoDropdownMenu.Separator ref={ref} className={cn("-mx-1.5 my-1.5 h-px bg-kumo-hairline", className)} {...props} />
))
DropdownMenuSeparator.displayName = "DropdownMenuSeparator"

const DropdownMenuLabel = React.forwardRef<
  HTMLDivElement,
  React.ComponentPropsWithoutRef<typeof KumoDropdownMenu.Label>
>(({ className, inset, ...props }, ref) => (
  <KumoDropdownMenu.Label
    ref={ref}
    inset={inset}
    className={cn("px-2.5 py-1.5 text-xs font-semibold text-kumo-subtle", inset && "pl-8", className)}
    {...props}
  />
))
DropdownMenuLabel.displayName = "DropdownMenuLabel"

export {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuCheckboxItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuLabel,
  DropdownMenuGroup,
  DropdownMenuPortal,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuSubContent,
}
