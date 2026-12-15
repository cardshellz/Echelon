import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { InventoryLocationCombobox } from "@/components/inventory/InventoryLocationCombobox";
import { filterActionableWarehouseLocations } from "@/lib/warehouse-locations";
import { useAuth } from "@/lib/auth";
import {
  putawayQuantity, putawayQueueQuery, putawayRecoveryStore, readPutawayRecovery, resolvePutawayScan, sendPutaway, type PutawayAttempt,
} from "@/lib/putaway-command";
import { useToast } from "@/hooks/use-toast";
import { ArrowRight, CheckCircle2, MapPin, Package, ScanBarcode } from "lucide-react";

import type { PutawayQueueItemDto } from "@shared/procurement/putaway-command";

interface PutawayWarehouseOption {
  id: number;
  code: string;
  name: string;
}

interface PutawayLocationOption {
  id: number;
  code: string;
  zone: string | null;
  name: string | null;
  warehouseId: number | null;
  locationType?: string | null;
  isActive?: number | null;
}

const SUGGESTION_LABELS: Record<PutawayQueueItemDto["suggestionReason"], string> = {
  primary_pick_hungry: "Hungry Primary Pick",
  primary_pick_slot: "Primary Pick Slot",
  consolidate_reserve: "Consolidate Reserve",
  empty_reserve: "Empty Reserve",
  manual_required: "Choose Destination",
};

export function PutawayQueuePanel({
  warehouses,
  receiptId,
  locations,
  canPutaway,
  onOpenReceipt,
}: {
  receiptId?: number | null;
  warehouses: PutawayWarehouseOption[];
  locations: PutawayLocationOption[];
  canPutaway: boolean;
  onOpenReceipt?: (receivingOrderId: number) => void;
}) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [warehouseFilter, setWarehouseFilter] = useState<string>("all");
  const [scanInput, setScanInput] = useState("");
  const [selectedVersion, setSelectedVersion] = useState<string | null>(null);
  const [destOverrides, setDestOverrides] = useState<Record<string, number | null>>({});
  const [qtyOverrides, setQtyOverrides] = useState<Record<string, string>>({});
  const { user } = useAuth();
  const store = useMemo(() => putawayRecoveryStore(user?.id ?? ""), [user?.id]);

  const queueQuery = useQuery(putawayQueueQuery(warehouseFilter));

  const items = (queueQuery.data ?? []).filter(item => !receiptId || item.receivingOrderId === receiptId);

  // Serialize scanner and pointer submissions in this tab, including the
  // interval before React commits the pending state after a double scan.
  const inFlight = useRef(false);
  const scanner = useRef<HTMLInputElement>(null);
  const resumeScan = useRef(false);
  const recovery = readPutawayRecovery(store);
  const putawayMutation = useMutation({
    mutationFn: (pending: PutawayAttempt) => sendPutaway(store, pending),
    retry: false,
    onSuccess: result => {
      setSelectedVersion(null);
      setQtyOverrides(({ [result.taskVersion]: _saved, ...others }) => others);
      setDestOverrides(({ [result.taskVersion]: _saved, ...others }) => others);
      toast({
        title: `Moved ${result.movedQty} to ${result.toLocationCode}`,
        description: result.remainingQty ? `${result.remainingQty} left after this transfer.` : "This receipt line is put away.",
      });
    },
    onError: (error: Error) => {
      toast({
        title: readPutawayRecovery(store).pending ? "Transfer unconfirmed" : "Transfer declined",
        description: error.message,
        variant: "destructive",
      });
    },
    onSettled: async () => {
      try {
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: ["/api/receiving/putaway-queue"] }),
          queryClient.invalidateQueries({ queryKey: ["/api/receiving"] }),
        ]);
      } finally {
        inFlight.current = false;
      }
    },
  });
  const disabled = !canPutaway || !user?.id || !!recovery.error || !!recovery.pending ||
    putawayMutation.isPending || queueQuery.isError;

  useEffect(() => {
    if (resumeScan.current && !disabled) {
      resumeScan.current = false;
      scanner.current?.focus();
    }
  }, [disabled]);

  function eligiblePutawayDestinations(item: PutawayQueueItemDto): PutawayLocationOption[] {
    return filterActionableWarehouseLocations(locations, {
      warehouseId: item.warehouseId, locationType: ["pick", "reserve"], excludeId: item.dockLocationId,
    });
  }

  function effectiveDestinationId(item: PutawayQueueItemDto): number | null {
    if (item.taskVersion in destOverrides) return destOverrides[item.taskVersion];
    return item.suggestedLocationId;
  }

  function submit(pending: PutawayAttempt) {
    if (inFlight.current) return;
    inFlight.current = true;
    resumeScan.current = pending.body.method === "scan";
    putawayMutation.mutate(pending);
  }

  function handleExecuteRow(item: PutawayQueueItemDto, method: "manual" | "scan", overrideLocationId?: number) {
    if (disabled || inFlight.current) return;
    const toLocationId = overrideLocationId ?? effectiveDestinationId(item);
    const { qty, maximum } = putawayQuantity(item, qtyOverrides[item.taskVersion]);
    if (item.blockedReason || !qty) {
      toast({
        title: "Check the dock quantity",
        description: item.blockedReason || `Enter a whole number from 1 to ${maximum}.`,
        variant: "destructive",
      });
      return;
    }
    if (!toLocationId || !eligiblePutawayDestinations(item).some(loc => loc.id === toLocationId)) {
      toast({ title: "Choose an active Pick or Reserve bin.", variant: "destructive" });
      return;
    }
    try {
      const pending = store.acquire({
        receivingLineId: item.receivingLineId, fromLocationId: item.dockLocationId, toLocationId, qty, method,
        taskVersion: item.taskVersion, remainingBefore: item.remainingQty,
      }, () => crypto.randomUUID());
      submit(pending);
    } catch (error) {
      toast({
        title: "Transfer was not sent",
        description: error instanceof Error ? error.message : "Check session storage and refresh.",
        variant: "destructive",
      });
    }
  }

  function handleScanSubmit(raw: string) {
    if (!raw.trim() || disabled || inFlight.current) return;
    setScanInput("");
    const match = resolvePutawayScan(raw, items, selectedVersion, eligiblePutawayDestinations);
    if (match.kind === "move") {
      setDestOverrides(prev => ({ ...prev, [match.task.taskVersion]: match.bin.id }));
      handleExecuteRow(match.task, "scan", match.bin.id);
      return;
    }
    if (match.kind === "selected") {
      setSelectedVersion(match.task.taskVersion);
      document.querySelector(`[data-testid="putaway-row-${match.task.receivingLineId}"]`)
        ?.scrollIntoView({ behavior: "smooth", block: "center" });
      toast({
        title: `Selected ${match.task.sku || match.task.productName}`,
        description: match.task.blockedReason || "Check the quantity, then scan a destination to move this stock.",
      });
      return;
    }
    setSelectedVersion(null);
    toast({
      title: match.kind === "ambiguous" ? "Several matches" : "Select a receipt line first",
      description: "Check the receipt and dock, then select the line and scan the destination.",
      variant: "destructive",
    });
  }

  return (
    <div className="space-y-4" data-testid="putaway-queue-panel">
      <div className="flex flex-col sm:flex-row gap-2 items-stretch sm:items-center justify-between">
        <div className="flex items-center gap-2">
          <Select value={warehouseFilter} onValueChange={value => { setWarehouseFilter(value); setSelectedVersion(null); setScanInput(""); }}>
            <SelectTrigger className="min-h-11 min-w-0 flex-1 sm:w-48" data-testid="select-putaway-warehouse">
              <SelectValue placeholder="All Warehouses" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All Warehouses</SelectItem>
              {warehouses.map((w) => (
                <SelectItem key={w.id} value={String(w.id)}>
                  {w.name} ({w.code})
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Badge variant="secondary" className="text-xs">
            {items.length} awaiting putaway
          </Badge>
        </div>

        <form
          className="flex flex-1 max-w-md items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            handleScanSubmit(scanInput);
          }}
        >
          <div className="relative flex-1">
            <ScanBarcode className="h-4 w-4 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2" />
            <Input
              ref={scanner}
              value={scanInput}
              onChange={(e) => setScanInput(e.target.value)}
              aria-label="Scan SKU or destination bin"
              placeholder="Scan SKU, then scan a bin to move stock"
              className="h-11 pl-9 text-base"
              autoComplete="off"
              disabled={disabled}
              data-testid="input-putaway-scan"
            />
          </div>
          <Button type="submit" variant="outline" className="min-h-11" disabled={disabled || !scanInput.trim()}>
            Scan
          </Button>
        </form>
      </div>

      {recovery.error && <p role="alert" className="text-sm text-destructive">{recovery.error}</p>}
      {recovery.pending && !putawayMutation.isPending && (
        <Card role="alert">
          <CardHeader>
            <CardTitle>Confirm the previous transfer</CardTitle>
            <CardDescription>
              Line {recovery.pending.body.receivingLineId} · {recovery.pending.body.qty} units to {locations.find(
                loc => loc.id === recovery.pending?.body.toLocationId,
              )?.code ?? `bin #${recovery.pending.body.toLocationId}`}. Retry this saved request before moving more stock.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Button disabled={!canPutaway || !user?.id} onClick={() => recovery.pending && submit(recovery.pending)}>
              Retry saved transfer
            </Button>
          </CardContent>
        </Card>
      )}
      {queueQuery.isError && (
        <div role="alert" className="flex items-center gap-2 text-sm">
          Could not load current dock stock.
          <Button variant="outline" onClick={() => void queueQuery.refetch()}>Reload</Button>
        </div>
      )}

      {queueQuery.isPending && (
        <Card>
          <CardContent className="p-6 text-center text-sm text-muted-foreground">
            Loading directed putaway queue…
          </CardContent>
        </Card>
      )}

      {!recovery.pending && !recovery.error && queueQuery.isSuccess && items.length === 0 && (
        <Card>
          <CardContent className="p-8 text-center space-y-2">
            <CheckCircle2 className="h-8 w-8 text-primary mx-auto" />
            <p className="font-medium">{receiptId ? "No open tasks for this receipt" : "Receiving dock is clear"}</p>
            <p className="text-xs text-muted-foreground">
              {receiptId ? "Check the warehouse filter or choose All receipts to see other deliveries." : "No dock movements are waiting in this view."}
            </p>
          </CardContent>
        </Card>
      )}

      {items.length > 0 && (
        <div className="space-y-3">
          {items.map((item) => {
            const isSelected = selectedVersion === item.taskVersion;
            const isBusy = putawayMutation.isPending && putawayMutation.variables?.body.receivingLineId === item.receivingLineId;
            const destId = effectiveDestinationId(item);
            const destOptions = eligiblePutawayDestinations(item);
            const quantity = putawayQuantity(item, qtyOverrides[item.taskVersion]);
            const blocked = disabled || !!item.blockedReason || quantity.maximum < 1;

            return (
              <Card
                key={item.taskVersion}
                data-testid={`putaway-row-${item.receivingLineId}`}
                onClick={() => !blocked && setSelectedVersion(item.taskVersion)}
                className={isSelected ? "ring-2 ring-primary border-primary" : ""}
              >
                <CardHeader className="p-3 pb-2 flex flex-row items-start justify-between gap-2 space-y-0">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <CardTitle className="text-sm font-semibold">
                        {item.productName || item.sku || `Variant #${item.productVariantId}`}
                      </CardTitle>
                      <Badge variant="outline" className="font-mono text-xs">
                        {item.sku || `VAR-${item.productVariantId}`}
                      </Badge>
                      <Badge variant="secondary" className="text-xs">
                        {item.unitsPerVariant === null ? "Review unit" : item.unitsPerVariant > 1 ? `Pack of ${item.unitsPerVariant}` : "Each"}
                      </Badge>
                    </div>
                    <CardDescription className="text-xs mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
                      {onOpenReceipt ? (
                        <Button
                          type="button"
                          variant="link"
                          className="h-auto p-0 font-mono"
                          onClick={(e) => {
                            e.stopPropagation();
                            onOpenReceipt(item.receivingOrderId);
                          }}
                        >
                          {item.receiptNumber}
                        </Button>
                      ) : (
                        <span className="font-mono">{item.receiptNumber}</span>
                      )}
                      {item.poNumber && <span>PO {item.poNumber}</span>}
                      <span className="inline-flex items-center gap-1 font-medium text-foreground">
                        <Package className="h-3.5 w-3.5" />
                        From {item.dockLocationCode} · {item.remainingQty} remaining · {item.availableOnDockQty} available
                      </span>
                    </CardDescription>
                  </div>
                  <Badge
                    variant={item.suggestionReason === "primary_pick_hungry" ? "default" : "outline"}
                    className="shrink-0 text-xs"
                  >
                    <MapPin className="h-3 w-3 mr-1" />
                    {SUGGESTION_LABELS[item.suggestionReason]}
                    {item.suggestedLocationCode ? `: ${item.suggestedLocationCode}` : ""}
                  </Badge>
                </CardHeader>
                <CardContent className="p-3 pt-1">
                  {item.blockedReason && <p role="alert" className="mb-2 text-sm text-destructive">{item.blockedReason}</p>}
                  <div className="grid grid-cols-1 md:grid-cols-[minmax(0,1fr)_120px_auto] gap-2 items-end">
                    <div>
                      <label className="text-xs font-medium text-muted-foreground block mb-1">
                        Destination Bin (Pick / Reserve)
                      </label>
                      <InventoryLocationCombobox
                        locations={destOptions}
                        value={destId}
                        onValueChange={(val) =>
                          setDestOverrides((prev) => ({ ...prev, [item.taskVersion]: val }))
                        }
                        ariaLabel={`Putaway destination for line ${item.receivingLineId}`}
                        disabled={blocked}
                        placeholder="Choose Pick or Reserve bin..."
                        searchPlaceholder="Search bins..."
                        emptyMessage="No eligible Pick or Reserve bins found."
                        allowClear
                        triggerClassName="min-h-11 w-full"
                        contentClassName="w-72 max-w-[calc(100vw-2rem)]"
                      />
                    </div>
                    <div>
                      <label className="text-xs font-medium text-muted-foreground block mb-1">
                        Putaway Qty
                      </label>
                      <Input
                        type="number"
                        inputMode="numeric"
                        min={1}
                        max={quantity.maximum}
                        value={quantity.value}
                        disabled={blocked}
                        onChange={(e) =>
                          setQtyOverrides((prev) => ({ ...prev, [item.taskVersion]: e.target.value }))
                        }
                        aria-label={`Putaway quantity for line ${item.receivingLineId}`}
                        className="min-h-11 tabular-nums"
                      />
                    </div>
                    <div className="flex gap-2">
                      <Button
                        className="min-h-11 w-full md:w-auto"
                        disabled={blocked || !quantity.qty || !destOptions.some(loc => loc.id === destId)}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleExecuteRow(item, "manual");
                        }}
                        data-testid={`btn-execute-putaway-${item.receivingLineId}`}
                      >
                        <ArrowRight className="h-4 w-4 mr-1.5" />
                        {isBusy
                          ? "Moving…"
                          : `Put Away${
                              destId
                                ? ` → ${destOptions.find((l) => l.id === destId)?.code ?? "Bin"}`
                                : ""
                            }`}
                      </Button>
                    </div>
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
