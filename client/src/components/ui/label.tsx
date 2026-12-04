import * as React from "react"
import { labelVariants as kumoLabelVariants } from "@cloudflare/kumo/components/label"
import { cn } from "@/lib/utils"

const baseLabelClasses = kumoLabelVariants().replace(/(?:^|\s)m-0(?=\s|$)/g, " ").trim()

const Label = React.forwardRef<
  HTMLLabelElement,
  React.LabelHTMLAttributes<HTMLLabelElement>
>(({ className, ...props }, ref) => (
  <label
    ref={ref}
    data-kumo-component="Label"
    className={cn(
      baseLabelClasses,
      "block text-sm font-medium leading-5 text-kumo-default peer-disabled:cursor-not-allowed peer-disabled:opacity-70",
      className,
    )}
    {...props}
  />
))
Label.displayName = "Label"

export { Label }
