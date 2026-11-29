-- Support native USD Purchase Order deposits & split payments (e.g. 30% / 70%,
-- 50 / 50, 100%, or custom wire amounts) without requiring a dummy vendor invoice
-- before dock receipt. Each PO deposit is recorded as an authoritative
-- procurement.ap_payments advance (allocations: []) and linked 1:1 to its PO
-- via procurement.po_deposits so it can later be applied to one or more
-- approved vendor bills in 1 click without double-counting AP or triggering
-- false OVER_BILLED 3-way match errors.

CREATE TABLE IF NOT EXISTS procurement.po_deposits (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  purchase_order_id integer NOT NULL REFERENCES procurement.purchase_orders(id) ON DELETE CASCADE,
  ap_payment_id integer NOT NULL UNIQUE REFERENCES procurement.ap_payments(id) ON DELETE CASCADE,
  deposit_percent integer CHECK (
    deposit_percent IS NULL OR (deposit_percent >= 1 AND deposit_percent <= 100)
  ),
  notes text,
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS po_deposits_po_idx
  ON procurement.po_deposits(purchase_order_id);
