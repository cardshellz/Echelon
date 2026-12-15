import * as React from "react";
import { cn } from "@/lib/utils";

export interface PageHeaderProps {
  title: string;
  description?: React.ReactNode;
  status?: React.ReactNode;
  primaryAction?: React.ReactElement;
  className?: string;
}

/** Supply the action here or in ActionFooter, depending on where the task ends. */
export function PageHeader({ title, description, status, primaryAction, className }: PageHeaderProps) {
  return (
    <header className={cn("ec-page-header", className)}>
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <h1>{title}</h1>
          {status}
        </div>
        {description != null && <div className="ec-workspace-description">{description}</div>}
      </div>
      {primaryAction}
    </header>
  );
}

export interface WorkspacePanelProps {
  title: string;
  description?: React.ReactNode;
  action?: React.ReactElement;
  children: React.ReactNode;
  className?: string;
}

export function WorkspacePanel({ title, description, action, children, className }: WorkspacePanelProps) {
  const headingId = React.useId();
  return (
    <section aria-labelledby={headingId} className={cn("ec-workspace-panel", className)}>
      <div className="ec-panel-header">
        <div className="min-w-0">
          <h2 id={headingId}>{title}</h2>
          {description != null && <div className="ec-workspace-description">{description}</div>}
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

export interface WorkspaceMetric {
  label: string;
  value: React.ReactNode;
  detail?: React.ReactNode;
}

export interface MetricStripProps {
  metrics: readonly WorkspaceMetric[];
  className?: string;
  "aria-label"?: string;
}

/** Supply distinct labels and already formatted values, including explicit unknown states. */
export function MetricStrip({ metrics, className, "aria-label": label }: MetricStripProps) {
  if (!metrics.length) return null;
  return (
    <dl aria-label={label} className={cn("ec-metric-strip", className)}>
      {metrics.map(metric => (
        <div key={metric.label}>
          <dt>{metric.label}</dt>
          <dd>
            <div className="ec-metric-value">{metric.value}</div>
            {metric.detail != null && <div className="ec-metric-detail">{metric.detail}</div>}
          </dd>
        </div>
      ))}
    </dl>
  );
}

export type StatusTone = "neutral" | "info" | "positive" | "attention" | "error";

export interface StatusPillProps {
  tone?: StatusTone;
  children: string;
  className?: string;
}

export function StatusPill({ tone = "neutral", children, className }: StatusPillProps) {
  return <span className={cn("ec-status-pill", className)} data-tone={tone}>{children}</span>;
}

export interface ActionFooterProps {
  summary?: React.ReactNode;
  primaryAction: React.ReactElement;
  secondaryAction?: React.ReactElement;
  className?: string;
  "aria-label"?: string;
}

export function ActionFooter({
  summary,
  primaryAction,
  secondaryAction,
  className,
  "aria-label": label = "Actions",
}: ActionFooterProps) {
  return (
    <div role="group" aria-label={label} className={cn("ec-action-footer", className)}>
      {summary != null && <div className="ec-action-summary">{summary}</div>}
      <div className="ec-action-buttons">
        {secondaryAction}
        {primaryAction}
      </div>
    </div>
  );
}
