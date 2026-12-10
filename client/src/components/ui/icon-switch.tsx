import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export interface IconSwitchProps {
  active: boolean;
  activeIcon: ReactNode;
  inactiveIcon: ReactNode;
  className?: string;
}

/**
 * Stacked 2-state icon switcher using opacity + filter: blur(3px) + subtle scale
 * so icons morph smoothly instead of cross-fading abruptly.
 */
export function IconSwitch({ active, activeIcon, inactiveIcon, className }: IconSwitchProps) {
  return (
    <span className={cn("pearl-icon-switch", className)} aria-hidden="true">
      <span className="pearl-icon-switch-slot" data-active={active ? "false" : "true"}>
        {inactiveIcon}
      </span>
      <span className="pearl-icon-switch-slot" data-active={active ? "true" : "false"}>
        {activeIcon}
      </span>
    </span>
  );
}

export interface IconMorphItem {
  key: string;
  icon: ReactNode;
}

export interface IconMorphProps {
  activeKey: string;
  items: ReadonlyArray<IconMorphItem>;
  className?: string;
}

/**
 * Multi-state icon morph container keeping all state slots mounted in the same
 * grid cell so outgoing icons blur out while incoming icons focus in.
 */
export function IconMorph({ activeKey, items, className }: IconMorphProps) {
  return (
    <span className={cn("pearl-icon-switch", className)} aria-hidden="true">
      {items.map((item) => (
        <span
          key={item.key}
          className="pearl-icon-switch-slot"
          data-active={item.key === activeKey ? "true" : "false"}
        >
          {item.icon}
        </span>
      ))}
    </span>
  );
}
