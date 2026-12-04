import * as React from "react"
import { Banner, BannerVariant } from "@cloudflare/kumo/components/banner"
import { cn } from "@/lib/utils"

export type AlertVariant = "default" | "destructive" | "warning" | "info"

const ALERT_VARIANT_CLASSES: Record<AlertVariant, string> = {
  default: "bg-kumo-base text-kumo-default border-kumo-hairline",
  destructive: "bg-kumo-danger-tint border-kumo-danger/40 text-kumo-danger [&>svg]:text-kumo-danger",
  warning: "bg-kumo-warning-tint border-kumo-warning/40 text-kumo-warning [&>svg]:text-kumo-warning",
  info: "bg-kumo-info-tint border-kumo-info/40 text-kumo-info [&>svg]:text-kumo-info",
}

function alertVariants({ variant = "default" }: { variant?: AlertVariant | null } = {}) {
  const key = variant ?? "default"
  return cn(
    "pearl-alert relative w-full rounded-lg border px-4 py-3 text-sm [&>svg+div]:translate-y-[-3px] [&>svg]:absolute [&>svg]:left-4 [&>svg]:top-4 [&>svg]:text-current [&>svg~*]:pl-7",
    ALERT_VARIANT_CLASSES[key],
  )
}

const Alert = React.forwardRef<
  HTMLDivElement,
  React.HTMLAttributes<HTMLDivElement> & { variant?: AlertVariant | null }
>(({ className, variant = "default", ...props }, ref) => (
  <div
    ref={ref}
    role="alert"
    data-kumo-component="Banner"
    data-variant={variant ?? "default"}
    className={cn(alertVariants({ variant }), className)}
    {...props}
  />
))
Alert.displayName = "Alert"

const AlertTitle = React.forwardRef<
  HTMLHeadingElement,
  React.HTMLAttributes<HTMLHeadingElement>
>(({ className, ...props }, ref) => (
  <h5 ref={ref} className={cn("mb-1 font-medium leading-none tracking-tight", className)} {...props} />
))
AlertTitle.displayName = "AlertTitle"

const AlertDescription = React.forwardRef<
  HTMLParagraphElement,
  React.HTMLAttributes<HTMLParagraphElement>
>(({ className, ...props }, ref) => (
  <div ref={ref} className={cn("text-sm [&_p]:leading-relaxed", className)} {...props} />
))
AlertDescription.displayName = "AlertDescription"

export { Alert, AlertTitle, AlertDescription, Banner, BannerVariant }
