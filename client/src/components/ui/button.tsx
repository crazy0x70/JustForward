import * as React from "react"
import {
  Button as KumoButton,
  buttonVariants as kumoButtonVariants,
  type ButtonProps as KumoButtonProps,
} from "@cloudflare/kumo/components/button"
import { cn } from "@/lib/utils"

export type ButtonVariant = "default" | "primary" | "destructive" | "secondary-destructive" | "outline" | "secondary" | "ghost" | "link"
export type ButtonSize = "default" | "base" | "xs" | "sm" | "lg" | "icon"

type KumoVariant = NonNullable<KumoButtonProps["variant"]>
type KumoSize = NonNullable<KumoButtonProps["size"]>
type KumoShape = NonNullable<KumoButtonProps["shape"]>

const VARIANT_MAP: Record<ButtonVariant, KumoVariant> = {
  default: "primary", primary: "primary", destructive: "destructive", "secondary-destructive": "secondary-destructive",
  outline: "secondary", secondary: "secondary", ghost: "ghost", link: "ghost",
}
const SIZE_MAP: Record<ButtonSize, { size: KumoSize; shape: KumoShape }> = {
  xs: { size: "xs", shape: "base" }, sm: { size: "sm", shape: "base" }, lg: { size: "lg", shape: "base" },
  icon: { size: "base", shape: "square" }, default: { size: "base", shape: "base" }, base: { size: "base", shape: "base" },
}
const BASE_CLASSES = "pearl-button inline-flex items-center justify-center whitespace-nowrap [&_svg]:shrink-0 [&_svg]:pointer-events-none"
const LINK_CLASSES = "text-primary underline-offset-4 hover:underline bg-transparent hover:bg-transparent shadow-none ring-0 px-0 h-auto"

function buttonVariants({ variant = "default", size = "default", className }: { variant?: ButtonVariant | null; size?: ButtonSize | null; className?: string } = {}) {
  const v = variant ?? "default", s = size ?? "default"
  const { size: mappedSize, shape } = SIZE_MAP[s] ?? SIZE_MAP.default
  return cn(BASE_CLASSES, kumoButtonVariants({ variant: VARIANT_MAP[v], size: mappedSize, shape }), v === "link" && LINK_CLASSES, className)
}

function mergeRefs<T>(...refs: Array<React.Ref<T> | undefined>) {
  return (node: T | null) => {
    for (const ref of refs) {
      if (typeof ref === "function") ref(node)
      else if (ref) (ref as React.MutableRefObject<T | null>).current = node
    }
  }
}

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant | null; size?: ButtonSize | null; asChild?: boolean; loading?: boolean
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant = "default", size = "default", asChild = false, children, loading, ...props }, ref) => {
    const v = variant ?? "default", s = size ?? "default"
    if (asChild && React.isValidElement(children)) {
      const child = children as React.ReactElement<any>
      return React.cloneElement(child, {
        ...props, ...child.props, "data-theme-part": "button",
        ref: mergeRefs(ref, (child as any).ref),
        className: cn(buttonVariants({ variant: v, size: s }), className, child.props?.className),
      })
    }
    const { size: mappedSize, shape } = SIZE_MAP[s] ?? SIZE_MAP.default
    const iconAriaLabel = s === "icon" && !props["aria-label"] && !props["aria-labelledby"] && typeof props.title === "string" && props.title.trim() ? props.title : undefined
    return (
      <KumoButton
        ref={ref} data-theme-part="button" data-icon-button={s === "icon" ? "true" : undefined}
        variant={VARIANT_MAP[v]} size={mappedSize} shape={shape as any} loading={loading}
        className={cn(BASE_CLASSES, v === "link" && LINK_CLASSES, className)}
        {...(props as any)} {...(iconAriaLabel ? { "aria-label": iconAriaLabel } : {})}
      >
        {children}
      </KumoButton>
    )
  },
)
Button.displayName = "Button"

export { Button, buttonVariants }
