DROP TRIGGER kiosk_inventory_produk_update;
--> statement-breakpoint
-- Preserve catalog projection (including deactivation) and allow only a same-branch photo change without its permit.
CREATE TRIGGER kiosk_inventory_produk_update BEFORE UPDATE ON produk
WHEN EXISTS (SELECT 1 FROM kiosk_shift_cutover WHERE cabang_id IN (OLD.cabang_id, NEW.cabang_id))
AND NOT (
  OLD.id IS NEW.id AND OLD.cabang_id IS NEW.cabang_id
  AND OLD.lacak_stok IS NEW.lacak_stok AND OLD.lacak_bahan IS NEW.lacak_bahan
  AND (
    EXISTS (SELECT 1 FROM kiosk_inventory_projection_permit WHERE cabang_id = OLD.cabang_id)
    OR (
      OLD.is_active IS NEW.is_active
      AND OLD.gambar IS NOT NEW.gambar
      AND OLD.nama IS NEW.nama AND OLD.harga IS NEW.harga AND OLD.harga_jumbo IS NEW.harga_jumbo
      AND OLD.stok IS NEW.stok AND OLD.kategori_id IS NEW.kategori_id AND OLD.tipe IS NEW.tipe
      AND OLD.deskripsi IS NEW.deskripsi AND OLD.ekstra_ids IS NEW.ekstra_ids
      AND OLD.created_at IS NEW.created_at AND OLD.updated_at IS NEW.updated_at
      AND (
        NEW.gambar IS NULL OR NEW.gambar IS ''
        OR EXISTS (
          SELECT 1 FROM (
            SELECT substr(NEW.gambar, length('/api/upload?key=produk%2F' || OLD.cabang_id || '%2F') + 1) AS file
          )
          WHERE substr(NEW.gambar, 1, length('/api/upload?key=produk%2F' || OLD.cabang_id || '%2F'))
            = '/api/upload?key=produk%2F' || OLD.cabang_id || '%2F'
          AND instr(file, '.') > 1
          AND substr(file, 1, instr(file, '.') - 1) NOT GLOB '*[^0-9a-f-]*'
          AND substr(file, instr(file, '.') + 1) IN ('jpg', 'png', 'webp')
        )
      )
    )
  )
)
BEGIN SELECT RAISE(ABORT, 'KIOS_INVENTORY_FENCED'); END;
