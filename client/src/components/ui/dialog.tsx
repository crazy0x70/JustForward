import * as React from "react"
import { Dialog as DialogPrimitive } from "@cloudflare/kumo/primitives/dialog"
import { XIcon } from "@phosphor-icons/react"
import { cn } from "@/lib/utils"
import { t } from "@/i18n"
import { useOverlayContainer } from "@/components/ui/overlay-root"

const LOCK_RELEASE_DELAY_MS = 360
const MOTION_LOCK_RELEASE_DELAY_MS = 520

type DialogProps = Omit<React.ComponentProps<typeof DialogPrimitive.Root>, "onOpenChange"> & { onOpenChange?: (open: boolean) => void }
type AsChildProps<T> = T & { asChild?: boolean }
type DialogContentProps = React.ComponentPropsWithoutRef<typeof DialogPrimitive.Popup>

const clearTimerRef = (ref: React.MutableRefObject<number | null>) => {
  if (ref.current !== null && typeof window !== "undefined") { window.clearTimeout(ref.current); ref.current = null }
}

const Dialog = ({ open, defaultOpen, onOpenChange, modal = true, ...props }: DialogProps) => {
  const [internalOpen, setInternalOpen] = React.useState(Boolean(defaultOpen))
  const isOpen = open ?? internalOpen
  const lockActiveRef = React.useRef(false)
  const releaseTimerRef = React.useRef<number | null>(null)
  const motionReleaseTimerRef = React.useRef<number | null>(null)

  const handleOpenChange = React.useCallback((nextOpen: boolean) => {
    setInternalOpen(nextOpen)
    onOpenChange?.(nextOpen)
  }, [onOpenChange])

  const markMotionLocked = React.useCallback(() => {
    if (typeof document === "undefined" || typeof window === "undefined") return
    clearTimerRef(motionReleaseTimerRef)
    document.body.dataset.dialogMotionLock = "true"
    document.body.dataset.dialogMotionLockUntil = String(Date.now() + MOTION_LOCK_RELEASE_DELAY_MS)
  }, [])

  const releaseMotionLock = React.useCallback(() => {
    if (typeof document === "undefined" || typeof window === "undefined") return
    document.body.dataset.dialogMotionLockUntil = String(Date.now() + MOTION_LOCK_RELEASE_DELAY_MS)
    clearTimerRef(motionReleaseTimerRef)
    motionReleaseTimerRef.current = window.setTimeout(() => {
      motionReleaseTimerRef.current = null
      if (Date.now() >= Number(document.body.dataset.dialogMotionLockUntil || "0") && !document.body.dataset.dialogScrollLock) {
        delete document.body.dataset.dialogMotionLock
        delete document.body.dataset.dialogMotionLockUntil
      }
    }, MOTION_LOCK_RELEASE_DELAY_MS)
  }, [])

  const releaseScrollLock = React.useCallback(() => {
    if (!lockActiveRef.current || typeof document === "undefined") return
    const nextCount = Number(document.body.dataset.dialogScrollLock || "1") - 1
    if (nextCount > 0) document.body.dataset.dialogScrollLock = String(nextCount)
    else { delete document.body.dataset.dialogScrollLock; releaseMotionLock() }
    lockActiveRef.current = false
  }, [releaseMotionLock])

  React.useLayoutEffect(() => {
    if (!modal || typeof document === "undefined") return
    if (isOpen) {
      markMotionLocked()
      clearTimerRef(releaseTimerRef)
      if (!lockActiveRef.current) {
        document.body.dataset.dialogScrollLock = String(Number(document.body.dataset.dialogScrollLock || "0") + 1)
        lockActiveRef.current = true
      }
      return
    }
    if (lockActiveRef.current && releaseTimerRef.current === null) {
      releaseTimerRef.current = window.setTimeout(() => { releaseTimerRef.current = null; releaseScrollLock() }, LOCK_RELEASE_DELAY_MS)
    }
  }, [isOpen, markMotionLocked, modal, releaseScrollLock])

  React.useLayoutEffect(() => () => {
    clearTimerRef(releaseTimerRef)
    clearTimerRef(motionReleaseTimerRef)
    releaseScrollLock()
    releaseMotionLock()
  }, [releaseMotionLock, releaseScrollLock])

  return <DialogPrimitive.Root open={open} defaultOpen={defaultOpen} onOpenChange={handleOpenChange} modal={modal} {...props} />
}
Dialog.displayName = "Dialog"

const DialogTrigger = React.forwardRef<HTMLButtonElement, AsChildProps<React.ComponentPropsWithoutRef<typeof DialogPrimitive.Trigger>>>(
  ({ asChild, children, render, ...props }, ref) => asChild && React.isValidElement(children)
    ? <DialogPrimitive.Trigger ref={ref} render={children} {...props} />
    : <DialogPrimitive.Trigger ref={ref} render={render} {...props}>{children}</DialogPrimitive.Trigger>,
)
DialogTrigger.displayName = "DialogTrigger"

const DialogPortal = ({ container, ...props }: React.ComponentProps<typeof DialogPrimitive.Portal>) => {
  const overlayContainer = useOverlayContainer()
  return <DialogPrimitive.Portal container={container ?? overlayContainer} {...props} />
}
DialogPortal.displayName = "DialogPortal"

const DialogClose = React.forwardRef<HTMLButtonElement, AsChildProps<React.ComponentPropsWithoutRef<typeof DialogPrimitive.Close>>>(
  ({ asChild, children, render, ...props }, ref) => asChild && React.isValidElement(children)
    ? <DialogPrimitive.Close ref={ref} render={children} {...props} />
    : <DialogPrimitive.Close ref={ref} render={render} {...props}>{children}</DialogPrimitive.Close>,
)
DialogClose.displayName = "DialogClose"

const DialogOverlay = React.forwardRef<HTMLDivElement, React.ComponentPropsWithoutRef<typeof DialogPrimitive.Backdrop>>(
  ({ className, ...props }, ref) => <DialogPrimitive.Backdrop ref={ref} className={cn("dialog-overlay fixed inset-0 z-50 overflow-hidden", className)} {...props} />,
)
DialogOverlay.displayName = "DialogOverlay"

export function bindDialogFocusRetention(panel: HTMLElement): () => void {
  if (typeof MutationObserver === "undefined") return () => {}
  let hadFocusInside = panel.contains(document.activeElement)
  const restoreFocusIfLost = () => {
    if (!hadFocusInside || !panel.isConnected || panel.hidden || panel.hasAttribute("data-ending-style")) return
    const active = document.activeElement
    if (active === null || active === document.body) panel.focus({ preventScroll: true })
  }
  const onFocusIn = () => { hadFocusInside = true }
  const onFocusOut = (event: FocusEvent) => {
    if (event.relatedTarget instanceof Node && !panel.contains(event.relatedTarget)) hadFocusInside = false
  }
  const observer = new MutationObserver(() => queueMicrotask(restoreFocusIfLost))
  panel.addEventListener("focusin", onFocusIn)
  panel.addEventListener("focusout", onFocusOut)
  observer.observe(panel, { subtree: true, childList: true, attributes: true, attributeFilter: ["disabled", "inert"] })
  return () => {
    observer.disconnect()
    panel.removeEventListener("focusin", onFocusIn)
    panel.removeEventListener("focusout", onFocusOut)
  }
}

const DialogPanel = React.forwardRef<HTMLDivElement, DialogContentProps>(
  ({ className, children, onScroll, ...props }, ref) => {
    const closeButtonRef = React.useRef<HTMLButtonElement>(null)
    const panelRef = React.useRef<HTMLDivElement | null>(null)
    const setRefs = React.useCallback((node: HTMLDivElement | null) => {
      panelRef.current = node
      if (typeof ref === "function") ref(node)
      else if (ref) (ref as React.MutableRefObject<HTMLDivElement | null>).current = node
    }, [ref])
    React.useEffect(() => (panelRef.current ? bindDialogFocusRetention(panelRef.current) : undefined), [])
    return (
      <div className="dialog-positioner pointer-events-none fixed inset-0 z-50 flex flex-col items-center justify-center p-3 sm:p-6">
        <DialogPrimitive.Popup
          data-theme-part="dialog"
          ref={setRefs}
          data-justforward-dialog-content=""
          className={cn(
            "dialog-panel pointer-events-auto grid min-h-0 grid-cols-1 relative auto-rows-max max-h-[min(92svh,calc(100svh-1.5rem))] w-[calc(100vw-1.5rem)] max-w-lg gap-4 overflow-x-hidden overflow-y-auto overscroll-contain rounded-xl border border-kumo-line bg-kumo-base p-4 sm:max-h-[min(92svh,calc(100svh-3rem))] sm:w-full sm:p-6",
            className,
          )}
          onScroll={(event) => { closeButtonRef.current?.style.setProperty("--justforward-dialog-scroll-top", `${event.currentTarget.scrollTop}px`); onScroll?.(event) }}
          {...props}
        >
          {children}
          <DialogPrimitive.Close
            ref={closeButtonRef}
            className="absolute right-4 top-[calc(1rem+var(--justforward-dialog-scroll-top,0px))] z-10 inline-flex h-8 w-8 items-center justify-center rounded-lg bg-kumo-base text-kumo-subtle ring-offset-background transition-colors hover:bg-kumo-tint hover:text-kumo-strong focus-visible:bg-kumo-tint focus-visible:text-kumo-strong focus:outline-none focus-visible:ring-2 focus-visible:ring-kumo-brand/40 focus-visible:ring-offset-2"
          >
            <XIcon className="h-4 w-4" />
            <span className="sr-only">{t("关闭")}</span>
          </DialogPrimitive.Close>
        </DialogPrimitive.Popup>
      </div>
    )
  },
)
DialogPanel.displayName = "DialogPanel"

const DialogContent = React.forwardRef<HTMLDivElement, DialogContentProps>((props, ref) => (
  <DialogPortal><DialogOverlay /><DialogPanel {...props} ref={ref} /></DialogPortal>
))
DialogContent.displayName = "DialogContent"

const DialogHeader = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
  <div className={cn("min-w-0 shrink-0 flex flex-col space-y-1.5 text-left", className)} {...props} />
)
DialogHeader.displayName = "DialogHeader"

const DialogFooter = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
  <div className={cn("responsive-actions shrink-0 flex flex-col-reverse gap-2 pt-2 sm:flex-row sm:flex-wrap sm:justify-end", className)} {...props} />
)
DialogFooter.displayName = "DialogFooter"

const DialogTitle = React.forwardRef<HTMLHeadingElement, React.ComponentPropsWithoutRef<typeof DialogPrimitive.Title>>(
  ({ className, ...props }, ref) => <DialogPrimitive.Title ref={ref} className={cn("min-w-0 break-words pr-8 text-lg font-semibold leading-snug tracking-tight", className)} {...props} />,
)
DialogTitle.displayName = "DialogTitle"

const DialogDescription = React.forwardRef<HTMLParagraphElement, AsChildProps<React.ComponentPropsWithoutRef<typeof DialogPrimitive.Description>>>(
  ({ className, asChild, children, render, ...props }, ref) => {
    const mergedClassName = cn("min-w-0 pr-8 text-sm leading-relaxed [overflow-wrap:anywhere] text-muted-foreground", className)
    return asChild && React.isValidElement(children)
      ? <DialogPrimitive.Description ref={ref} render={children} className={mergedClassName} {...props} />
      : <DialogPrimitive.Description ref={ref} render={render} className={mergedClassName} {...props}>{children}</DialogPrimitive.Description>
  },
)
DialogDescription.displayName = "DialogDescription"

export { Dialog, DialogPortal, DialogOverlay, DialogClose, DialogTrigger, DialogContent, DialogHeader, DialogFooter, DialogTitle, DialogDescription }
