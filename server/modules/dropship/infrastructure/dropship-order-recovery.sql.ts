// Both intake and cancellation use sc for the vendor-owned store. An activation
// covers all of the vendor's stores. A reconnect applies to one store only.
export const LAST_ORDER_RECOVERY_SQL = `(
  SELECT recovery.created_at
  FROM dropship.dropship_audit_events recovery
  WHERE recovery.vendor_id = sc.vendor_id
    AND ((recovery.store_connection_id = sc.id AND recovery.event_type = 'store_connection_reconnected')
      OR recovery.event_type = 'vendor_onboarding_activated')
  ORDER BY recovery.created_at DESC
  LIMIT 1
)`;
