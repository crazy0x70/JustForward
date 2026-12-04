import * as React from "react"
import { Separator as SeparatorPrimitive } from "@cloudflare/kumo/primitives/separator"
import { cn } from "@/lib/utils"

type SeparatorProps = React.ComponentPropsWithoutRef<typeof SeparatorPrimitive> & {
  decorative?: boolean
}

const Separator = React.forwardRef<HTMLDivElement, SeparatorProps>(
  ({ className, orientation = "horizontal", decorative = true, ...props }, ref) => (
    <SeparatorPrimitive
      ref={ref}
      orientation={orientation}
      role={decorative ? "none" : "separator"}
      aria-hidden={decorative ? true : undefined}
      className={cn(
        "shrink-0 bg-kumo-hairline",
        orientation === "horizontal" ? "h-[1px] w-full" : "h-full w-[1px]",
        className,
      )}
      {...props}
    />
  ),
)
Separator.displayName = "Separator"

export { Separator }
