-- No ledger FK: provenance must survive removal of archived hot rows.
CREATE TABLE pos_impor_supabase (
  cabang_id TEXT NOT NULL,
  buku_kas_id TEXT NOT NULL,
  transaction_id TEXT NOT NULL,
  PRIMARY KEY (cabang_id,buku_kas_id),
  UNIQUE (cabang_id,transaction_id)
);
--> statement-breakpoint
DROP TRIGGER trg_buku_kas_stock_policy_guard;
--> statement-breakpoint
-- Preserve the errors of the existing field guards before checking policy provenance.
CREATE TRIGGER trg_buku_kas_stock_policy_guard AFTER INSERT ON buku_kas
WHEN NEW.sumber='pos' AND NEW.restored_from_archive=0 AND NOT EXISTS (
  SELECT 1 FROM pos_impor_supabase i WHERE i.cabang_id=NEW.cabang_id
    AND i.buku_kas_id=NEW.id AND i.transaction_id=NEW.transaction_id
    AND NEW.stock_policy_mode IS NULL AND NEW.stock_policy_revision IS NULL
) AND (
  NEW.stock_policy_mode IS NULL OR NEW.stock_policy_revision IS NULL OR
  (EXISTS (SELECT 1 FROM stock_policy WHERE cabang_id=NEW.cabang_id) AND NOT EXISTS (
    SELECT 1 FROM stock_policy WHERE cabang_id=NEW.cabang_id AND mode=NEW.stock_policy_mode AND revision=NEW.stock_policy_revision
  )) OR (NOT EXISTS (SELECT 1 FROM stock_policy WHERE cabang_id=NEW.cabang_id) AND (NEW.stock_policy_mode <> 'tracked' OR NEW.stock_policy_revision <> 0))
)
BEGIN SELECT RAISE(ABORT,'STOCK_POLICY_CONFLICT'); END;
--> statement-breakpoint
-- A concurrent void that read the header before import provenance was committed must not claim it.
CREATE TRIGGER pos_impor_block_void BEFORE UPDATE OF mutation_token ON buku_kas
WHEN NEW.mutation_token IS NOT NULL AND NEW.mutation_token IS NOT OLD.mutation_token AND EXISTS (
  SELECT 1 FROM pos_impor_supabase i WHERE i.cabang_id=OLD.cabang_id AND i.buku_kas_id=OLD.id
)
BEGIN SELECT RAISE(ABORT,'LEGACY_IMPORT_VOID_BLOCKED'); END;
