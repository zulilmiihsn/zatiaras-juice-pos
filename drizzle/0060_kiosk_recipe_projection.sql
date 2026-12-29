DROP TRIGGER kiosk_inventory_resep_produk_insert;
--> statement-breakpoint
DROP TRIGGER kiosk_inventory_resep_produk_update;
--> statement-breakpoint
DROP TRIGGER kiosk_inventory_resep_produk_delete;
--> statement-breakpoint
-- Resep hanya boleh ditulis proyeksi koordinator (permit atomik); tulis langsung tetap ditolak.
CREATE TRIGGER kiosk_inventory_resep_produk_insert BEFORE INSERT ON resep_produk
WHEN EXISTS (SELECT 1 FROM kiosk_shift_cutover WHERE cabang_id IN (NEW.cabang_id))
AND NOT EXISTS (SELECT 1 FROM kiosk_inventory_projection_permit WHERE cabang_id = NEW.cabang_id)
BEGIN SELECT RAISE(ABORT, 'KIOS_INVENTORY_FENCED'); END;
--> statement-breakpoint
CREATE TRIGGER kiosk_inventory_resep_produk_update BEFORE UPDATE ON resep_produk
WHEN EXISTS (SELECT 1 FROM kiosk_shift_cutover WHERE cabang_id IN (OLD.cabang_id,NEW.cabang_id))
AND NOT (
  OLD.cabang_id IS NEW.cabang_id
  AND EXISTS (SELECT 1 FROM kiosk_inventory_projection_permit WHERE cabang_id = OLD.cabang_id)
)
BEGIN SELECT RAISE(ABORT, 'KIOS_INVENTORY_FENCED'); END;
--> statement-breakpoint
CREATE TRIGGER kiosk_inventory_resep_produk_delete BEFORE DELETE ON resep_produk
WHEN EXISTS (SELECT 1 FROM kiosk_shift_cutover WHERE cabang_id IN (OLD.cabang_id))
AND NOT EXISTS (SELECT 1 FROM kiosk_inventory_projection_permit WHERE cabang_id = OLD.cabang_id)
BEGIN SELECT RAISE(ABORT, 'KIOS_INVENTORY_FENCED'); END;
