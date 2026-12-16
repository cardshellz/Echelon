-- One common checkpoint across independent owner controls. Only fixed metric
-- labels and aggregate values leave PostgreSQL. Each relation has its own
-- denominator. In particular an invoice is never multiplied by its PO links,
-- applications, or lines. A delta is a review signal, not authority to post.
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY;
SET LOCAL statement_timeout = '30s';

WITH RECURSIVE
posted AS (
  SELECT receiving_line_id, count(*) AS postings, sum(qty_received::numeric) AS pieces
  FROM procurement.po_receipts GROUP BY receiving_line_id
),
reversed AS (
  SELECT receiving_line_id, sum(qty::numeric) AS packs,
         sum(base_units_reversed::numeric) AS pieces
  FROM procurement.receipt_reversals GROUP BY receiving_line_id
),
closed_receipts AS (
  SELECT l.id, l.purchase_order_line_id, l.received_qty, l.reversed_qty, l.replacement_pieces,
         l.units_per_variant_snapshot AS units, l.putaway_complete,
         p.postings, p.pieces AS posted_pieces, r.packs AS reversed_packs, r.pieces AS reversed_pieces
  FROM procurement.receiving_lines l
  JOIN procurement.receiving_orders h ON h.id=l.receiving_order_id AND h.status='closed'
  LEFT JOIN posted p ON p.receiving_line_id=l.id
  LEFT JOIN reversed r ON r.receiving_line_id=l.id
  WHERE l.purchase_order_line_id IS NOT NULL
),
freight_shares AS (
  SELECT shipment_cost_id, count(*) AS allocations, sum(allocated_cents::numeric) AS cents
  FROM procurement.inbound_freight_allocations GROUP BY shipment_cost_id
),
invoice_links AS (
  SELECT vendor_invoice_id, count(*) AS links, count(DISTINCT purchase_order_id) AS orders,
         sum(allocated_amount_cents::numeric) AS cents
  FROM procurement.vendor_invoice_po_links GROUP BY vendor_invoice_id
),
invoice_lines AS (
  SELECT vendor_invoice_id, count(*) AS lines, count(purchase_order_line_id) AS po_lines,
         count(freight_cost_id) AS freight_lines, sum(line_total_cents::numeric) AS cents
  FROM procurement.vendor_invoice_lines GROUP BY vendor_invoice_id
),
cash AS (
  SELECT a.vendor_invoice_id, sum(a.applied_amount_cents::numeric) AS cents
  FROM procurement.ap_payment_allocations a
  JOIN procurement.ap_payments p ON p.id=a.ap_payment_id AND p.status='completed'
  GROUP BY a.vendor_invoice_id
),
allocated AS (
  SELECT ap_payment_id, count(*) AS allocations, sum(applied_amount_cents::numeric) AS cents
  FROM procurement.ap_payment_allocations GROUP BY ap_payment_id
),
deposits AS (
  SELECT ap_payment_id, count(*) AS links, count(DISTINCT purchase_order_id) AS orders
  FROM procurement.po_deposits GROUP BY ap_payment_id
),
credit_applications AS (
  SELECT a.id, a.vendor_invoice_id, a.supplier_credit_id, a.applied_amount_cents,
         EXISTS (SELECT 1 FROM procurement.supplier_credit_application_reversals r WHERE r.application_id=a.id) AS reversed
  FROM procurement.supplier_credit_applications a
),
used_credits AS (
  SELECT a.vendor_invoice_id, sum(a.applied_amount_cents::numeric) AS cents
  FROM credit_applications a
  JOIN procurement.supplier_credits c ON c.id=a.supplier_credit_id AND c.status='approved'
  WHERE NOT a.reversed GROUP BY a.vendor_invoice_id
),
-- Include transformed outputs exactly once even on shared inputs. The cohort
-- is connected lots, not an attribution of a shared lot to each source PO.
linked_lots(id) AS (
  SELECT id FROM inventory.inventory_lots l
  WHERE purchase_order_id IS NOT NULL OR po_line_id IS NOT NULL
    OR EXISTS (SELECT 1 FROM inventory.effective_lot_cost_origins o WHERE o.inventory_lot_id=l.id)
  UNION
  SELECT c.output_lot_id FROM inventory.lot_cost_contributions c JOIN linked_lots l ON l.id=c.source_lot_id
),
latest_approval AS (
  SELECT DISTINCT ON (purchase_order_id) id, purchase_order_id, charge_confirmation
  FROM procurement.valuation_approvals ORDER BY purchase_order_id, id DESC
),
receipt_attempt AS (
  SELECT DISTINCT ON (request_id) request_id, state FROM procurement.receipt_cost_attempts ORDER BY request_id, id DESC
)
SELECT '01_policy' AS section, jsonb_build_object(
  'default_rows', count(*), 'global_rows', count(*) FILTER (WHERE warehouse_id IS NULL),
  'revision', max(procurement_policy_revision), 'approval', bool_or(require_approval),
  'auto_send', bool_or(auto_send_on_approve), 'ack_before_receipt', bool_or(require_acknowledge_before_receive),
  'auto_close', bool_or(auto_close_on_reconcile), 'auto_putaway', bool_or(auto_putaway_location),
  'one_click_receipt', bool_or(one_click_receive_start), 'tracking', bool_or(enable_shipment_tracking),
  'hide_domestic_terms', bool_or(hide_incoterms_domestic), 'new_editor', bool_or(use_new_po_editor),
  'new_reorder', bool_or(use_new_reorder_cockpit),
  'global_approval_grants', (SELECT count(*) FROM identity.auth_role_permissions g
    JOIN identity.auth_permissions p ON p.id=g.permission_id
    WHERE p.resource='purchasing' AND p.action='approve' AND g.constraints IS NULL)
) AS totals FROM inventory.warehouse_settings WHERE warehouse_code='DEFAULT'
UNION ALL
SELECT '02_purchase_orders', jsonb_build_object(
  'orders', count(*), 'closed', count(*) FILTER (WHERE status='closed'),
  'short_closed', count(*) FILTER (WHERE physical_status='short_closed'),
  'total_cents', coalesce(sum(total_cents::numeric),0), 'supplier_links', count(vendor_id)
) FROM procurement.purchase_orders
UNION ALL
SELECT '03_product_lines', jsonb_build_object(
  'lines', count(*), 'ordered_pieces', coalesce(sum(order_qty::numeric),0),
  'received_pieces', coalesce(sum(received_qty::numeric),0), 'returned_pieces', coalesce(sum(returned_qty::numeric),0),
  'cancelled_pieces', coalesce(sum(cancelled_qty::numeric),0), 'line_cents', coalesce(sum(line_total_cents::numeric),0)
) FROM procurement.purchase_order_lines WHERE line_type='product'
UNION ALL
SELECT '04_shipment_lines', jsonb_build_object(
  'lines', count(*), 'shipments', count(DISTINCT inbound_shipment_id), 'shipped_pieces', coalesce(sum(qty_shipped::numeric),0),
  'unlinked_lines', count(*) FILTER (WHERE purchase_order_line_id IS NULL)
) FROM procurement.inbound_shipment_lines
UNION ALL
SELECT '05_shipment_freight', jsonb_build_object(
  'charges', count(*), 'invoice_links', count(f.vendor_invoice_id),
  'actual_usd_cents', coalesce(sum(f.actual_cents::numeric) FILTER (WHERE f.currency='USD'),0),
  'estimate_only_usd_cents', coalesce(sum(f.estimated_cents::numeric) FILTER (WHERE f.currency='USD' AND f.actual_cents IS NULL),0),
  'other_currency', count(*) FILTER (WHERE f.currency IS DISTINCT FROM 'USD'),
  'allocations', coalesce(sum(s.allocations),0), 'allocated_usd_cents', coalesce(sum(s.cents) FILTER (WHERE f.currency='USD'),0)
) FROM procurement.inbound_freight_costs f LEFT JOIN freight_shares s ON s.shipment_cost_id=f.id
UNION ALL
SELECT '06_direct_charges', jsonb_build_object(
  'charges', count(*), 'invoice_links', count(vendor_invoice_id), 'cents', coalesce(sum(amount_cents::numeric),0)
) FROM procurement.po_landed_costs
UNION ALL
SELECT '07_closed_po_receipts', jsonb_build_object(
  'lines', count(*), 'unknown_pack_size', count(*) FILTER (WHERE units IS NULL OR units<=0),
  'known_gross_pieces', coalesce(sum(received_qty::numeric*units) FILTER (WHERE units>0),0),
  'replacement_pieces', coalesce(sum(replacement_pieces::numeric),0),
  'pending_putaway_lines', count(*) FILTER (WHERE putaway_complete=0 AND received_qty>reversed_qty),
  'posting_discrepancies', count(*) FILTER (WHERE received_qty>0 AND
    (postings IS DISTINCT FROM 1 OR units IS NULL OR posted_pieces IS DISTINCT FROM received_qty::numeric*units)),
  'reversal_discrepancies', count(*) FILTER (WHERE coalesce(reversed_packs,0)<>reversed_qty
    OR (reversed_qty>0 AND reversed_pieces IS DISTINCT FROM reversed_qty::numeric*units))
) FROM closed_receipts
UNION ALL
SELECT '08_po_receipt_postings', jsonb_build_object(
  'postings', count(*), 'posted_pieces', coalesce(sum(qty_received::numeric),0),
  'unlinked', count(*) FILTER (WHERE receiving_line_id IS NULL)
) FROM procurement.po_receipts
UNION ALL
SELECT '09_corrections', jsonb_build_object(
  'reversals', count(*), 'reversed_pieces', coalesce(sum(base_units_reversed::numeric),0),
  'reopened_ap', count(*) FILTER (WHERE ap_reconciliation_reopened=1),
  'shipment_quantity_amendments', (SELECT count(*) FROM procurement.receipt_shipment_quantity_amendments),
  'history_corrections', (SELECT count(*) FROM procurement.shipment_history_corrections)
) FROM procurement.receipt_reversals
UNION ALL
SELECT '10_quarantine', jsonb_build_object(
  'observations', count(*), 'dispositions', (SELECT count(*) FROM procurement.receiving_quarantine_dispositions),
  'unknown_pack_size', count(*) FILTER (WHERE units_per_variant_snapshot IS NULL OR units_per_variant_snapshot<=0),
  'held_observation_units', coalesce(sum(observed_qty::numeric-received_qty-returned_qty),0),
  'awaiting_receipt_units', coalesce(sum(awaiting_receipt_qty::numeric),0),
  'known_held_pieces', coalesce(sum((observed_qty::numeric-received_qty-returned_qty)*units_per_variant_snapshot)
    FILTER (WHERE units_per_variant_snapshot>0),0)
) FROM procurement.receiving_quarantine_observations
UNION ALL
SELECT '11_supplier_returns', jsonb_build_object(
  'lines', count(*), 'pieces', coalesce(sum(base_pieces::numeric),0),
  'replacement_pieces', coalesce(sum(base_pieces::numeric) FILTER (WHERE resolution='replacement'),0),
  'credit_links', (SELECT count(*) FROM procurement.supplier_return_credit_links),
  'credit_link_cents', (SELECT coalesce(sum(amount_cents::numeric),0) FROM procurement.supplier_return_credit_links)
) FROM procurement.supplier_return_lines
UNION ALL
SELECT '12_transfer_ledger', jsonb_build_object(
  'transfers', count(*), 'variant_units_moved', coalesce(sum(variant_qty_delta::numeric),0),
  'known_pieces_moved', coalesce(sum(variant_qty_delta::numeric*units_per_variant_snapshot)
    FILTER (WHERE units_per_variant_snapshot>0),0),
  'unknown_pack_size', count(*) FILTER (WHERE units_per_variant_snapshot IS NULL OR units_per_variant_snapshot<=0),
  'invalid_legs', count(*) FILTER (WHERE from_location_id IS NULL OR to_location_id IS NULL OR variant_qty_delta<=0),
  'linked_lot_transfers', count(l.id),
  'pending_followups', (SELECT count(*) FROM inventory.transfer_followups WHERE completed_at IS NULL)
) FROM inventory.inventory_transactions t LEFT JOIN linked_lots l ON l.id=t.inventory_lot_id
WHERE t.transaction_type='transfer' AND t.voided_at IS NULL
UNION ALL
SELECT '13_invoices', jsonb_build_object(
  'invoices', count(*), 'voided', count(*) FILTER (WHERE i.status='voided'),
  'disputed', count(*) FILTER (WHERE i.status='disputed'),
  'live_cents', coalesce(sum(i.invoiced_amount_cents::numeric) FILTER (WHERE i.status<>'voided'),0),
  'live_paid_cents', coalesce(sum(i.paid_amount_cents::numeric) FILTER (WHERE i.status<>'voided'),0),
  'live_credited_cents', coalesce(sum(i.credited_amount_cents::numeric) FILTER (WHERE i.status<>'voided'),0),
  'live_balance_cents', coalesce(sum(i.balance_cents::numeric) FILTER (WHERE i.status<>'voided'),0),
  'settlement_discrepancies', count(*) FILTER (WHERE i.paid_amount_cents IS DISTINCT FROM coalesce(p.cents,0)
    OR i.credited_amount_cents IS DISTINCT FROM coalesce(c.cents,0)
    OR (i.status='voided' AND (coalesce(p.cents,0)<>0 OR coalesce(c.cents,0)<>0))
    OR (i.status<>'voided' AND i.invoiced_amount_cents IS DISTINCT FROM coalesce(p.cents,0)+coalesce(c.cents,0)+i.balance_cents))
) FROM procurement.vendor_invoices i LEFT JOIN cash p ON p.vendor_invoice_id=i.id
LEFT JOIN used_credits c ON c.vendor_invoice_id=i.id
UNION ALL
SELECT '14_invoice_sources', jsonb_build_object(
  'links', coalesce(sum(k.links),0), 'link_cents', coalesce(sum(k.cents),0),
  'multiple_orders', count(*) FILTER (WHERE k.orders>1), 'duplicate_links', coalesce(sum(k.links-k.orders),0),
  'invoice_lines', coalesce(sum(l.lines),0), 'line_cents', coalesce(sum(l.cents),0),
  'po_lines', coalesce(sum(l.po_lines),0), 'freight_lines', coalesce(sum(l.freight_lines),0),
  'live_po_links_without_po_lines', count(*) FILTER (WHERE i.status<>'voided' AND k.links>0 AND coalesce(l.po_lines,0)=0),
  'receipt_allocated_pieces', (SELECT coalesce(sum(pieces::numeric),0) FROM procurement.receipt_invoice_cost_allocations)
) FROM procurement.vendor_invoices i LEFT JOIN invoice_links k ON k.vendor_invoice_id=i.id
LEFT JOIN invoice_lines l ON l.vendor_invoice_id=i.id
UNION ALL
SELECT '15_payments', jsonb_build_object(
  'payments', count(*), 'completed_cents', coalesce(sum(p.total_amount_cents::numeric) FILTER (WHERE p.status='completed'),0),
  'allocations', coalesce(sum(a.allocations),0), 'completed_applied_cents', coalesce(sum(a.cents) FILTER (WHERE p.status='completed'),0),
  'overallocated', count(*) FILTER (WHERE p.status='completed' AND a.cents>p.total_amount_cents),
  'deposit_links', coalesce(sum(d.links),0), 'multiple_deposit_links', count(*) FILTER (WHERE d.links>1),
  'ambiguous_orders', count(*) FILTER (WHERE d.orders>1),
  'completed_advance_cents', coalesce(sum(p.total_amount_cents::numeric) FILTER (WHERE p.status='completed' AND d.links>0),0),
  'applied_advance_cents', coalesce(sum(a.cents) FILTER (WHERE p.status='completed' AND d.links>0),0)
) FROM procurement.ap_payments p LEFT JOIN allocated a ON a.ap_payment_id=p.id
LEFT JOIN deposits d ON d.ap_payment_id=p.id
UNION ALL
SELECT '16_supplier_credits', jsonb_build_object(
  'credits', count(*), 'approved_cents', coalesce(sum(total_amount_cents::numeric) FILTER (WHERE status='approved'),0),
  'applications', (SELECT count(*) FROM credit_applications),
  'reversed_applications', (SELECT count(*) FROM credit_applications WHERE reversed),
  'applied_cents', (SELECT coalesce(sum(cents),0) FROM used_credits),
  'lines', (SELECT count(*) FROM procurement.supplier_credit_lines),
  'line_cents', (SELECT coalesce(sum(amount_cents::numeric),0) FROM procurement.supplier_credit_lines)
) FROM procurement.supplier_credits
UNION ALL
-- Original lot totals are not remaining value. Exact remaining value requires
-- Inventory's interval allocator. Never multiply a rounded unit cost by stock.
SELECT '17_connected_stock', jsonb_build_object(
  'lots', count(*), 'on_hand_variant_units', coalesce(sum(l.qty_on_hand::numeric),0),
  'provisional_lots', count(*) FILTER (WHERE l.cost_provisional=1),
  'root_lots', count(o.inventory_lot_id), 'origin_pieces', coalesce(sum(o.received_variant_qty::numeric*o.units_per_variant_snapshot),0),
  'root_original_mills', coalesce(sum(l.product_total_cost_mills::numeric+l.packaging_total_cost_mills+l.landed_total_cost_mills)
    FILTER (WHERE o.inventory_lot_id IS NOT NULL),0),
  'incomplete_root_amounts', count(*) FILTER (WHERE o.inventory_lot_id IS NOT NULL
    AND (l.product_total_cost_mills IS NULL OR l.packaging_total_cost_mills IS NULL OR l.landed_total_cost_mills IS NULL))
) FROM linked_lots x JOIN inventory.inventory_lots l ON l.id=x.id
LEFT JOIN inventory.effective_lot_cost_origins o ON o.inventory_lot_id=x.id
UNION ALL
SELECT '18_connected_cogs', jsonb_build_object(
  'postings', count(*), 'variant_units', coalesce(sum(c.qty::numeric),0),
  'recorded_mills', coalesce(sum(c.total_cost_mills::numeric),0),
  'missing_mills', count(*) FILTER (WHERE c.total_cost_mills IS NULL),
  'recorded_cents', coalesce(sum(c.total_cost_cents::numeric),0)
) FROM oms.order_item_costs c JOIN linked_lots l ON l.id=c.inventory_lot_id
UNION ALL
SELECT '19_cost_evidence', jsonb_build_object(
  'approvals', (SELECT count(*) FROM procurement.valuation_approvals),
  'orders_with_approval', count(*), 'latest_no_charges', count(*) FILTER (WHERE a.charge_confirmation='no_charges'),
  'latest_missing_impact', count(*) FILTER (WHERE NOT EXISTS (
    SELECT 1 FROM procurement.valuation_approval_impacts i WHERE i.approval_id=a.id)),
  'approval_members', (SELECT count(*) FROM procurement.valuation_approval_sources),
  'revisions', (SELECT count(*) FROM procurement.cost_source_revisions),
  'applications', (SELECT count(*) FROM inventory.cost_applications),
  'acknowledged_reports', (SELECT count(*) FROM procurement.cost_report_deliveries WHERE state='acknowledged'),
  'unacknowledged_reports', (SELECT count(*) FROM procurement.cost_report_deliveries WHERE state<>'acknowledged')
) FROM latest_approval a
UNION ALL
SELECT '20_receipt_cost_work', jsonb_build_object(
  'requests', count(*), 'unattempted', count(*) FILTER (WHERE a.state IS NULL),
  'latest_retry', count(*) FILTER (WHERE a.state='retry_required'),
  'latest_review', count(*) FILTER (WHERE a.state='review_required'),
  'latest_applied', count(*) FILTER (WHERE a.state='applied')
) FROM procurement.receipt_cost_requests q LEFT JOIN receipt_attempt a ON a.request_id=q.id
UNION ALL
SELECT '21_supplier_dispatch', jsonb_build_object(
  'documents', (SELECT count(*) FROM procurement.po_dispatch_documents),
  'actions', count(*), 'email', count(*) FILTER (WHERE kind='email'),
  'external', count(*) FILTER (WHERE kind='external'), 'delivered', count(*) FILTER (WHERE kind='delivered'),
  'resolved_sent', count(*) FILTER (WHERE kind='resolve_sent'), 'resolved_failed', count(*) FILTER (WHERE kind='resolve_failed')
) FROM procurement.po_dispatch_actions
UNION ALL
SELECT '22_email_outbox', jsonb_build_object(
  'messages', count(*), 'queued', count(*) FILTER (WHERE status='queued'),
  'processing', count(*) FILTER (WHERE status='processing'), 'dead_letter', count(*) FILTER (WHERE status='dead_letter'),
  'sent', count(*) FILTER (WHERE status='sent'), 'partially_sent', count(*) FILTER (WHERE status='partially_sent'),
  'held', count(*) FILTER (WHERE document_held_at IS NOT NULL),
  'provider_receipts', count(provider_message_id),
  'unbound_pending', count(*) FILTER (WHERE status IN ('queued','processing') AND NOT EXISTS (
    SELECT 1 FROM procurement.po_dispatch_actions a WHERE a.email_id=e.id AND a.purchase_order_id=e.purchase_order_id AND a.kind='email'))
) FROM procurement.po_email_outbox e
ORDER BY section;
ROLLBACK;
