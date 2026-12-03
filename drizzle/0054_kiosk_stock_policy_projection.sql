-- Only the ordered coordinator projector may apply a disable to a fenced branch.
-- The permit is inserted and removed in one atomic batch; direct D1 writes remain blocked.
CREATE TABLE kiosk_stock_policy_projection_permit (
  cabang_id TEXT PRIMARY KEY NOT NULL REFERENCES kiosk_shift_cutover(cabang_id)
) WITHOUT ROWID;
--> statement-breakpoint
DROP TRIGGER kiosk_inventory_stock_policy_insert;
--> statement-breakpoint
CREATE TRIGGER kiosk_inventory_stock_policy_insert BEFORE INSERT ON stock_policy
WHEN EXISTS (SELECT 1 FROM kiosk_shift_cutover WHERE cabang_id = NEW.cabang_id)
AND NOT (NEW.mode = 'ignored' AND EXISTS (
  SELECT 1 FROM kiosk_stock_policy_projection_permit WHERE cabang_id = NEW.cabang_id
))
BEGIN SELECT RAISE(ABORT, 'KIOS_INVENTORY_FENCED'); END;
--> statement-breakpoint
DROP TRIGGER kiosk_inventory_stock_policy_update;
--> statement-breakpoint
CREATE TRIGGER kiosk_inventory_stock_policy_update BEFORE UPDATE ON stock_policy
WHEN EXISTS (SELECT 1 FROM kiosk_shift_cutover WHERE cabang_id IN (OLD.cabang_id, NEW.cabang_id))
AND NOT (OLD.cabang_id IS NEW.cabang_id AND NEW.mode = 'ignored' AND EXISTS (
  SELECT 1 FROM kiosk_stock_policy_projection_permit WHERE cabang_id = OLD.cabang_id
))
BEGIN SELECT RAISE(ABORT, 'KIOS_INVENTORY_FENCED'); END;
