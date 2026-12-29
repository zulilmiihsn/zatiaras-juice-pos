import { parseQuantityInput } from '$lib/utils/currency';
import { convertToBaseUnit } from '$lib/utils/unitConversion';
import { MAX_RESEP_ROWS } from '$lib/utils/recipeVersion';
import type { Ingredient } from '$lib/types/product';

interface RecipeItemState {
	bahan_id: string | number;
	porsi?: 'reguler' | 'jumbo';
	jumlah_per_item: string;
	satuan_resep?: string;
	jumlah_dasar_per_item?: number;
}

/** Baris dan draf resep pada form menu; kunci simpan dijaga pemilik form. */
export function createMenuRecipeEditor(deps: {
	showNotif: (msg: string, type: string) => void;
	getBahanList?: () => Ingredient[];
}) {
	let recipeItems = $state<RecipeItemState[]>([]);
	let activeRecipePorsi = $state<'reguler' | 'jumbo'>('reguler');
	let recipeDraft = $state({ bahan_id: '', jumlah_per_item: '', satuan_resep: '' });

	function addRecipeItem() {
		const bahanId = recipeDraft.bahan_id;
		const jumlah = parseQuantityInput(recipeDraft.jumlah_per_item);
		if (!bahanId || !Number.isFinite(jumlah) || jumlah <= 0) {
			deps.showNotif('Pilih bahan dan isi takaran resep.', 'warning');
			return;
		}
		const bahanList = deps.getBahanList ? deps.getBahanList() : [];
		const bahan = bahanList.find((b) => String(b.id) === String(bahanId));
		const baseUnit = bahan?.satuan || 'gram';
		const recipeUnit = recipeDraft.satuan_resep || baseUnit;
		const packSize = bahan?.isi_per_kemasan || 1;
		let baseAmount: number;
		try {
			baseAmount = convertToBaseUnit(jumlah, recipeUnit, baseUnit, packSize);
		} catch (err) {
			deps.showNotif(
				err instanceof Error ? err.message : 'Konversi satuan tidak kompatibel.',
				'warning'
			);
			return;
		}

		const existing = recipeItems.find(
			(item) =>
				String(item.bahan_id) === String(bahanId) && (item.porsi || 'reguler') === activeRecipePorsi
		);
		if (existing) {
			existing.jumlah_per_item = String(jumlah);
			existing.satuan_resep = recipeUnit;
			existing.jumlah_dasar_per_item = baseAmount;
			recipeItems = [...recipeItems];
		} else {
			if (recipeItems.length >= MAX_RESEP_ROWS) {
				deps.showNotif(`Maksimal ${MAX_RESEP_ROWS} baris resep reguler dan jumbo.`, 'warning');
				return;
			}
			recipeItems = [
				...recipeItems,
				{
					bahan_id: bahanId,
					porsi: activeRecipePorsi,
					jumlah_per_item: String(jumlah),
					satuan_resep: recipeUnit,
					jumlah_dasar_per_item: baseAmount
				}
			];
		}
		recipeDraft = { bahan_id: '', jumlah_per_item: '', satuan_resep: '' };
	}

	function removeRecipeItem(bahanId: string | number, porsi?: 'reguler' | 'jumbo') {
		const targetPorsi = porsi || activeRecipePorsi;
		recipeItems = recipeItems.filter(
			(item) =>
				!(String(item.bahan_id) === String(bahanId) && (item.porsi || 'reguler') === targetPorsi)
		);
	}

	return {
		get recipeItems() {
			return recipeItems;
		},
		set recipeItems(v) {
			recipeItems = v;
		},
		get activeRecipePorsi() {
			return activeRecipePorsi;
		},
		set activeRecipePorsi(v: 'reguler' | 'jumbo') {
			activeRecipePorsi = v;
		},
		get recipeDraft() {
			return recipeDraft;
		},
		set recipeDraft(v) {
			recipeDraft = v;
		},
		addRecipeItem,
		removeRecipeItem
	};
}
