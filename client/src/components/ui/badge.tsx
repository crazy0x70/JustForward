import * as React from "react"
import {
  Badge as KumoBadge,
  KUMO_BADGE_BASE_STYLES,
  type BadgeVariant as KumoBadgeVariant,
} from "@cloudflare/kumo/components/badge"
import { cn } from "@/lib/utils"

export type BadgeVariant =
  | "default"
  | "primary"
  | "secondary"
  | "destructive"
  | "outline"
  | "success"
  | "warning"
  | "error"
  | "info"
  | "neutral"

function mapBadgeVariant(variant: BadgeVariant = "default"): KumoBadgeVariant {
  switch (variant) {
    case "default":
    case "primary":
      return "primary"
    case "secondary":
      return "secondary"
    case "destructive":
      return "destructive"
    case "outline":
      return "outline"
    case "success":
      return "success"
    case "warning":
      return "warning"
    case "error":
      return "error"
    case "info":
      return "info"
    case "neutral":
      return "neutral"
  }
}

const BADGE_VARIANT_CLASSES: Record<BadgeVariant, string> = {
  default: "border-transparent bg-primary text-primary-foreground",
  primary: "border-transparent bg-primary text-primary-foreground",
  secondary: "border-transparent bg-secondary text-secondary-foreground",
  destructive: "border-transparent bg-destructive text-destructive-foreground",
  outline: "border border-kumo-fill bg-kumo-base text-kumo-default",
  success: "border-transparent bg-kumo-success-tint text-kumo-success",
  warning: "border-transparent bg-kumo-warning-tint text-kumo-warning",
  error: "border-transparent bg-kumo-danger-tint text-kumo-danger",
  info: "border-transparent bg-kumo-info-tint text-kumo-info",
  neutral: "border-transparent bg-kumo-badge-neutral text-white",
}

function badgeVariants({ variant = "default" }: { variant?: BadgeVariant | null } = {}) {
  const key = variant ?? "default"
  return cn(KUMO_BADGE_BASE_STYLES, "[&_svg]:shrink-0", BADGE_VARIANT_CLASSES[key])
}

export interface BadgeProps extends React.HTMLAttributes<HTMLSpanElement> {
  variant?: BadgeVariant | null
}

function Badge({ className, variant = "default", children, ...props }: BadgeProps) {
  const resolvedVariant = variant ?? "default"
  if (Object.keys(props).length === 0) {
    return (
      <KumoBadge
        variant={mapBadgeVariant(resolvedVariant)}
        className={cn(
          "[&_svg]:shrink-0",
          resolvedVariant === "default" && "bg-primary text-primary-foreground",
          resolvedVariant === "secondary" && "bg-secondary text-secondary-foreground",
          resolvedVariant === "destructive" && "bg-destructive text-destructive-foreground",
          className,
        )}
      >
        {children}
      </KumoBadge>
    )
  }

  return (
    <span
      data-kumo-component="Badge"
      className={cn(badgeVariants({ variant: resolvedVariant }), className)}
      {...props}
    >
      {children}
    </span>
  )
}

export { Badge, badgeVariants }
