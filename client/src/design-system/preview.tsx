// Development-only Vite entry. Use the shipped primitives with synthetic data.
// This page has no authentication, API client, query provider or business commands.
import React, { useLayoutEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Moon, Sun } from "lucide-react";
import { Button } from "@/components/ui/button";
import { EchelonWordmark } from "@/components/ui/wordmark";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter,
  DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ActionFooter, MetricStrip, PageHeader, StatusPill, WorkspacePanel } from "@/components/ui/workspace";
import { useStaffTheme } from "./use-staff-theme";
import "@/index.css";

const rows = [
  { bin: "A-01", onHand: "400", reserved: "60", unreserved: "340" },
  { bin: "A-02", onHand: "180", reserved: "10", unreserved: "170" },
  { bin: "C-12", onHand: "20", reserved: "0", unreserved: "20" },
] as const;

function StockTable() {
  return (
    <WorkspacePanel title="Inventory by bin" description="Kraft mailer · KFT-620">
      <Table aria-label="Pieces by bin" className="max-sm:text-xs max-sm:[&_th]:px-1 max-sm:[&_td]:px-1">
        <TableHeader>
          <TableRow>
            <TableHead scope="col">Bin</TableHead>
            <TableHead scope="col" className="text-right">On hand</TableHead>
            <TableHead scope="col" className="text-right">Reserved</TableHead>
            <TableHead scope="col" className="text-right">Unreserved</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map(row => (
            <TableRow key={row.bin}>
              <TableCell className="whitespace-nowrap">{row.bin}</TableCell>
              <TableCell className="text-right">{row.onHand}</TableCell>
              <TableCell className="text-right">{row.reserved}</TableCell>
              <TableCell className="text-right font-semibold">{row.unreserved}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <p className="mt-3 text-sm text-muted-foreground">All quantities in pieces</p>
    </WorkspacePanel>
  );
}

function DraftExample() {
  const [note, setNote] = useState("");
  const [reason, setReason] = useState("Count check");
  return (
    <div className="grid gap-5">
      <WorkspacePanel title="Team note" description="Try the controls and review your draft.">
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="grid gap-2">
            <Label htmlFor="topic">Topic</Label>
            <Select value={reason} onValueChange={setReason}>
              <SelectTrigger id="topic"><SelectValue /></SelectTrigger>
              <SelectContent>
                {["Count check", "Bin label", "Packaging"].map(item => (
                  <SelectItem key={item} value={item}>{item}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="grid gap-2">
            <Label htmlFor="note">Note</Label>
            <Input id="note" value={note} maxLength={250} placeholder="Add a note" onChange={event => setNote(event.target.value)} />
          </div>
        </div>
      </WorkspacePanel>
      <Dialog>
        <ActionFooter
          summary={<span className="text-sm text-muted-foreground">Preview only. Nothing is sent or saved.</span>}
          primaryAction={<DialogTrigger asChild><Button type="button">Review note</Button></DialogTrigger>}
        />
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Review note</DialogTitle>
            <DialogDescription>{reason}</DialogDescription>
          </DialogHeader>
          <p className="wrap-anywhere">{note || "No note entered"}</p>
          <DialogFooter>
            <DialogClose asChild><Button type="button">Back to draft</Button></DialogClose>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function Preview() {
  useStaffTheme();
  const [dark, setDark] = useState(false);
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.classList.toggle("dark", dark);
    return () => { root.classList.remove("dark"); };
  }, [dark]);
  return (
    <>
      <header className="border-b bg-sidebar">
        <div className="mx-auto flex max-w-5xl items-center justify-between gap-3 px-4 py-3 sm:px-8">
          <EchelonWordmark />
          <Button variant="outline" type="button" onClick={() => setDark(value => !value)}>
            {dark ? <Sun aria-hidden /> : <Moon aria-hidden />}
            {dark ? "Light mode" : "Dark mode"}
          </Button>
        </div>
      </header>
      <main className="mx-auto grid max-w-5xl gap-7 px-4 py-7 sm:px-8">
        <PageHeader title="Design system" status={<StatusPill tone="info">Sample data</StatusPill>}
          description="Shared components for the Echelon staff workspace" />
        <MetricStrip aria-label="Inventory totals" metrics={[
          { label: "On hand", value: "600" },
          { label: "Reserved", value: "70" },
          { label: "Unreserved", value: "530" },
          { label: "Locations", value: "3" },
        ]} />
        <div className="grid gap-5 md:grid-cols-[1.75fr_1fr]">
          <StockTable />
          <WorkspacePanel title="Pick item" action={<StatusPill tone="positive">Scan accepted</StatusPill>}>
            <div className="rounded-md bg-sidebar p-4 text-center">
              <p className="text-sm text-muted-foreground">Go to bin</p>
              <p className="text-4xl font-bold tracking-tight text-primary">A-01</p>
            </div>
            <div className="mt-4 flex justify-between gap-2 text-sm"><strong>Kraft mailer</strong><span>3 of 6</span></div>
            <p className="mt-2 text-sm text-muted-foreground">Scan the next KFT-620.</p>
          </WorkspacePanel>
        </div>
        <DraftExample />
      </main>
    </>
  );
}

createRoot(document.getElementById("root")!).render(<Preview />);
