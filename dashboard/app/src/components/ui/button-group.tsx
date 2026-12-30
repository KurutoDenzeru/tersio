import * as React from "react"
import { cn } from "cn"

function ButtonGroup({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      role="group"
      data-slot="button-group"
      className={cn(
        "flex w-fit items-stretch rounded-lg select-none [&>*]:relative [&>*:not(:first-child)]:rounded-l-none [&>*:not(:last-child)]:rounded-r-none [&>*:not(:first-child)]:-ml-px [&>*]:flex-1",
        className,
      )}
      {...props}
    />
  )
}

export { ButtonGroup }
