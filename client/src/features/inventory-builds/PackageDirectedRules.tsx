import React, { useMemo, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { deriveLosslessPath, variantDisplayName, type PathDraft } from "@/pages/supply-transformations-model";
import { exclusivePackageOutputConflicts, packageConversionRoutes, type ExclusivePackageOutput } from "@shared/inventory/package-conversion-routes";
import type { TransformationAdminVariant } from "@shared/types/inventory-availability-admin";
import type { PackageConversionEdit } from "./package-conversion-draft";

import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

type Props = {
  variants: TransformationAdminVariant[];
  paths: PathDraft[];
  limits: ExclusivePackageOutput[];
  stalePairs: ReadonlySet<string>;
  edit: PackageConversionEdit | null;
  draft?: boolean;
  disabled: boolean;
  onChange: (edit: PackageConversionEdit) => void;
};

const pair = (a: number, b: number) => `${a}:${b}`;

export function PackageDirectedRules({ variants, paths, limits, stalePairs: stale, edit, draft, disabled, onChange }: Props) {
  const [mode, setMode] = useState<"conversion" | "limit" | null>(null);
  const [from, setFrom] = useState(0);
  const [to, setTo] = useState(0);
  const selectable = variants.filter(v => v.isActive);
  const labels = new Map(variants.map(v => [v.id, variantDisplayName(v)]));
  const label = (id: number) => labels.get(id) ?? `SKU #${id}`;
  const source = selectable.find(v => v.id === from);
  const destination = selectable.find(v => v.id === to);
  const graph = paths.filter(p => !stale.has(pair(p.sourceVariantId, p.destinationVariantId))
    && selectable.some(v => v.id === p.sourceVariantId) && selectable.some(v => v.id === p.destinationVariantId));
  const outputLimit = new Map(limits.map(l => [l.sourceVariantId, l.destinationVariantId]));
  const conflicts = exclusivePackageOutputConflicts(graph, limits);
  const path = useMemo(() => {
    if (!source || !destination || source.id === destination.id || source.unitsPerVariant === destination.unitsPerVariant) return null;
    try { return deriveLosslessPath(edit?.nextRowId ?? 1, source, destination); } catch { return null; }
  }, [source, destination, edit?.nextRowId]);
  const existing = paths.find(p => p.sourceVariantId === from && p.destinationVariantId === to);
  const candidate = mode === "limit" ? !!source && (to === 0 || (!!destination && from !== to)) : !!path && !existing;
  const open = (next: "conversion" | "limit", sourceId = 0, destinationId = 0) => {
    setFrom(sourceId); setTo(destinationId); setMode(next);
  };
  function save() {
    if (!edit || disabled || !candidate) return;
    if (mode === "limit") {
      const next = limits.filter(limit => limit.sourceVariantId !== from);
      if (to) next.push({ sourceVariantId: from, destinationVariantId: to });
      onChange({ ...edit, exclusivePackageOutputs: next.sort((a, b) => a.sourceVariantId - b.sourceVariantId) });
    } else if (path) onChange({ ...edit, paths: [...paths, path], nextRowId: edit.nextRowId + 1 });
    setMode(null);
  }
  return <div className="grid min-w-0 gap-4 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
    <section className="min-w-0 rounded-lg border" aria-label={edit || draft ? "Draft conversions" : "Active conversions"}>
      <div className="flex flex-wrap items-start justify-between gap-2 p-4">
        <div><h3 className="font-semibold">{edit || draft ? "Draft conversions" : "Active conversions"}</h3>
          <p className="text-xs text-muted-foreground">Only listed directions are approved. Reverse directions are separate rules.</p></div>
        {edit?.inventoryBehavior === "package_hierarchy" && <Button size="sm" disabled={disabled || selectable.length < 2}
          onClick={() => open("conversion")}>Add conversion</Button>}
      </div>
      {paths.length === 0 && <p className="border-t p-4 text-sm text-muted-foreground">No conversions. Each SKU uses its own stock.</p>}
      <ul>{paths.map(p => <li key={p.rowId} className="flex flex-wrap items-center justify-between gap-2 border-t p-3 text-sm">
        <span className="break-all"><strong>{p.inputQty} {label(p.sourceVariantId)}</strong>{" → "}<strong>{p.outputQty} {label(p.destinationVariantId)}</strong></span>
        <div className="flex flex-wrap gap-2">
          <Badge variant={p.authorityState === "blocked" || stale.has(pair(p.sourceVariantId, p.destinationVariantId)) ? "outline" : "secondary"}>
            {stale.has(pair(p.sourceVariantId, p.destinationVariantId)) ? "Needs review" : p.authorityState === "blocked"
              ? "Blocked" : p.operationType === "break_pack" ? "Break" : p.operationType === "assemble_pack" ? "Build" : "Recipe"}
          </Badge>
          {edit && <Button size="sm" variant="outline" disabled={disabled}
            aria-label={`Remove ${label(p.sourceVariantId)} to ${label(p.destinationVariantId)}`}
            onClick={() => onChange({ ...edit, paths: paths.filter(item => item.rowId !== p.rowId) })}>Remove</Button>}
        </div>
      </li>)}</ul>
      <p className="border-t bg-muted/20 p-3 text-xs text-muted-foreground">Package counts validate the yield. They never create a rule.</p>
    </section>
    <section className="min-w-0 rounded-lg border p-4" aria-label="What stock can supply">
      <h3 className="font-semibold">What stock can supply</h3>
      <p className="text-xs text-muted-foreground">Direct and indirect routes from each source SKU.</p>
      {selectable.length <= 10 ? <div className="mt-3 overflow-x-auto"><Table className="w-full text-left text-xs">
        <TableHeader><TableRow><TableHead scope="col" className="p-2">From / To</TableHead>{selectable.map(v =>
          <TableHead scope="col" key={v.id} className="p-2" title={label(v.id)}>{shortLabel(v)}</TableHead>)}</TableRow></TableHeader>
        <TableBody>{selectable.map(v => {
          const routes = packageConversionRoutes(graph, v.id);
          return <TableRow key={v.id} className="border-t"><TableHead scope="row" title={label(v.id)} className="p-2">{shortLabel(v)}</TableHead>
            {selectable.map(d => { const r = routes.get(d.id); return <TableCell key={d.id} className="p-2"
              title={r?.map(label).join(" → ")}>{v.id === d.id ? "Own" : !r ? "—"
                : outputLimit.has(v.id) && outputLimit.get(v.id) !== d.id ? "Conflict" : r.length === 2 ? "Direct" : "Indirect"}</TableCell>; })}
          </TableRow>; })}</TableBody></Table></div> :
        <ul className="my-3 space-y-2 text-xs">{selectable.map(v => {
          const routes = packageConversionRoutes(graph, v.id);
          return routes.size > 0 && <li key={v.id}><details><summary>{label(v.id)} · {routes.size} outputs</summary>
            <ul>{[...routes].map(([id, route]) => <li key={id}>{route.map(label).join(" → ")}</li>)}</ul>
          </details></li>;
        })}</ul>}
      <div className="mt-4 flex flex-wrap justify-between gap-2 border-t pt-3">
        <div><h4 className="text-sm font-semibold">Exclusive outputs</h4><p className="text-xs text-muted-foreground">Limit all routes from a source to one destination.</p></div>
        {edit && <Button size="sm" variant="outline" disabled={disabled || !selectable.length} onClick={() => open("limit")}>Add or edit limit</Button>}
      </div>
      {limits.length === 0 ? <p className="mt-2 text-xs text-muted-foreground">No exclusive limits configured.</p> :
        <ul className="mt-2 space-y-2 text-xs">{limits.map(l => <li key={l.sourceVariantId} className="flex flex-wrap items-center gap-2">
          <span>{label(l.sourceVariantId)} can only supply {label(l.destinationVariantId)}</span>
          {edit && <Button size="sm" variant="ghost" disabled={disabled}
            onClick={() => onChange({ ...edit, exclusivePackageOutputs: limits.filter(item => item.sourceVariantId !== l.sourceVariantId) })}>Remove limit</Button>}
        </li>)}</ul>}
      {conflicts.length > 0 && <div role="alert" className="mt-3 rounded-md border border-destructive p-2 text-xs text-destructive">
        <strong>Save blocked by exclusive outputs</strong>
        <ul>{conflicts.map(r => <li key={r.join(":")}>{r.map(label).join(" → ")}</li>)}</ul>
      </div>}
    </section>
    <Dialog open={mode !== null} onOpenChange={open => { if (!open) setMode(null); }}>
      <DialogContent><DialogHeader><DialogTitle>{mode === "limit" ? "Exclusive output" : "Add conversion"}</DialogTitle>
        <DialogDescription>{mode === "limit" ? "This limit does not add a conversion." : "Choose any two eligible SKUs and review the exact yield."}</DialogDescription></DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          <Label className="grid gap-1 text-sm">From SKU
            <NativeSelect value={from ? String(from) : ""} placeholder="Select source"
              options={selectable.map(v => ({ value: String(v.id), label: label(v.id) }))}
              onValueChange={value => {
                const id = Number(value); setFrom(id); setTo(mode === "limit" ? outputLimit.get(id) ?? 0 : 0);
              }} />
          </Label>
          <Label className="grid gap-1 text-sm">To SKU
            <NativeSelect disabled={!from} value={to ? String(to) : ""}
              placeholder={mode === "limit" ? "No exclusive limit" : "Select destination"}
              options={selectable.filter(v => v.id !== from).map(v => ({ value: String(v.id), label: label(v.id) }))}
              onValueChange={value => setTo(Number(value))} />
          </Label>
        </div>
        {mode === "conversion" && from > 0 && to > 0 && <p className="rounded-md bg-muted p-2 text-sm">
          {existing ? "That direction is already listed. Remove it before replacing it."
            : path ? `${path.inputQty} ${label(from)} → ${path.outputQty} ${label(to)}` : "These SKUs do not have a valid size-based conversion."}</p>}
        <DialogFooter><Button variant="outline" onClick={() => setMode(null)}>Cancel</Button>
          <Button disabled={!candidate || disabled} onClick={save}>{mode === "limit" ? "Save limit to draft" : "Add to draft"}</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  </div>;
}

function shortLabel(v: TransformationAdminVariant) { return v.sku?.split("-").at(-1) ?? v.name; }
