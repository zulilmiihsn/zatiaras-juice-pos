-- A tracked transition is legal only inside the coordinator projection batch.
-- The existing reconciliation trigger still requires the exact applied job and revision.
DROP TRIGGER kiosk_inventory_stock_policy_update;
--> statement-breakpoint
CREATE TRIGGER kiosk_inventory_stock_policy_update BEFORE UPDATE ON stock_policy
WHEN EXISTS (SELECT 1 FROM kiosk_shift_cutover WHERE cabang_id IN (OLD.cabang_id, NEW.cabang_id))
AND NOT (OLD.cabang_id IS NEW.cabang_id AND EXISTS (
  SELECT 1 FROM kiosk_stock_policy_projection_permit WHERE cabang_id = OLD.cabang_id
))
BEGIN SELECT RAISE(ABORT, 'KIOS_INVENTORY_FENCED'); END;
