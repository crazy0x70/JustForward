import * as React from "react"
import { inputVariants } from "@cloudflare/kumo/components/input"
import { cn } from "@/lib/utils"

const Textarea = React.forwardRef<HTMLTextAreaElement, React.TextareaHTMLAttributes<HTMLTextAreaElement>>(
  ({ className, "aria-invalid": ariaInvalid, ...props }, ref) => {
    const isError = ariaInvalid === true || ariaInvalid === "true"
    return (
      <textarea
        data-kumo-component="Textarea"
        aria-invalid={ariaInvalid}
        className={cn(
          "pearl-field flex min-h-[84px] min-w-0 w-full rounded-lg bg-kumo-control px-3 py-2 text-sm text-kumo-default ring-1 ring-kumo-line transition-shadow duration-150 placeholder:text-kumo-placeholder hover:ring-kumo-interact focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-brand/45 disabled:cursor-not-allowed disabled:opacity-50",
          inputVariants({ variant: isError ? "error" : "default", size: "base" }),
          "h-auto text-sm",
          isError && "ring-kumo-danger focus-visible:ring-kumo-danger/45",
          className,
        )}
        ref={ref}
        {...props}
      />
    )
  },
)
Textarea.displayName = "Textarea"

export { Textarea }
