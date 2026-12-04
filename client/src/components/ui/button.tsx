import * as React from "react"
import {
  Button as KumoButton,
  buttonVariants as kumoButtonVariants,
  type ButtonProps as KumoButtonProps,
} from "@cloudflare/kumo/components/button"
import { cn } from "@/lib/utils"

export type ButtonVariant =
  | "default"
  | "primary"
  | "destructive"
  | "secondary-destructive"
  | "outline"
  | "secondary"
  | "ghost"
  | "link"

export type ButtonSize = "default" | "base" | "xs" | "sm" | "lg" | "icon"

type KumoVariant = NonNullable<KumoButtonProps["variant"]>
type KumoSize = NonNullable<KumoButtonProps["size"]>
type KumoShape = NonNullable<KumoButtonProps["shape"]>

function mapVariant(variant: ButtonVariant = "default"): KumoVariant {
  switch (variant) {
    case "default":
    case "primary":
      return "primary"
    case "destructive":
      return "destructive"
    case "secondary-destructive":
      return "secondary-destructive"
    case "outline":
    case "secondary":
      return "secondary"
    case "ghost":
    case "link":
      return "ghost"
  }
}

function mapSizeAndShape(size: ButtonSize = "default"): { size: KumoSize; shape: KumoShape } {
  switch (size) {
    case "xs":
      return { size: "xs", shape: "base" }
    case "sm":
      return { size: "sm", shape: "base" }
    case "lg":
      return { size: "lg", shape: "base" }
    case "icon":
      return { size: "base", shape: "square" }
    case "default":
    case "base":
    default:
      return { size: "base", shape: "base" }
  }
}

const LINK_CLASSES =
  "text-primary underline-offset-4 hover:underline bg-transparent hover:bg-transparent shadow-none ring-0 px-0 h-auto"

function buttonVariants({
  variant = "default",
  size = "default",
  className,
}: {
  variant?: ButtonVariant | null
  size?: ButtonSize | null
  className?: string
} = {}) {
  const resolvedVariant = variant ?? "default"
  const resolvedSize = size ?? "default"
  const mappedVariant = mapVariant(resolvedVariant)
  const { size: mappedSize, shape } = mapSizeAndShape(resolvedSize)
  return cn(
    "pearl-button inline-flex items-center justify-center whitespace-nowrap [&_svg]:shrink-0 [&_svg]:pointer-events-none",
    kumoButtonVariants({ variant: mappedVariant, size: mappedSize, shape }),
    resolvedVariant === "link" && LINK_CLASSES,
    className,
  )
}

function mergeRefs<T>(...refs: Array<React.Ref<T> | undefined>) {
  return (node: T | null) => {
    for (const ref of refs) {
      if (!ref) continue
      if (typeof ref === "function") ref(node)
      else (ref as React.MutableRefObject<T | null>).current = node
    }
  }
}

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant | null
  size?: ButtonSize | null
  asChild?: boolean
  loading?: boolean
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant = "default", size = "default", asChild = false, children, loading, ...props }, ref) => {
    const resolvedVariant = variant ?? "default"
    const resolvedSize = size ?? "default"

    if (asChild && React.isValidElement(children)) {
      const child = children as React.ReactElement<any>
      const childRef = (child as any).ref as React.Ref<HTMLButtonElement> | undefined
      return React.cloneElement(child, {
        ...props,
        ...child.props,
        "data-theme-part": "button",
        ref: mergeRefs(ref, childRef),
        className: cn(buttonVariants({ variant: resolvedVariant, size: resolvedSize }), className, child.props?.className),
      })
    }

    const mappedVariant = mapVariant(resolvedVariant)
    const { size: mappedSize, shape } = mapSizeAndShape(resolvedSize)
    // KumoButton intercepts `title` to render a Tooltip and only auto-sets
    // `aria-label` when `children` is empty, leaving icon-only buttons with
    // child SVG icons unlabeled unless we propagate `title` to `aria-label`.
    const iconAriaLabel =
      resolvedSize === "icon"
      && !props["aria-label"]
      && !props["aria-labelledby"]
      && typeof props.title === "string"
      && props.title.trim()
        ? props.title
        : undefined

    return (
      <KumoButton
        ref={ref}
        data-theme-part="button"
        data-icon-button={resolvedSize === "icon" ? "true" : undefined}
        variant={mappedVariant}
        size={mappedSize}
        shape={shape as any}
        loading={loading}
        className={cn(
          "pearl-button inline-flex items-center justify-center whitespace-nowrap [&_svg]:shrink-0 [&_svg]:pointer-events-none",
          resolvedVariant === "link" && LINK_CLASSES,
          className,
        )}
        {...(props as any)}
        {...(iconAriaLabel ? { "aria-label": iconAriaLabel } : {})}
      >
        {children}
      </KumoButton>
    )
  },
)
Button.displayName = "Button"

export { Button, buttonVariants }
