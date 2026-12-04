// Performance utilities
export function debounce<T extends (...args: never[]) => unknown>(
	func: T,
	wait: number
): (...args: Parameters<T>) => void {
	let timeout: NodeJS.Timeout;
	return (...args: Parameters<T>) => {
		clearTimeout(timeout);
		timeout = setTimeout(() => func(...args), wait);
	};
}

export function throttle<T extends (...args: never[]) => unknown>(
	func: T,
	limit: number
): (...args: Parameters<T>) => void {
	let inThrottle: boolean;
	return (...args: Parameters<T>) => {
		if (!inThrottle) {
			func(...args);
			inThrottle = true;
			setTimeout(() => (inThrottle = false), limit);
		}
	};
}

// Fuzzy search dengan hasil lebih relevan
export function fuzzySearch<T>(query: string, items: T[], key: string = 'nama'): T[] {
	if (!query.trim()) return items;
	const searchTerm = query.toLowerCase();
	// Cari di name dan kategori (jika ada)
	return items
		.map((item) => {
			const record = item as Record<string, unknown>;
			const name = String(record[key] ?? '').toLowerCase();
			const kategori = String(record.kategori ?? '').toLowerCase();
			let score = 0;
			if (name.startsWith(searchTerm)) score = 3;
			else if (name.includes(searchTerm)) score = 2;
			else if (kategori && kategori.includes(searchTerm)) score = 1;
			return { item, score };
		})
		.filter((x) => x.score > 0)
		.sort((a, b) => b.score - a.score)
		.map((x) => x.item);
}
