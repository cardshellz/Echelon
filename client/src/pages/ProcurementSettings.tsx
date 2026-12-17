// This page distinguishes settings with runtime consumers from retained options.
// Saved values remain readable even when their feature is unavailable.
import React, { useRef, useState } from "react";
import { procurementSettingsSnapshotSchema as settingsSchema, type ProcurementSettingKey, type ProcurementSettings } from "@shared/procurement/procurement-settings";
import { financialCommandFetchJson, FinancialCommandRequestError } from "@/lib/financial-command";
import { useAuth } from "@/lib/auth";
import { Button } from "@/components/ui/button";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Card, CardContent } from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { useToast } from "@/hooks/use-toast";
import { Settings2 } from "lucide-react";
import { PurchaseTaxTypesSettings } from "@/features/purchasing/PurchaseTaxTypes";
import { Link } from "wouter";

type SettingsIntent = { key: ProcurementSettingKey; value: boolean; expectedRevision: number; idempotencyKey: string };

type SettingMeta = {
  key: keyof ProcurementSettings;
  label: string;
  description: string;
  category: "Approvals" | "Create & Send" | "Receiving" | "Reconciliation" | "Planning";
  active: boolean; // Enabled only after tracing a current runtime consumer.
};

// Verified consumers are named beside each available option. Retained options
// have storage projections but no behavior consumer; changing them is disabled.
const SETTING_META: SettingMeta[] = [
  {
    // purchasing.service.ts:sendWithLockedEconomics/getMatchingApprovalTierTx
    key: "requireApproval",
    label: "Require approval",
    description:
      "Leave off for Solo Fast-Track mode (1-person purchasing). Turn on when you want POs at or above configured dollar thresholds to require multi-person approval before sending.",
    category: "Approvals",
    active: true,
  },
  {
    key: "autoSendOnApprove",
    label: "Auto-send on approve",
    description:
      "This option does not send a purchase or advance its status after approval.",
    category: "Create & Send",
    active: false,
  },
  {
    // PurchaseOrders.tsx:handleNewPoClick and direct purchase detail routing.
    key: "useNewPoEditor",
    label: "Use the new PO editor",
    description:
      "Use the full-page editor for new and editable purchase orders. When off, new purchases open in the original dialog.",
    category: "Create & Send",
    active: true,
  },
  {
    // PurchaseOrderEdit.tsx:showIncotermsField. US is always hidden there.
    key: "hideIncotermsDomestic",
    label: "Hide incoterms until supplier country is known",
    description:
      "In the full-page PO editor, hide incoterms while the supplier country is unknown. US suppliers always hide the field; other known countries show it.",
    category: "Create & Send",
    active: true,
  },
  {
    key: "requireAcknowledgeBeforeReceive",
    label: "Require vendor acknowledgement before receive",
    description:
      "This option does not enforce vendor acknowledgement before receiving.",
    category: "Receiving",
    active: false,
  },
  {
    key: "enableShipmentTracking",
    label: "Enable shipment tracking",
    description:
      "This option does not control shipment fields or connect carrier tracking.",
    category: "Receiving",
    active: false,
  },
  {
    key: "autoPutawayLocation",
    label: "Auto-fill putaway location",
    description:
      "This option does not choose or prefill a receiving location.",
    category: "Receiving",
    active: false,
  },
  {
    key: "oneClickReceiveStart",
    label: "One-click start receive",
    description:
      "This option does not start receipts automatically.",
    category: "Receiving",
    active: false,
  },
  {
    // purchasing-lifecycle-actions.ts verifies this policy again in the closing transaction.
    key: "autoCloseOnReconcile",
    label: "Auto-close on reconcile",
    description:
      "Completion is calculated from receipts, bills and costs. Automatic status updates also require approval for the pilot.",
    category: "Reconciliation",
    active: true,
  },
  {
    // App.tsx:ReorderAnalysisRoute and AppShell.tsx procurement nav label
    key: "useNewReorderCockpit",
    label: "Use the new Reorder Engine cockpit",
    description:
      "Use the Reorder Engine for purchasing recommendations and planning review. When off, Reorder Analysis opens the original page. The original page remains available at /reorder-analysis/legacy.",
    category: "Planning",
    active: true,
  },
];

// Group settings by category for rendering.
const CATEGORY_ORDER: SettingMeta["category"][] = [
  "Approvals",
  "Create & Send",
  "Receiving",
  "Reconciliation",
  "Planning",
];

export default function ProcurementSettings() {
  const { toast } = useToast();
  const { hasPermission } = useAuth();
  const canEdit = hasPermission("settings", "edit");
  const qc = useQueryClient();
  const pendingWrite = useRef(false);
  const [unresolvedIntent, setUnresolvedIntent] = useState<SettingsIntent | null>(null);

  const query = useQuery({
    queryKey: ["/api/settings/procurement"],
    queryFn: async ({ signal }) => {
      const res = await fetch("/api/settings/procurement", { credentials: "include", signal });
      if (!res.ok) throw new Error("Failed to load procurement settings");
      return settingsSchema.parse(await res.json());
    },
  });
  // Other screens share this query key and may have populated its cache first.
  const parsedSettings = settingsSchema.safeParse(query.data);
  const settings = parsedSettings.success ? parsedSettings.data : undefined;
  const loadFailed = query.isError || (query.data !== undefined && !parsedSettings.success);

  const patchMutation = useMutation({
    mutationFn: async ({ key, value, expectedRevision, idempotencyKey }: SettingsIntent) => {
      await qc.cancelQueries({ queryKey: ["/api/settings/procurement"] });
      const body = await financialCommandFetchJson<unknown>("/api/settings/procurement", {
        method: "PATCH",
        credentials: "include",
        headers: { "Content-Type": "application/json", "Idempotency-Key": idempotencyKey },
        body: JSON.stringify({ key, value, expectedRevision }),
      });
      const parsed = settingsSchema.safeParse(body);
      if (!parsed.success) {
        throw new FinancialCommandRequestError("The saved response was incomplete. Retry the saved change to recover its confirmed result.", {
          status: 200, code: "PROCUREMENT_SETTINGS_RESPONSE_INVALID", retryable: true, ambiguous: true,
        });
      }
      return parsed.data;
    },
    onSuccess: (data) => {
      setUnresolvedIntent(null);
      qc.setQueryData(["/api/settings/procurement"], data);
      // A replay is the original result; another administrator may since have
      // changed policy. Refresh before offering another edit.
      void qc.invalidateQueries({ queryKey: ["/api/settings/procurement"] });
    },
    onError: async (error: Error, intent) => {
      setUnresolvedIntent(error instanceof FinancialCommandRequestError && error.ambiguous ? intent : null);
      toast({ title: "Could not confirm setting change", description: error.message, variant: "destructive" });
      // A failed response might follow a committed write. Read saved state;
      // never leave an optimistic or guessed value displayed as confirmed.
      await qc.invalidateQueries({ queryKey: ["/api/settings/procurement"] });
    },
    onSettled: () => { pendingWrite.current = false; },
  });

  function onToggle(key: keyof ProcurementSettings, next: boolean) {
    const available = SETTING_META.find((meta) => meta.key === key)?.active === true;
    if (!canEdit || !available || !settings || loadFailed || query.isFetching || pendingWrite.current || unresolvedIntent) return;
    pendingWrite.current = true;
    patchMutation.mutate({ key, value: next, expectedRevision: settings.revision, idempotencyKey: crypto.randomUUID() });
  }

  return (
    <div className="p-4 md:p-6 space-y-4 max-w-3xl mx-auto">
      <div>
        <h1 className="text-xl md:text-2xl font-bold flex items-center gap-2">
          <Settings2 className="h-5 w-5 md:h-6 md:w-6" />
          Procurement Settings
        </h1>
        <p className="text-sm text-muted-foreground">
          Available settings control current purchasing behavior. Saved preferences for unavailable options remain visible below.
        </p>
        {!canEdit && <p className="mt-2 text-sm">Your role has read-only access to these settings.</p>}
      </div>

      <PurchaseTaxTypesSettings />

      {hasPermission("inventory_planning", "view") && (
        <Card>
          <CardContent className="space-y-2 p-4">
            <h2 className="font-semibold">Stock held back from channels</h2>
            <p className="text-sm text-muted-foreground">
              How many units of each SKU are kept back from every sales channel. It is set in Channel
              Inventory and is separate from the purchasing reorder buffer (safetyStockDays) on this page.
            </p>
            <div className="flex flex-wrap gap-2">
              <Button asChild variant="outline">
                <Link href="/channels/inventory?view=available-stock">Open Available stock</Link>
              </Button>
              <Button asChild variant="ghost">
                <Link href="/settings/procurement/promise-safety">Hold back by days of recent sales</Link>
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {query.isLoading && <p role="status" className="text-sm">Loading procurement settings…</p>}
      {loadFailed && (
        <div role="alert" className="rounded border p-3 text-sm">
          {settings ? "Settings could not be refreshed. Shown values may be outdated." : "Procurement settings could not be loaded."}
          <Button variant="link" disabled={query.isFetching} onClick={() => query.refetch()}>Retry settings</Button>
        </div>
      )}
      {patchMutation.isPending && <p role="status" className="text-sm">Confirming saved setting…</p>}
      {patchMutation.isError && <p role="alert" className="text-sm text-destructive">The save was not confirmed. Review the current saved value before trying again.</p>}
      {unresolvedIntent && (
        <div className="rounded border p-3 text-sm space-y-2">
          <p>A previous change has an uncertain outcome. Recover that result before making another change.</p>
          <Button disabled={!canEdit || patchMutation.isPending} onClick={() => {
            if (pendingWrite.current) return;
            pendingWrite.current = true;
            patchMutation.mutate(unresolvedIntent);
          }}>Retry saved change</Button>
        </div>
      )}

      {settings && CATEGORY_ORDER.map((category) => {
        const items = SETTING_META.filter((meta) => meta.category === category && meta.active);
        if (items.length === 0) return null;
        return (
          <div key={category} className="space-y-2">
            <h2 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground pt-2">{category}</h2>
            {items.map((meta) => {
              const value = settings[meta.key];
              const settingId = `procurement-setting-${meta.key}`;
              return (
                <Card key={meta.key} data-setting={meta.key}>
                  <CardContent className="p-4 flex items-start justify-between gap-4">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <Label htmlFor={settingId} className="text-base font-medium">{meta.label}</Label>
                        <Badge variant="outline" className="text-xs">Available</Badge>
                        {meta.key === "requireApproval" && (
                          <Badge variant={value ? "secondary" : "default"} className="text-xs">
                            {value ? "Team Approval Mode" : "Solo Fast-Track Mode"}
                          </Badge>
                        )}
                      </div>
                      <p id={`${settingId}-description`} className="text-sm text-muted-foreground mt-1">{meta.description}</p>
                    </div>
                    <div className="shrink-0 pt-1">
                      <Switch
                        id={settingId}
                        checked={value}
                        disabled={!canEdit || patchMutation.isPending || query.isFetching || loadFailed || unresolvedIntent !== null}
                        onCheckedChange={(checked) => onToggle(meta.key, checked)}
                        aria-label={meta.label}
                        aria-describedby={`${settingId}-description`}
                      />
                    </div>
                  </CardContent>
                </Card>
              );
            })}
          </div>
        );
      })}

      {settings && (
        <div className="space-y-2 pt-4 border-t">
          <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            Retained Legacy Preferences (Inactive)
          </h2>
          {SETTING_META.filter((meta) => !meta.active).map((meta) => {
            const value = settings[meta.key];
            const settingId = `procurement-setting-${meta.key}`;
            return (
              <Card key={meta.key} data-setting={meta.key} className="opacity-75">
                <CardContent className="p-3.5 flex items-start justify-between gap-4">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <Label htmlFor={settingId} className="text-sm font-medium text-muted-foreground">{meta.label}</Label>
                      <Badge variant="outline" className="text-xs">Unavailable</Badge>
                    </div>
                    <p id={`${settingId}-description`} className="text-xs text-muted-foreground mt-1">{meta.description}</p>
                    <p id={`${settingId}-availability`} className="mt-1 text-xs text-muted-foreground">Saved preference: {value ? "On" : "Off"}. This option has no effect.</p>
                  </div>
                  <div className="shrink-0 pt-1">
                    <Switch
                      id={settingId}
                      checked={value}
                      disabled={true}
                      onCheckedChange={(checked) => onToggle(meta.key, checked)}
                      aria-label={meta.label}
                      aria-describedby={`${settingId}-description ${settingId}-availability`}
                    />
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}
