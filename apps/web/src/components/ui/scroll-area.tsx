import type { HTMLAttributes } from "react";
import { cn } from "./cn";

export function ScrollArea({
  className,
  ...props
}: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("ui-scroll-area", className)} {...props} />;
}
