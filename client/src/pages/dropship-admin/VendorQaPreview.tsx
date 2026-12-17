import { useQuery } from "@tanstack/react-query";
import { z } from "zod";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { fetchJson } from "@/lib/dropship-ops-surface";

const vendorIdSchema = z.number().int().positive().safe();
const previewSchema = z.object({
  vendorId: vendorIdSchema,
  canReset: z.literal(false),
  blockers: z.array(z.object({
    code: z.string().min(1),
    message: z.string().trim().min(1),
    count: z.number().int().nonnegative().safe().optional(),
  })).nonempty(),
});

async function loadPreview(vendorId: number, signal: AbortSignal) {
  const id = vendorIdSchema.parse(vendorId);
  const data = await fetchJson<unknown>(
    `/api/dropship/admin/vendors/${id}/reset-test-preview`, { signal },
  );
  const preview = previewSchema.parse(data);
  if (preview.vendorId !== id) throw new Error("QA preview partner mismatch");
  return preview;
}

export function VendorQaPreview({ vendorId, onClose }: {
  vendorId: number;
  onClose: () => void;
}) {
  const preview = useQuery({
    queryKey: ["dropship-admin", "qa-preview", vendorId],
    queryFn: ({ signal }) => loadPreview(vendorId, signal),
    retry: false,
    gcTime: 0,
    refetchOnMount: "always",
  });

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-h-[85dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>QA safety check · Partner #{vendorId}</DialogTitle>
          <DialogDescription>
            Resets are disabled. This check only reads local records. Use a new account
            in an isolated test environment to repeat onboarding.
          </DialogDescription>
        </DialogHeader>
        {preview.isFetching ? (
          <p role="status">Checking partner records…</p>
        ) : preview.isError || preview.data?.vendorId !== vendorId ? (
          <div role="alert" className="space-y-2">
            <p>Could not verify this partner. Check your access or try again.</p>
            <Button variant="outline" onClick={() => void preview.refetch()}>Try again</Button>
          </div>
        ) : (
          <ul className="list-disc space-y-2 pl-5 text-sm">
            {preview.data.blockers.map(({ code, count, message }) => (
              <li key={code}>
                {count !== undefined && <strong>{count} · </strong>}
                {message}
              </li>
            ))}
          </ul>
        )}
        <DialogFooter>
          <Button onClick={onClose}>Done</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
