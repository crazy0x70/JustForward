import * as React from "react"
import { inputVariants } from "@cloudflare/kumo/components/input"
import { cn } from "@/lib/utils"

const Input = React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(
  ({ className, type, "aria-invalid": ariaInvalid, ...props }, ref) => {
    const isError = ariaInvalid === true || ariaInvalid === "true"
    return (
      <input
        data-theme-part="input"
        data-kumo-component="Input"
        type={type}
        aria-invalid={ariaInvalid}
        className={cn(
          "pearl-field flex h-9 min-w-0 w-full rounded-lg bg-kumo-control px-3 py-1.5 text-sm text-kumo-default ring-1 ring-kumo-line transition-shadow duration-150 file:border-0 file:bg-transparent file:text-sm file:font-medium placeholder:text-kumo-placeholder hover:ring-kumo-interact focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-brand/45 disabled:cursor-not-allowed disabled:opacity-50",
          inputVariants({ variant: isError ? "error" : "default", size: "base" }),
          "h-9 text-sm",
          isError && "ring-kumo-danger focus-visible:ring-kumo-danger/45",
          className,
        )}
        ref={ref}
        {...props}
      />
    )
  },
)
Input.displayName = "Input"

export { Input }
