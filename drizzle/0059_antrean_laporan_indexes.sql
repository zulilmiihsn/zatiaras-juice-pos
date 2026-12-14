CREATE INDEX idx_buku_kas_pos_done_recent
ON buku_kas (cabang_id, preparation_completed_at, id)
WHERE sumber = 'pos' AND preparation_state = 'done';
--> statement-breakpoint
CREATE INDEX idx_buku_kas_manual_wita
ON buku_kas (cabang_id, date(datetime(waktu, '+8 hours')))
WHERE coalesce(sumber, '') <> 'pos';
