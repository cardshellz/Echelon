-- Preserve the carrier's source identity independently of AP invoice linking.
ALTER TABLE procurement.inbound_freight_costs
  ADD COLUMN source_reference varchar(100),
  ADD CONSTRAINT freight_source_reference_present CHECK (source_reference IS NULL OR btrim(source_reference) <> '');
CREATE UNIQUE INDEX shipment_charge_reference_uidx
  ON procurement.inbound_freight_costs (inbound_shipment_id, COALESCE(vendor_id, 0), cost_type, upper(btrim(source_reference)))
  WHERE source_reference IS NOT NULL;

ALTER TABLE procurement.po_landed_costs
  DROP CONSTRAINT po_landed_costs_allocation_method_check,
  ADD CONSTRAINT po_landed_costs_allocation_method_check CHECK (
    allocation_method IN ('by_value', 'by_quantity', 'by_line_count', 'by_volume', 'by_weight', 'by_chargeable_weight')
  );
