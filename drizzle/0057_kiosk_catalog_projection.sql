-- Only the ordered coordinator projector may insert or update products on a fenced branch.
-- Stock-tracked flags (lacak_stok, lacak_bahan) stay protected; delete remains fenced (use is_active = 0).
DROP TRIGGER kiosk_inventory_produk_insert;
--> statement-breakpoint
CREATE TRIGGER kiosk_inventory_produk_insert BEFORE INSERT ON produk
WHEN EXISTS (SELECT 1 FROM kiosk_shift_cutover WHERE cabang_id = NEW.cabang_id)
AND NOT (
  EXISTS (SELECT 1 FROM kiosk_inventory_projection_permit WHERE cabang_id = NEW.cabang_id)
  AND COALESCE(NEW.lacak_stok, 0) = 0
  AND COALESCE(NEW.lacak_bahan, 0) = 0
)
BEGIN SELECT RAISE(ABORT, 'KIOS_INVENTORY_FENCED'); END;
--> statement-breakpoint
DROP TRIGGER kiosk_inventory_produk_update;
--> statement-breakpoint
CREATE TRIGGER kiosk_inventory_produk_update BEFORE UPDATE ON produk
WHEN EXISTS (SELECT 1 FROM kiosk_shift_cutover WHERE cabang_id IN (OLD.cabang_id, NEW.cabang_id))
AND NOT (
  EXISTS (SELECT 1 FROM kiosk_inventory_projection_permit WHERE cabang_id = OLD.cabang_id)
  AND OLD.id IS NEW.id
  AND OLD.cabang_id IS NEW.cabang_id
  AND OLD.lacak_stok IS NEW.lacak_stok
  AND OLD.lacak_bahan IS NEW.lacak_bahan
)
BEGIN SELECT RAISE(ABORT, 'KIOS_INVENTORY_FENCED'); END;
