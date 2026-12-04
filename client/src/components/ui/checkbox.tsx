import * as React from "react"
import { Checkbox as KumoCheckbox } from "@cloudflare/kumo/components/checkbox"
import { cn } from "@/lib/utils"

export type CheckboxProps = React.ComponentPropsWithoutRef<typeof KumoCheckbox>

const Checkbox = React.forwardRef<HTMLButtonElement, CheckboxProps>(
  ({ className, ...props }, ref) => (
    <KumoCheckbox
      ref={ref}
      className={cn("shrink-0", className)}
      {...props}
    />
  ),
)
Checkbox.displayName = "Checkbox"

export { Checkbox }
