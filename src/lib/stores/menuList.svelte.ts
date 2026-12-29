import type { createMenuCrud } from '$lib/services/manajemenmenuCrud';
import { deleteMenuImage } from '$lib/utils/manajemenmenuImage';
import { ErrorHandler } from '$lib/utils/errorHandling';
import type { Product } from '$lib/types/product';

/** Daftar menu: muat, status tersedia, dan hapus. */
export function createMenuList(
	menuCrud: ReturnType<typeof createMenuCrud>,
	deps: {
		showNotif: (msg: string, type: string) => void;
		afterUpdate: () => Promise<void>;
	}
) {
	let menus = $state<Product[]>([]);
	const imageError = $state<Record<string, boolean>>({});
	let showDeleteModal = $state(false);
	let menuIdToDelete = $state<string | number | null>(null);
	let isLoadingMenus = $state(true);
	let savingAvailability = $state<string | number | null>(null);

	async function fetchMenus(): Promise<void> {
		isLoadingMenus = true;
		try {
			menus = await menuCrud.load();
		} catch (error) {
			deps.showNotif('Gagal memuat menu: ' + ErrorHandler.extractErrorMessage(error), 'error');
		}
		isLoadingMenus = false;
	}

	async function toggleAvailable(menu: Product) {
		if (savingAvailability !== null) return;
		const available = menu.is_active === false;
		savingAvailability = menu.id;
		try {
			await menuCrud.setAvailable(menu.id, available);
			menus = menus.map((m) => (m.id === menu.id ? { ...m, is_active: available } : m));
			deps.showNotif(`${menu.nama} ${available ? 'tersedia lagi' : 'ditandai habis'}.`, 'success');
			await deps.afterUpdate();
		} catch (error) {
			deps.showNotif('Gagal mengubah status: ' + ErrorHandler.extractErrorMessage(error), 'error');
		} finally {
			savingAvailability = null;
		}
	}

	function confirmDeleteMenu(id: string | number) {
		menuIdToDelete = id;
		showDeleteModal = true;
	}

	async function doDeleteMenu() {
		if (menuIdToDelete !== null) {
			try {
				const menu = menus.find((m) => m.id === menuIdToDelete);
				await menuCrud.remove(menuIdToDelete);
				// Sesudah produk terhapus: hapus produk yang gagal tak boleh menghilangkan gambarnya.
				await deleteMenuImage(menu?.gambar);
				deps.showNotif('Menu berhasil dihapus!', 'success');
			} catch (error) {
				deps.showNotif('Gagal menghapus menu: ' + ErrorHandler.extractErrorMessage(error), 'error');
				return;
			}
			showDeleteModal = false;
			menuIdToDelete = null;
			await fetchMenus();
			await deps.afterUpdate();
		}
	}

	function cancelDeleteMenu() {
		showDeleteModal = false;
		menuIdToDelete = null;
	}

	function handleImgError(menuId: string | number) {
		imageError[menuId] = true;
	}

	return {
		get menus() {
			return menus;
		},
		get imageError() {
			return imageError;
		},
		get showDeleteModal() {
			return showDeleteModal;
		},
		get isLoadingMenus() {
			return isLoadingMenus;
		},
		get savingAvailability() {
			return savingAvailability;
		},
		fetchMenus,
		toggleAvailable,
		confirmDeleteMenu,
		doDeleteMenu,
		cancelDeleteMenu,
		handleImgError
	};
}
