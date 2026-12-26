"use client"

import * as React from "react"
import { cn } from "cn"

export const TooltipSurface = React.forwardRef<HTMLDivElement, React.ComponentProps<"div">>(
  function TooltipSurface({ className, ...props }, ref) {
    return (
      <div
        ref={ref}
        data-slot="tooltip-surface"
        className={cn(
          "grid min-w-32 items-start gap-1.5 rounded-lg border border-border/50 bg-background px-2.5 py-1.5 text-xs shadow-xl",
          className,
        )}
        {...props}
      />
    )
  },
)
