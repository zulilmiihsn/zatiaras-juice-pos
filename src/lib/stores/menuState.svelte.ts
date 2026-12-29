import { selectedBranch } from '$lib/stores/selectedBranch.svelte';
import { createMenuList } from '$lib/stores/menuList.svelte';
import { createMenuRecipeEditor } from '$lib/stores/menuRecipeEditor.svelte';
import { createMenuCrud } from '$lib/services/manajemenmenuCrud';
import { readImageFile, uploadMenuImageFromDataUrl } from '$lib/utils/manajemenmenuImage';
import { formatRupiah, parseRupiah } from '$lib/utils/currency';
import { ErrorHandler } from '$lib/utils/errorHandling';
import { fetchWithCsrfRetry } from '$lib/utils/csrf';
import { isRecipeVersion, MAX_RESEP_ROWS, recipeVersion } from '$lib/utils/recipeVersion';
import type { Ingredient, Product } from '$lib/types/product';

interface MenuDeps {
	showNotif: (msg: string, type: string) => void;
	afterUpdate: () => Promise<void>;
	fetchRecipes: () => Promise<void>;
	getBahanList?: () => Ingredient[];
}

export function createMenuState(deps: MenuDeps) {
	const menuCrud = createMenuCrud();
	const menuList = createMenuList(menuCrud, deps);
	const recipeEditor = createMenuRecipeEditor(deps);

	let showMenuForm = $state(false);
	let isSavingMenu = $state(false);
	let editMenuId = $state<string | number | null>(null);
	let showCropperDialog = $state(false);
	let cropperDialogImage = $state('');
	let isCropping = $state(false);
	let fileInputEl = $state<HTMLInputElement | null>(null);
	let editorGeneration = 0;
	let editorBranch = $state(selectedBranch.value);
	let editorEpoch = $state(selectedBranch.contextEpoch);
	let expectedVersion = '';
	let recipeBlock = $state('');
	let pendingVersion = $state('');

	function menuSaveBlock() {
		if (editorEpoch !== selectedBranch.contextEpoch || editorBranch !== selectedBranch.value)
			return 'Cabang berubah. Buka kembali menu.';
		return recipeBlock;
	}
	function editorActive(generation: number, id: string | number | null) {
		return (
			showMenuForm &&
			editorGeneration === generation &&
			editMenuId === id &&
			editorEpoch === selectedBranch.contextEpoch &&
			editorBranch === selectedBranch.value
		);
	}
	let selectedKategori = $state<string | number>('Semua');
	let searchKeyword = $state('');
	let isGridView = $state(true);

	let menuForm = $state({
		nama: '',
		kategori_id: null as string | number | null,
		tipe: 'minuman' as 'minuman' | 'makanan' | 'snack',
		harga: '',
		harga_jumbo: '',
		stok: '',
		lacak_stok: false,
		lacak_bahan: false,
		ekstra_ids: [] as Array<string | number>,
		gambar: ''
	});

	function resetMenuForm() {
		menuForm = {
			nama: '',
			kategori_id: null,
			tipe: 'minuman',
			harga: '',
			harga_jumbo: '',
			stok: '',
			lacak_stok: false,
			lacak_bahan: false,
			ekstra_ids: [],
			gambar: ''
		};
	}

	async function openMenuForm(menu: Product | null = null): Promise<void> {
		if (isSavingMenu) return;
		closeMenuForm();
		const generation = editorGeneration;
		editorBranch = selectedBranch.value;
		editorEpoch = selectedBranch.contextEpoch;
		showMenuForm = true;
		if (menu) {
			editMenuId = menu.id;
			menuForm.nama = menu.nama;
			menuForm.kategori_id = menu.kategori_id as number;
			menuForm.tipe = menu.tipe;
			menuForm.harga = formatRupiah(menu.harga);
			menuForm.harga_jumbo = menu.harga_jumbo ? formatRupiah(menu.harga_jumbo) : '';
			menuForm.stok =
				menu.stok !== null && menu.stok !== undefined ? String(Number(menu.stok || 0)) : '';
			menuForm.lacak_stok = Boolean(menu.lacak_stok);
			menuForm.lacak_bahan = Boolean(menu.lacak_bahan);
			menuForm.ekstra_ids = menu.ekstra_ids ?? [];
			menuForm.gambar = menu.gambar || '';
			if (menuForm.lacak_bahan) {
				recipeBlock = 'Memuat resep…';
				try {
					const recipes = await menuCrud.loadRecipes(menu.id);
					if (!editorActive(generation, menu.id)) return;
					expectedVersion = recipeVersion(recipes);
					recipeEditor.recipeItems = recipes.map((recipe) => ({
						bahan_id: recipe.bahan_id,
						porsi: recipe.porsi || 'reguler',
						jumlah_per_item: String(recipe.jumlah_per_item || ''),
						satuan_resep: recipe.satuan_resep || undefined,
						jumlah_dasar_per_item:
							recipe.jumlah_dasar_per_item ?? Number(recipe.jumlah_per_item || 0)
					}));
					recipeBlock = '';
				} catch (error) {
					if (editorActive(generation, menu.id))
						recipeBlock =
							'Gagal memuat resep. ' +
							ErrorHandler.extractErrorMessage(error) +
							' Buka kembali menu.';
				}
			}
		}
	}

	function closeMenuForm() {
		editorGeneration++;
		recipeBlock = '';
		pendingVersion = '';
		expectedVersion = '';
		showMenuForm = false;
		editMenuId = null;
		resetMenuForm();
		recipeEditor.recipeItems = [];
		recipeEditor.activeRecipePorsi = 'reguler';
		recipeEditor.recipeDraft = { bahan_id: '', jumlah_per_item: '', satuan_resep: '' };
	}

	async function confirmRecipeSync() {
		const id = editMenuId;
		const generation = editorGeneration;
		if (isSavingMenu || !pendingVersion || id === null || !editorActive(generation, id)) return;
		isSavingMenu = true;
		try {
			const rows = await menuCrud.loadRecipes(id);
			if (!editorActive(generation, id)) return;
			if (recipeVersion(rows) !== pendingVersion) {
				recipeBlock = 'Versi resep belum sesuai. Buka kembali menu untuk memuat versi terbaru.';
				return;
			}
			closeMenuForm();
			await deps.afterUpdate();
			await Promise.all([menuList.fetchMenus(), deps.fetchRecipes()]);
			deps.showNotif('Menu dan resep sudah tersinkron.', 'success');
		} catch (error) {
			if (editorActive(generation, id))
				recipeBlock =
					'Sinkronisasi belum terkonfirmasi. ' + ErrorHandler.extractErrorMessage(error);
		} finally {
			isSavingMenu = false;
		}
	}

	async function saveMenu(e?: SubmitEvent | MouseEvent) {
		if (e?.preventDefault) {
			e.preventDefault();
		}
		const generation = editorGeneration;
		const id = editMenuId;
		if (isSavingMenu || !editorActive(generation, id) || menuSaveBlock()) return;
		if (menuForm.lacak_bahan && recipeEditor.recipeItems.length > MAX_RESEP_ROWS) {
			deps.showNotif(`Maksimal ${MAX_RESEP_ROWS} baris resep reguler dan jumbo.`, 'warning');
			return;
		}

		if (!menuForm.nama || menuForm.nama.trim() === '') {
			deps.showNotif('Nama menu wajib diisi!', 'warning');
			return;
		}
		if (!menuForm.harga || menuForm.harga.toString().trim() === '') {
			deps.showNotif('Harga menu wajib diisi!', 'warning');
			return;
		}
		if (menuForm.lacak_bahan && recipeEditor.recipeItems.length === 0) {
			deps.showNotif('Resep bahan wajib diisi untuk menu jus.', 'warning');
			return;
		}

		isSavingMenu = true;
		try {
			let imageUrl = menuForm.gambar;
			if (imageUrl && imageUrl.startsWith('data:image/')) {
				try {
					imageUrl = await uploadMenuImageFromDataUrl(imageUrl, String(editMenuId || Date.now()));
				} catch (err) {
					deps.showNotif('Gagal upload gambar: ' + ErrorHandler.extractErrorMessage(err), 'error');
					return;
				}
			}

			if (!editorActive(generation, id)) return;
			const productPayload = {
				id: editMenuId || null,
				nama: menuForm.nama,
				kategori_id: menuForm.kategori_id,
				tipe: menuForm.tipe,
				harga: parseRupiah(menuForm.harga),
				harga_jumbo: menuForm.harga_jumbo ? parseRupiah(menuForm.harga_jumbo) : null,
				// Edit tak mengirim saldo: server mengabaikan stok basi form agar
				// checkout bersamaan tak tertimpa. Stok awal hanya saat buat.
				...(!editMenuId
					? {
							stok:
								menuForm.stok !== null && menuForm.stok !== undefined && menuForm.stok !== ''
									? Number(menuForm.stok)
									: null
						}
					: {}),
				lacak_stok: menuForm.lacak_stok,
				lacak_bahan: menuForm.lacak_bahan,
				ekstra_ids: menuForm.ekstra_ids,
				gambar: imageUrl
			};

			const recipesPayload = menuForm.lacak_bahan
				? recipeEditor.recipeItems.map((item) => ({
						bahan_id: String(item.bahan_id),
						porsi: item.porsi || 'reguler',
						jumlah_per_item: Number(item.jumlah_per_item || 0),
						satuan_resep: item.satuan_resep || null,
						jumlah_dasar_per_item: Number(item.jumlah_dasar_per_item || item.jumlah_per_item || 0)
					}))
				: [];

			const res = await fetchWithCsrfRetry('/api/produk/save-atomic', {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json'
				},
				body: JSON.stringify({
					branch: editorBranch,
					expected_recipe_version: expectedVersion,
					produk: productPayload,
					resep: recipesPayload
				})
			});
			if (!editorActive(generation, id)) return;
			if (!res.ok) {
				const errData = await res.json().catch(() => ({}));
				if (!editorActive(generation, id)) return;
				const message = errData.message || 'Gagal menyimpan menu';
				if (res.status === 409 || res.status >= 500) recipeBlock = message + ' Buka kembali menu.';
				deps.showNotif(message, 'error');
				return;
			}

			const receipt = await res.json();
			if (!editorActive(generation, id)) return;
			if (
				receipt?.ok !== true ||
				(productPayload.lacak_bahan &&
					(typeof receipt.pending_sync !== 'boolean' ||
						!isRecipeVersion(receipt.recipe_version) ||
						!receipt.recipe_version ||
						receipt.recipe_version === expectedVersion ||
						!Number.isSafeInteger(receipt.sequence) ||
						receipt.sequence < (receipt.pending_sync ? 1 : 0)))
			) {
				recipeBlock = 'Status penyimpanan belum terkonfirmasi. Buka kembali menu.';
				return;
			}
			if (receipt.pending_sync) {
				pendingVersion = receipt.recipe_version;
				recipeBlock = `Menu diterima. Menunggu sinkronisasi resep nomor ${receipt.sequence}.`;
				return;
			}
			const wasEditing = Boolean(editMenuId);
			closeMenuForm();
			await deps.afterUpdate();
			await Promise.all([menuList.fetchMenus(), deps.fetchRecipes()]);
			deps.showNotif(
				wasEditing ? 'Menu berhasil diperbarui!' : 'Menu berhasil disimpan!',
				'success'
			);
		} catch (error) {
			if (!editorActive(generation, id)) return;
			recipeBlock = 'Periksa hasil penyimpanan dengan membuka kembali menu.';
			deps.showNotif('Gagal menyimpan menu: ' + ErrorHandler.extractErrorMessage(error), 'error');
		} finally {
			isSavingMenu = false;
		}
	}

	function addRecipeItem() {
		if (menuSaveBlock() || isSavingMenu) return;
		recipeEditor.addRecipeItem();
	}

	async function handleFileChange(e: Event) {
		if (isCropping) return;
		const target = e.target as HTMLInputElement;
		const file = target.files?.[0];
		if (!file) return;
		cropperDialogImage = await readImageFile(file);
		showCropperDialog = true;
		isCropping = true;
	}

	function handleCropperDone(data: { cropped: string }) {
		menuForm.gambar = data.cropped;
		showCropperDialog = false;
		cropperDialogImage = '';
		isCropping = false;
		if (fileInputEl) fileInputEl.value = '';
	}

	function handleCropperCancel() {
		showCropperDialog = false;
		cropperDialogImage = '';
		isCropping = false;
	}

	function removeImage() {
		menuForm.gambar = '';
		if (fileInputEl) fileInputEl.value = '';
	}

	function setMenuType(type: 'minuman' | 'makanan' | 'snack') {
		menuForm.tipe = type;
	}

	function setMenuKategori(kategoriId: string | number | null) {
		menuForm.kategori_id = kategoriId;
	}

	function toggleEkstra(ekstraId: string | number) {
		if (menuForm.ekstra_ids.includes(ekstraId)) {
			menuForm.ekstra_ids = menuForm.ekstra_ids.filter((id) => id !== ekstraId);
		} else {
			menuForm.ekstra_ids = [...menuForm.ekstra_ids, ekstraId];
		}
	}

	function setTrackStock(value: boolean) {
		menuForm.lacak_stok = value;
		if (value) menuForm.lacak_bahan = false;
	}

	function setTrackIngredients(value: boolean) {
		menuForm.lacak_bahan = value;
		if (value) menuForm.lacak_stok = false;
	}

	return {
		get menus() {
			return menuList.menus;
		},
		get imageError() {
			return menuList.imageError;
		},
		get menuForm() {
			return menuForm;
		},
		set menuForm(v) {
			menuForm = v;
		},
		get showMenuForm() {
			return showMenuForm;
		},
		get editMenuId() {
			return editMenuId;
		},
		get showDeleteModal() {
			return menuList.showDeleteModal;
		},
		get showCropperDialog() {
			return showCropperDialog;
		},
		get cropperDialogImage() {
			return cropperDialogImage;
		},
		get isCropping() {
			return isCropping;
		},
		get fileInputEl() {
			return fileInputEl;
		},
		set fileInputEl(v) {
			fileInputEl = v;
		},
		get recipeItems() {
			return recipeEditor.recipeItems;
		},
		set recipeItems(v) {
			recipeEditor.recipeItems = v;
		},
		get activeRecipePorsi() {
			return recipeEditor.activeRecipePorsi;
		},
		set activeRecipePorsi(v: 'reguler' | 'jumbo') {
			recipeEditor.activeRecipePorsi = v;
		},
		get recipeDraft() {
			return recipeEditor.recipeDraft;
		},
		set recipeDraft(v) {
			recipeEditor.recipeDraft = v;
		},
		get selectedKategori() {
			return selectedKategori;
		},
		set selectedKategori(v) {
			selectedKategori = v;
		},
		get searchKeyword() {
			return searchKeyword;
		},
		set searchKeyword(v) {
			searchKeyword = v;
		},
		get isGridView() {
			return isGridView;
		},
		set isGridView(v) {
			isGridView = v;
		},
		get isLoadingMenus() {
			return menuList.isLoadingMenus;
		},
		get savingAvailability() {
			return menuList.savingAvailability;
		},
		get menuSaveBlock() {
			return menuSaveBlock();
		},
		get recipePending() {
			return Boolean(pendingVersion);
		},
		confirmRecipeSync,
		get isSavingMenu() {
			return isSavingMenu;
		},
		fetchMenus: menuList.fetchMenus,
		openMenuForm,
		closeMenuForm,
		saveMenu,
		toggleAvailable: menuList.toggleAvailable,
		confirmDeleteMenu: menuList.confirmDeleteMenu,
		doDeleteMenu: menuList.doDeleteMenu,
		cancelDeleteMenu: menuList.cancelDeleteMenu,
		addRecipeItem,
		removeRecipeItem: recipeEditor.removeRecipeItem,
		handleFileChange,
		handleCropperDone,
		handleCropperCancel,
		removeImage,
		handleImgError: menuList.handleImgError,
		setMenuType,
		setMenuKategori,
		toggleEkstra,
		setTrackStock,
		setTrackIngredients
	};
}
