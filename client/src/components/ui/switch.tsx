import * as React from "react"
import { Switch as SwitchPrimitive } from "@cloudflare/kumo/primitives/switch"
import { cn } from "@/lib/utils"

type SwitchProps = Omit<React.ComponentPropsWithoutRef<typeof SwitchPrimitive.Root>, "onCheckedChange"> & {
  instant?: boolean
  onCheckedChange?: (checked: boolean) => void
}

const Switch = React.forwardRef<HTMLButtonElement, SwitchProps>(
  ({ className, instant = false, onCheckedChange, ...props }, ref) => (
    <SwitchPrimitive.Root
      nativeButton
      render={<button type="button" />}
      data-kumo-component="Switch"
      className={cn(
        "pearl-switch peer inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-[6px] supports-[corner-shape:squircle]:rounded-[10px] [corner-shape:squircle] p-0.5 ring-1 ring-inset focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-brand focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50 data-[checked]:bg-kumo-brand data-[checked]:ring-kumo-brand data-[unchecked]:bg-kumo-fill data-[unchecked]:ring-kumo-line",
        instant ? "" : "transition-colors duration-150 ease-out motion-reduce:transition-none",
        className,
      )}
      onCheckedChange={onCheckedChange ? (checked) => onCheckedChange(checked) : undefined}
      {...props}
      ref={ref as any}
    >
      <SwitchPrimitive.Thumb
        className={cn(
          "pointer-events-none block size-4 rounded-[4.5px] supports-[corner-shape:squircle]:rounded-[8px] [corner-shape:squircle] bg-white shadow-[0_0_1px_0.5px_var(--color-kumo-shadow-edge),0_1px_2px_var(--color-kumo-shadow-drop)] ring-0 data-[checked]:translate-x-4 data-[unchecked]:translate-x-0",
          instant ? "" : "transition-transform duration-150 ease-out motion-reduce:transition-none",
        )}
      />
    </SwitchPrimitive.Root>
  ),
)
Switch.displayName = "Switch"

type OptimisticSwitchProps = Omit<SwitchProps, "checked" | "defaultChecked" | "onCheckedChange"> & {
  checked: boolean
  onCheckedChangeAsync: (checked: boolean) => Promise<unknown>
  onToggleSuccess?: (checked: boolean) => void
  onToggleError?: (error: unknown, checked: boolean) => void
}

const OptimisticSwitch = React.forwardRef<HTMLButtonElement, OptimisticSwitchProps>(
  ({ checked, disabled, onCheckedChangeAsync, onToggleSuccess, onToggleError, ...props }, ref) => {
    const [visualChecked, setVisualChecked] = React.useState(checked)
    const [isPending, setIsPending] = React.useState(false)
    const confirmedRef = React.useRef(checked)
    const desiredRef = React.useRef(checked)
    const runningRef = React.useRef(false)
    const mountedRef = React.useRef(true)
    const externalCheckedRef = React.useRef(checked)
    const callbacksRef = React.useRef({ onCheckedChangeAsync, onToggleSuccess, onToggleError })
    externalCheckedRef.current = checked
    callbacksRef.current = { onCheckedChangeAsync, onToggleSuccess, onToggleError }

    React.useEffect(() => {
      mountedRef.current = true
      return () => {
        mountedRef.current = false
      }
    }, [])

    React.useEffect(() => {
      if (runningRef.current) return
      confirmedRef.current = checked
      desiredRef.current = checked
      setVisualChecked(checked)
    }, [checked])

    const runQueue = React.useCallback(async () => {
      if (runningRef.current) return
      runningRef.current = true
      if (mountedRef.current) setIsPending(true)
      try {
        while (desiredRef.current !== confirmedRef.current) {
          const nextChecked = desiredRef.current
          try {
            await callbacksRef.current.onCheckedChangeAsync(nextChecked)
          } catch (error) {
            if (desiredRef.current === nextChecked) {
              desiredRef.current = confirmedRef.current
              if (mountedRef.current) setVisualChecked(confirmedRef.current)
            }
            callbacksRef.current.onToggleError?.(error, nextChecked)
            continue
          }

          confirmedRef.current = nextChecked
          if (desiredRef.current === nextChecked) {
            callbacksRef.current.onToggleSuccess?.(nextChecked)
          }
        }
      } finally {
        runningRef.current = false
        if (mountedRef.current) {
          setIsPending(false)
          if (externalCheckedRef.current === confirmedRef.current) {
            setVisualChecked(externalCheckedRef.current)
          }
        }
      }
    }, [])

    return (
      <Switch
        {...props}
        ref={ref}
        checked={visualChecked}
        disabled={disabled}
        aria-busy={isPending || undefined}
        data-pending={isPending ? "true" : "false"}
        onCheckedChange={(nextChecked) => {
          desiredRef.current = nextChecked
          setVisualChecked(nextChecked)
          void runQueue()
        }}
      />
    )
  },
)
OptimisticSwitch.displayName = "OptimisticSwitch"

export { OptimisticSwitch, Switch }
