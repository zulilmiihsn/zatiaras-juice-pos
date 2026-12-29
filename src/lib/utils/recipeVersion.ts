export const MAX_RESEP_ROWS = 100;

const RECIPE_ID = /^[A-Za-z0-9_-]{1,100}$/;

export function isRecipeId(id: string): boolean {
	return RECIPE_ID.test(id);
}

export function isRecipeVersion(value: unknown): value is string {
	if (typeof value !== 'string' || value.length > MAX_RESEP_ROWS * 101 - 1) return false;
	if (!value) return true;
	const ids = value.split(',');
	return (
		ids.length <= MAX_RESEP_ROWS &&
		ids.every((id, i) => isRecipeId(id) && (i === 0 || ids[i - 1] < id))
	);
}

// Setiap penggantian penuh membuat UUID baru untuk semua baris. Urutan GET tidak dijamin.
export function recipeVersion(rows: ReadonlyArray<{ id: string | number }>): string {
	const ids = rows.map((row) => String(row.id)).sort();
	if (rows.length > MAX_RESEP_ROWS || !ids.every(isRecipeId) || new Set(ids).size !== rows.length)
		throw new Error('ID resep tidak valid.');
	return ids.join(',');
}
