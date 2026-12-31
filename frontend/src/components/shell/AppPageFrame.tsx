import type { ReactNode } from "react";

interface AppPageFrameProps {
  children: ReactNode;
  className?: string;
}

export function AppPageFrame({ children, className }: AppPageFrameProps) {
  return <div className={`app-page-frame${className ? ` ${className}` : ""}`}>{children}</div>;
}

