import type { HTMLAttributes } from "react";
import { cn } from "./cn";

export function Separator({
  className,
  orientation = "horizontal",
  style,
  ...props
}: HTMLAttributes<HTMLHRElement> & {
  orientation?: "horizontal" | "vertical";
}) {
  return (
    <hr
      style={{ margin: 0, border: 0, ...style }}
      aria-orientation={orientation}
      data-orientation={orientation}
      className={cn("ui-separator", className)}
      {...props}
    />
  );
}
