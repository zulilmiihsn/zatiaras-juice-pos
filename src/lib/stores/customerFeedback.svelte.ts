import { subscribeToRealtimeTable } from '$lib/realtime/durableObjectClient';
import type { CustomerFeedback } from '$lib/types/customerFeedback';
import { fetchWithCsrfRetry } from '$lib/utils/csrf';
import { parseApiError } from '$lib/utils/errorHandling';

// Satu daftar per pemilik dan cabang. Dimulai dari layout supaya pemberitahuan muncul di semua halaman.
let current = $state.raw<ReturnType<typeof createFeedback> | null>(null);
export const customerFeedback = {
	get current() {
		return current;
	},
	start(branch: string) {
		const feedback = createFeedback(branch);
		current = feedback;
		return () => {
			feedback.stop();
			if (current === feedback) current = null;
		};
	}
};

function createFeedback(branch: string) {
	const seenKey = `zpos-masukan-dilihat:${branch}`;
	let items = $state.raw<CustomerFeedback[]>([]);
	let status = $state<'loading' | 'ready' | 'unavailable'>('loading');
	let busyId = $state<string | null>(null);
	let message = $state<string | null>(null);
	let seenAt = $state(readSeen());
	let disposed = false;
	let reading = false;
	let dirty = false;

	const open = $derived(items.filter((item) => !item.done));
	const unseen = $derived(open.filter((item) => item.createdAt > seenAt).length);

	function readSeen() {
		try {
			return Number(localStorage.getItem(seenKey)) || 0;
		} catch {
			return 0;
		}
	}

	async function refresh() {
		if (disposed || document.hidden || !navigator.onLine) return;
		dirty = true;
		// Sinyal yang datang saat membaca atau menandai selesai dijalankan sesudahnya.
		if (reading || busyId) return;
		reading = true;
		while (dirty && !disposed && !busyId) {
			dirty = false;
			try {
				const response = await fetch('/api/masukan', {
					cache: 'no-store',
					signal: AbortSignal.timeout(10000)
				});
				if (!response.ok) throw new Error(`HTTP ${response.status}`);
				const { data } = (await response.json()) as { data?: CustomerFeedback[] };
				// Daftar ini dipakai layout: respons rusak tidak boleh menjatuhkan semua halaman.
				if (!Array.isArray(data)) throw new Error('Respons masukan tidak valid');
				if (busyId) dirty = true;
				else {
					items = data;
					status = 'ready';
				}
			} catch (error) {
				console.warn('[masukan] gagal memuat masukan pelanggan', error);
				status = 'unavailable';
			}
		}
		reading = false;
	}

	async function finish(id: string) {
		if (disposed || busyId) return;
		busyId = id;
		message = null;
		try {
			const response = await fetchWithCsrfRetry(`/api/masukan/${id}/selesai`, { method: 'POST' });
			if (response.ok)
				items = items.map((item) => (item.id === id ? { ...item, done: true } : item));
			else message = await parseApiError(response, 'Masukan belum bisa ditandai selesai');
		} catch (error) {
			console.warn('[masukan] gagal menandai selesai', error);
			message = 'Tidak bisa menghubungi server. Coba lagi.';
		} finally {
			busyId = null;
			void refresh();
		}
	}

	// Situs pesan memakai sinyal yang sama untuk pesanan dan masukan baru.
	const unsubscribe = subscribeToRealtimeTable('web_orders', refresh);
	window.addEventListener('realtime-connected', refresh);
	window.addEventListener('online', refresh);
	window.addEventListener('focus', refresh);
	document.addEventListener('visibilitychange', refresh);
	void refresh();

	return {
		get items() {
			return items;
		},
		get status() {
			return status;
		},
		get busyId() {
			return busyId;
		},
		get message() {
			return message;
		},
		get openCount() {
			return open.length;
		},
		get unseenCount() {
			return unseen;
		},
		markSeen() {
			const latest = Math.max(seenAt, ...items.map((item) => item.createdAt));
			if (latest === seenAt) return;
			seenAt = latest;
			try {
				localStorage.setItem(seenKey, String(latest));
			} catch {
				// Penyimpanan penuh atau diblokir: pemberitahuan hanya muncul lagi setelah muat ulang.
			}
		},
		refresh,
		finish,
		stop() {
			disposed = true;
			unsubscribe?.();
			window.removeEventListener('realtime-connected', refresh);
			window.removeEventListener('online', refresh);
			window.removeEventListener('focus', refresh);
			document.removeEventListener('visibilitychange', refresh);
		}
	};
}
