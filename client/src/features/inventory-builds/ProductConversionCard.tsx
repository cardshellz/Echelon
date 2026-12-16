import { exclusivePackageOutputConflicts } from "@shared/inventory/package-conversion-routes";
import React, { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "wouter";
import { ArrowRightLeft, RefreshCw } from "lucide-react";
import type { SupplyTransformationsAdminView, TransformationAdminModel } from "@shared/types/inventory-availability-admin";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useAuth } from "@/lib/auth";
import { prefillPathsFromModel, transformationRuntimeLabel } from "@/pages/supply-transformations-model";
import { archivedTransformationVariantIds, prepareTransformationDraft } from "@shared/inventory/transformation-draft-lifecycle";
import { ArchivedTransformationNotice } from "./ArchivedTransformationNotice";
import { ProductRecipeRules } from "./ProductRecipeRules";
import { INVENTORY_BEHAVIORS } from "@shared/inventory/inventory-behavior";
import { PackageDirectedRules } from "./PackageDirectedRules";
import { ProductDefinitionReview } from "./ProductDefinitionReview";
import {
  beginPackageConversionEdit, buildPackageConversionCommand, loadProductConversions,
  PACKAGE_CONVERSION_AUDIT_NOTE, packageConversionEditIssues, packageConversionHasChanges,
  PackageConversionHttpError, savePackageConversionCommand, transformationQueryKey,
  type PackageConversionCommand, type PackageConversionEdit,
  changeInventoryBehavior, modelInventoryBehavior,
} from "./package-conversion-draft";

type Props = { productId: number; enabled: boolean };
function useProductConversions(productId: number, enabled: boolean) {
  return useQuery({
    queryKey: transformationQueryKey(productId),
    queryFn: ({ signal }) => loadProductConversions(productId, signal),
    enabled: enabled && Number.isSafeInteger(productId) && productId > 0,
    retry: false,
  });
}

function verifiedActiveModel(view: SupplyTransformationsAdminView) {
  return view.activeModel?.lifecycleStatus === "sealed"
    && view.head?.activeModelId === view.activeModel.id
    && view.activeModel.productId === view.product.id ? view.activeModel : null;
}

function ModelSummary({ view, editing, draft = false }: { view: SupplyTransformationsAdminView; editing: boolean; draft?: boolean }) {
  const model = editing || draft ? view.draftModel ?? verifiedActiveModel(view) : verifiedActiveModel(view);
  const allowedCount = model?.paths.filter(path => path.authorityState === "allowed").length ?? 0;
  return <div className="space-y-1 text-sm" data-testid="product-conversion-model-summary">
    <div className="flex flex-wrap items-center gap-2">
      <Badge variant="outline">{editing ? "Your changes — not live"
        : draft && view.draftModel ? `Saved draft · v${view.draftModel.version} · not live`
        : model ? `${view.runtimeSelection?.authority === "canonical" ? "Active rules" : "Approved rules — runtime not confirmed"} · v${model.version}`
          : "No active conversion model"}</Badge>
      {!editing && model && <Badge variant={model.validationState === "valid" ? "secondary" : "destructive"}>
        {model.validationState === "valid" ? "Validated" : "Needs review"}
      </Badge>}
      {!editing && <span>{allowedCount} allowed direction{allowedCount === 1 ? "" : "s"} · {model?.bindings.length ?? 0} recipe bindings</span>}
    </div>
    <p className="text-xs text-muted-foreground">{transformationRuntimeLabel(view)}.</p>
    {editing && <p className="text-xs text-muted-foreground">Saving a draft does not change active rules.</p>}
  </div>;
}

function stalePathPairs(view: SupplyTransformationsAdminView, model: TransformationAdminModel) {
  const byId = new Map(view.variants.map(v => [v.id, v]));
  return new Set(model.paths.filter(p => {
    const source = byId.get(p.sourceVariantId), destination = byId.get(p.destinationVariantId);
    return !source?.isActive || !destination?.isActive || source.unitsPerVariant !== p.sourceUnitsPerVariant
      || destination.unitsPerVariant !== p.destinationUnitsPerVariant;
  }).map(p => `${p.sourceVariantId}:${p.destinationVariantId}`));
}

/** Catalog access alone must not issue a planning request or expose cached planning data. */
export function ProductConversionSummary({ productId, enabled }: Pick<Props, "productId" | "enabled">) {
  const { hasPermission } = useAuth();
  if (!hasPermission("inventory_planning", "view")) return <p className="text-xs text-muted-foreground">
    Inventory planning view permission is required to see conversion rules.
  </p>;
  return <AuthorizedConversionSummary productId={productId} enabled={enabled} />;
}

function AuthorizedConversionSummary({ productId, enabled }: Pick<Props, "productId" | "enabled">) {
  const query = useProductConversions(productId, enabled);
  if (query.isError) return <p role="alert" className="text-xs text-destructive">Conversion status unavailable. Open Variants to reload.</p>;
  if (!query.data) return <p className="text-xs text-muted-foreground">Loading conversion status…</p>;
  return <ActivePackageSharingSummary view={query.data} />;
}

function ActivePackageSharingSummary({ view }: { view: SupplyTransformationsAdminView }) {
  const inlinePathLimit = 3;
  // A draft is proposed authority. Only the matching sealed head can describe
  // approved package sharing, and the runtime label separately proves its use.
  const model = verifiedActiveModel(view);
  const stale = model ? stalePathPairs(view, model) : new Set<string>();
  const paths = model?.paths.filter(path => path.authorityState === "allowed"
    && !stale.has(`${path.sourceVariantId}:${path.destinationVariantId}`)) ?? [];
  const variants = new Map(view.variants.map(variant => [variant.id, variant]));
  const variantLabel = (variantId: number) => {
    const variant = variants.get(variantId);
    return variant?.sku ?? variant?.name ?? `Variant #${variantId}`;
  };
  const pathList = <ul className="space-y-1">
    {paths.map(path => <li key={`${path.sourceVariantId}:${path.destinationVariantId}`} className="break-words">
      {path.inputQty} {variantLabel(path.sourceVariantId)} → {path.outputQty} {variantLabel(path.destinationVariantId)}
    </li>)}
  </ul>;
  return <div className="space-y-2 text-xs" data-testid="product-conversion-active-summary">
    {model && <p className="font-medium">{INVENTORY_BEHAVIORS.find(option => option.value === modelInventoryBehavior(model))?.label}</p>}
    <p className="font-medium">{transformationRuntimeLabel(view)}.</p>
    <div>
      <p className="font-medium">Sealed package sharing{model ? ` · v${model.version}` : ""}</p>
      {!model ? <p className="text-muted-foreground">
        {view.activeModel ? "The sealed model could not be verified against its saved head." : "No sealed model is recorded."}
      </p> : paths.length === 0 ? <p className="text-muted-foreground">No allowed package-sharing directions.</p>
        : paths.length <= inlinePathLimit ? pathList
          : <details><summary className="cursor-pointer">{paths.length} allowed directions</summary>{pathList}</details>}
    </div>
    {stale.size > 0 && <p role="status">Some rules no longer match the active SKUs or their sizes. Review in Variants.</p>}
    {view.draftModel && <Badge variant="outline">Proposed draft v{view.draftModel.version} — not live</Badge>}
  </div>;
}

export function ProductConversionCard(props: Props) {
  const { user, hasPermission } = useAuth();
  if (!hasPermission("inventory_planning", "view")) return <Card>
    <CardHeader><CardTitle className="text-base">Inventory behavior</CardTitle></CardHeader>
    <CardContent className="text-sm text-muted-foreground">Inventory planning view permission is required to see conversion rules.</CardContent>
  </Card>;
  return <AuthorizedConversionCard key={`${props.productId}:${user?.id}`} {...props}
    canEdit={hasPermission("inventory_planning", "edit")} />;
}

function AuthorizedConversionCard({ productId, enabled, canEdit }: Props & { canEdit: boolean }) {
  const query = useProductConversions(productId, enabled);
  const queryClient = useQueryClient();
  const [workingEdit, setEdit] = useState<PackageConversionEdit | null>(null);
  const [draftPanel, setDraftPanel] = useState(false);
  const edit = draftPanel ? workingEdit : null;
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [applyBlocked, setApplyBlocked] = useState(false);
  const pendingCommand = useRef<PackageConversionCommand | null>(null);
  const mutation = useMutation({
    mutationFn: savePackageConversionCommand,
    onSuccess: async result => {
      pendingCommand.current = null;
      setEdit(null); setError(null); setConflict(false); setUncertain(false);
      setMessage(`Draft v${result.version} saved. Live conversion rules and inventory are unchanged. Review and apply the saved draft below to update the active rules.`);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: transformationQueryKey(productId) }),
        queryClient.invalidateQueries({ queryKey: ["/api/inventory-planning/admin/migration-queue"] }),
      ]);
    },
    onError: (failure: Error) => {
      const rejected = failure instanceof PackageConversionHttpError && failure.status >= 400 && failure.status < 500;
      const stale = failure instanceof PackageConversionHttpError && failure.status === 409;
      setConflict(stale);
      setUncertain(!rejected);
      if (rejected) pendingCommand.current = null;
      setError(stale ? "The draft or its references changed. Reload and review before editing again. Your edit was not applied."
        : rejected ? failure.message
        : "The save outcome is unknown. Retry the same save to check its recorded result; do not start a second draft.");
    },
  });
  const view = edit?.baseline ?? query.data;
  // Pending drafts must never masquerade as the current rules. Editing alone
  // selects the captured draft baseline; normal viewing follows the active head.
  const showingSavedDraft = draftPanel && !!view?.draftModel;
  const model = view ? (edit || showingSavedDraft ? view.draftModel ?? verifiedActiveModel(view) : verifiedActiveModel(view)) : null;
  const paths = edit?.paths ?? (model ? prefillPathsFromModel(model, 1).paths : []);
  // Read-only view flags steps whose package size changed after approval;
  // the edit view has already recalculated them (shown in the notice below).
  const stalePairs = !edit && view && model ? stalePathPairs(view, model) : new Set<string>();

  const issues = view ? packageConversionEditIssues(view) : [];
  const behavior = edit?.inventoryBehavior ?? (model ? modelInventoryBehavior(model) : null);
  const hasUnsavedChanges = edit !== null && packageConversionHasChanges(edit);
  const draftOutputConflicts = edit ? exclusivePackageOutputConflicts(edit.paths, edit.exclusivePackageOutputs).length : 0;
  const busy = mutation.isPending || uncertain || conflict || applyBlocked;
  const advancedUrl = `/inventory/supply-transformations?productId=${productId}`;
  const save = () => {
    if (!edit || !canEdit || conflict || mutation.isPending) return;
    try {
      pendingCommand.current ??= buildPackageConversionCommand(edit, `catalog-conversions:${productId}:${crypto.randomUUID()}`);
      mutation.mutate(pendingCommand.current);
    } catch (failure) { setError(failure instanceof Error ? failure.message : "Review the conversion directions."); }
  };
  return <div className="space-y-4">
    <Card data-testid="product-conversion-card">
      <CardHeader className="p-3 md:p-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div><CardTitle className="flex items-center gap-2 text-base md:text-lg"><ArrowRightLeft className="h-4 w-4" />
            Package conversions</CardTitle>
            <CardDescription className="mt-1">Choose how this product can supply inventory. These same rules govern ATP, replenishment, picking and builds.</CardDescription>
          </div>
          <Button asChild variant="outline" size="sm"><Link href={advancedUrl}>Detailed rules</Link></Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-4 p-3 pt-0 md:p-6 md:pt-0">
        {query.isError && !edit ? <div role="alert" className="space-y-2 text-sm text-destructive">
          <p>Conversion rules could not be loaded. No editing is available.</p>
          <Button size="sm" variant="outline" onClick={() => query.refetch()}><RefreshCw className="mr-2 h-4 w-4" />Retry</Button>
        </div> : !view ? <p className="text-sm text-muted-foreground">Loading conversion rules…</p> : <>
          <div className="flex gap-2" aria-label="Rule versions">
            <Button size="sm" variant={!draftPanel ? "default" : "outline"} aria-pressed={!draftPanel}
              disabled={mutation.isPending || uncertain || applyBlocked} onClick={() => setDraftPanel(false)}>Active rules</Button>
            <Button size="sm" variant={draftPanel ? "default" : "outline"} aria-pressed={draftPanel}
              disabled={mutation.isPending || uncertain || applyBlocked || (!workingEdit && !view.draftModel)}
              onClick={() => setDraftPanel(true)}>Draft</Button>
          </div>
          <ModelSummary view={view} editing={edit !== null} draft={showingSavedDraft} />
          {model && model.inventoryBehavior === undefined && <p className="text-xs text-muted-foreground">
            Existing model: the selection below describes its saved rules. Saving records an explicit behavior on a new version; live rules stay unchanged until Apply.
          </p>}
          <fieldset>
            <legend id={"inventory-behavior-label-" + productId} className="mb-2 text-sm font-medium">Product inventory behavior</legend>
            <RadioGroup aria-labelledby={"inventory-behavior-label-" + productId} disabled={!edit || busy}
              className="grid gap-2 lg:grid-cols-3" value={behavior ?? ""} onValueChange={value => {
                const option = INVENTORY_BEHAVIORS.find(choice => choice.value === value);
                if (edit && option) {
                  setEdit(changeInventoryBehavior(edit, option.value)); setError(null); pendingCommand.current = null;
                }
              }}>
              {INVENTORY_BEHAVIORS.map(option => {
                const id = "inventory-behavior-" + productId + "-" + option.value;
                return <Label key={option.value} htmlFor={id}
                  className={"flex items-start gap-2 rounded-md border p-3 " +
                    (edit && !busy ? "cursor-pointer " : "") + (behavior === option.value ? "border-primary bg-primary/5" : "")}>
                  <RadioGroupItem id={id} value={option.value} aria-labelledby={id + "-label"} aria-describedby={id + "-description"} />
                  <span><span id={id + "-label"} className="block text-sm font-medium">{option.label}</span>
                    <span id={id + "-description"} className="mt-1 block text-xs text-muted-foreground">{option.description}</span></span>
                </Label>;
              })}
            </RadioGroup>
          </fieldset>
          {edit && model && <ArchivedTransformationNotice view={view}
            lifecycle={prepareTransformationDraft(model, archivedTransformationVariantIds(view))} />}
          {edit && <p className="text-xs text-muted-foreground">Changing behavior clears incompatible directions and recipe selections in this draft. Exclusive limits must be removed explicitly. It does not delete recipe definitions or move physical inventory.</p>}
          {!edit && !draftPanel && view.draftModel && <div className="rounded-md border bg-muted/30 p-3 text-sm">
            <p className="font-medium">Draft changes available · Draft v{view.draftModel.version}</p>
            <p className="text-muted-foreground">The rules below have not been replaced by this draft.</p>
          </div>}
          {behavior === "package_hierarchy" || (edit?.exclusivePackageOutputs.length ?? 0) > 0 ?
            <PackageDirectedRules variants={view.variants} paths={paths} edit={edit} disabled={busy}
              draft={showingSavedDraft} stalePairs={stalePairs} limits={edit?.exclusivePackageOutputs ?? model?.exclusivePackageOutputs ?? []}
              onChange={next => { setEdit(next); setError(null); pendingCommand.current = null; }} />
            : behavior === "build_managed" ? <ProductRecipeRules view={view} model={model ?? null} edit={edit} disabled={busy}
            onChange={next => { setEdit(next); setError(null); pendingCommand.current = null; }} />
            : <p className="text-sm text-muted-foreground">{behavior === "physical_only"
              ? "Each SKU uses only its own physical stock. No conversion or build is allowed."
              : "No behavior has been configured. Edit inventory behavior to prepare this product's rules."}</p>}
            {issues.length > 0 && <div className="rounded-md border bg-muted/30 p-3 text-sm">
              <p className="font-medium">This model needs the detailed editor</p>
              <ul className="mt-2 list-disc space-y-1 pl-5">{issues.map(issue => <li key={issue}>{issue}</li>)}</ul>
            </div>}
            {!canEdit && <p className="text-sm text-muted-foreground">View only. Inventory planning edit permission is required to change directions.</p>}
            {canEdit && !edit && <Button variant="outline" disabled={applyBlocked || issues.length > 0 || query.isFetching}
              onClick={() => {
                if (!query.data) return;
                try { setEdit(workingEdit ?? beginPackageConversionEdit(query.data)); setDraftPanel(true); setMessage(null); setError(null); }
                catch (failure) { setError(failure instanceof Error ? failure.message : "Reload before editing."); }
              }}>{view.draftModel ? "Continue editing draft" : "Edit inventory behavior"}</Button>}
            {edit && <div className="space-y-3 border-t pt-4">
              <p className="text-xs text-muted-foreground">Save creates a draft only. Automatic audit note: {PACKAGE_CONVERSION_AUDIT_NOTE}</p>
              {!hasUnsavedChanges && view.draftModel && <p role="status" className="text-sm">
                These selections are already saved in draft v{view.draftModel.version}. Review and apply the saved draft below to update the active rules.
              </p>}
              <div className="flex flex-wrap gap-2">
                <Button onClick={save} disabled={!canEdit || mutation.isPending || conflict || applyBlocked || !hasUnsavedChanges || draftOutputConflicts > 0}>
                  {mutation.isPending ? "Saving…" : uncertain ? "Retry same save" : "Save draft"}</Button>
                <Button variant="outline" disabled={mutation.isPending || uncertain || applyBlocked} onClick={async () => {
                  setEdit(null); setDraftPanel(false); setError(null); setConflict(false); pendingCommand.current = null;
                  await query.refetch();
                }}>{conflict ? "Reload and review" : "Cancel"}</Button>
              </div>
            </div>}
        </>}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {edit && edit.unitRefreshes.length > 0 && <div role="status" className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm dark:bg-amber-950/30" data-testid="conversion-unit-refreshes">
          <p className="font-medium">Updated for new package sizes</p>
          <ul className="mt-1 list-disc space-y-1 pl-5">{edit.unitRefreshes.map(refresh => (
            <li key={`${refresh.sourceVariantId}:${refresh.destinationVariantId}`}>
              {refresh.sourceLabel} → {refresh.destinationLabel}: was {refresh.before.inputQty} → {refresh.before.outputQty}
              {" "}(at {refresh.before.sourceUnitsPerVariant} / {refresh.before.destinationUnitsPerVariant} units), now {refresh.after.inputQty} → {refresh.after.outputQty}
            </li>))}</ul>
          <p className="mt-1 text-muted-foreground">Save the draft, then review and apply it to make this live.</p>
        </div>}
        {message && <p role="status" className="text-sm text-green-700 dark:text-green-300">{message}</p>}
        {view && (!workingEdit || (edit && !hasUnsavedChanges && view.draftModel)) && <ProductDefinitionReview key={productId} view={view}
          onApplyBlockedChange={setApplyBlocked} onApplied={() => { setEdit(null); setDraftPanel(false); }} />}
      </CardContent>
    </Card>
  </div>;
}
