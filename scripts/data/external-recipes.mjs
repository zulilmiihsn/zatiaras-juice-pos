// Recipe generator for all 87 drinks
const fruitIngredients = {
	alpukat: { key: 'alpukat', reg: 166.67, jmb: 250, unit: 'potong', base: 166.67, baseJmb: 250 },
	mangga: { key: 'mangga', reg: 166.67, jmb: 250, unit: 'potong', base: 166.67, baseJmb: 250 },
	naga: { key: 'buah-naga', reg: 0.5, jmb: 0.75, unit: 'buah', base: 250, baseJmb: 375 },
	buahnaga: { key: 'buah-naga', reg: 0.5, jmb: 0.75, unit: 'buah', base: 250, baseJmb: 375 },
	jeruk: { key: 'jeruk-peras', reg: 3, jmb: 5, unit: 'buah', base: 3, baseJmb: 5 },
	jerukperas: { key: 'jeruk-peras', reg: 3, jmb: 5, unit: 'buah', base: 3, baseJmb: 5 },
	stroberi: { key: 'stroberi', reg: 8, jmb: 12, unit: 'pcs', base: 8, baseJmb: 12 },
	strawberry: { key: 'stroberi', reg: 8, jmb: 12, unit: 'pcs', base: 8, baseJmb: 12 },
	durian: { key: 'durian', reg: 75, jmb: 120, unit: 'gram', base: 75, baseJmb: 120 },
	jambu: { key: 'jambu-guava', reg: 200, jmb: 300, unit: 'gram', base: 200, baseJmb: 300 },
	jambubiji: { key: 'jambu-guava', reg: 200, jmb: 300, unit: 'gram', base: 200, baseJmb: 300 },
	sirsak: { key: 'sirsak', reg: 166.67, jmb: 250, unit: 'potong', base: 166.67, baseJmb: 250 },
	apel: { key: 'apel', reg: 1, jmb: 1.5, unit: 'buah', base: 1, baseJmb: 1.5 },
	melon: { key: 'melon', reg: 200, jmb: 300, unit: 'gram', base: 200, baseJmb: 300 },
	semangka: { key: 'semangka', reg: 200, jmb: 300, unit: 'gram', base: 200, baseJmb: 300 },
	nanas: { key: 'nanas', reg: 200, jmb: 300, unit: 'gram', base: 200, baseJmb: 300 },
	pisang: { key: 'pisang-cavendish', reg: 1, jmb: 1.5, unit: 'buah', base: 1, baseJmb: 1.5 },
	tomat: { key: 'tomat', reg: 2, jmb: 3, unit: 'buah', base: 2, baseJmb: 3 },
	wortel: { key: 'wortel', reg: 100, jmb: 150, unit: 'gram', base: 100, baseJmb: 150 },
	timun: { key: 'timun', reg: 1, jmb: 1.5, unit: 'buah', base: 1, baseJmb: 1.5 },
	pakcoy: { key: 'pakcoy', reg: 2, jmb: 3, unit: 'buah', base: 2, baseJmb: 3 },
	kiwi: { key: 'kiwi-green', reg: 1, jmb: 1.5, unit: 'buah', base: 1, baseJmb: 1.5 },
	pepaya: { key: 'pepaya', reg: 200, jmb: 300, unit: 'gram', base: 200, baseJmb: 300 },
	kuini: { key: 'mangga-kuini', reg: 166.67, jmb: 250, unit: 'potong', base: 166.67, baseJmb: 250 },
	manggakuini: {
		key: 'mangga-kuini',
		reg: 166.67,
		jmb: 250,
		unit: 'potong',
		base: 166.67,
		baseJmb: 250
	},
	anggur: { key: 'anggur-merah', reg: 10, jmb: 15, unit: 'butir', base: 10, baseJmb: 15 },
	kurma: { key: 'kurma', reg: 5, jmb: 8, unit: 'butir', base: 5, baseJmb: 8 },
	pir: { key: 'pir', reg: 1, jmb: 1.5, unit: 'buah', base: 1, baseJmb: 1.5 },
	pear: { key: 'pir', reg: 1, jmb: 1.5, unit: 'buah', base: 1, baseJmb: 1.5 },
	bit: { key: 'bit-beetroot', reg: 120, jmb: 180, unit: 'gram', base: 120, baseJmb: 180 },
	nangka: { key: 'nangka', reg: 100, jmb: 150, unit: 'gram', base: 100, baseJmb: 150 },
	lemon: { key: 'lemon-segar', reg: 1, jmb: 1.5, unit: 'buah', base: 1, baseJmb: 1.5 },
	milo: { key: 'milo-bubuk', reg: 30, jmb: 45, unit: 'gram', base: 30, baseJmb: 45 }
};

export function buildRecipeForDrink(productName) {
	const n = productName.toLowerCase().replace(/[^a-z0-9]/g, '');
	const sweetReg = [
		{ bahan_key: 'skm', jumlah: 30, satuan_resep: 'sdm', jumlah_dasar: 30 },
		{ bahan_key: 'gula-cair', jumlah: 50, satuan_resep: 'centong', jumlah_dasar: 50 }
	];
	const sweetJmb = [
		{ bahan_key: 'skm', jumlah: 45, satuan_resep: 'sdm', jumlah_dasar: 45 },
		{ bahan_key: 'gula-cair', jumlah: 75, satuan_resep: 'centong', jumlah_dasar: 75 }
	];

	if (n.endsWith('kocok')) {
		const fruitName = n.replace('kocok', '');
		const f = fruitIngredients[fruitName] || fruitIngredients['alpukat'];
		return {
			reguler: [
				{ bahan_key: f.key, jumlah: f.reg, satuan_resep: f.unit, jumlah_dasar: f.base },
				{ bahan_key: 'santan', jumlah: 50, satuan_resep: 'ml', jumlah_dasar: 50 },
				{ bahan_key: 'gula-aren', jumlah: 40, satuan_resep: 'ml', jumlah_dasar: 40 },
				{ bahan_key: 'skm', jumlah: 20, satuan_resep: 'ml', jumlah_dasar: 20 }
			],
			jumbo: [
				{ bahan_key: f.key, jumlah: f.jmb, satuan_resep: f.unit, jumlah_dasar: f.baseJmb },
				{ bahan_key: 'santan', jumlah: 75, satuan_resep: 'ml', jumlah_dasar: 75 },
				{ bahan_key: 'gula-aren', jumlah: 60, satuan_resep: 'ml', jumlah_dasar: 60 },
				{ bahan_key: 'skm', jumlah: 30, satuan_resep: 'ml', jumlah_dasar: 30 }
			]
		};
	}

	if (n.startsWith('baby')) {
		let fruitName = n.replace('baby', '');
		if (fruitName === 'dragon') fruitName = 'naga';
		const f = fruitIngredients[fruitName] || fruitIngredients['alpukat'];
		return {
			reguler: [
				{ bahan_key: f.key, jumlah: f.reg, satuan_resep: f.unit, jumlah_dasar: f.base },
				{ bahan_key: 'krimer-base', jumlah: 50, satuan_resep: 'ml', jumlah_dasar: 50 },
				{ bahan_key: 'susu-uht', jumlah: 100, satuan_resep: 'ml', jumlah_dasar: 100 },
				{ bahan_key: 'skm', jumlah: 30, satuan_resep: 'ml', jumlah_dasar: 30 }
			],
			jumbo: [
				{ bahan_key: f.key, jumlah: f.jmb, satuan_resep: f.unit, jumlah_dasar: f.baseJmb },
				{ bahan_key: 'krimer-base', jumlah: 75, satuan_resep: 'ml', jumlah_dasar: 75 },
				{ bahan_key: 'susu-uht', jumlah: 150, satuan_resep: 'ml', jumlah_dasar: 150 },
				{ bahan_key: 'skm', jumlah: 45, satuan_resep: 'ml', jumlah_dasar: 45 }
			]
		};
	}

	if (n.endsWith('milky')) {
		const fruitName = n.replace('milky', '');
		const f = fruitIngredients[fruitName] || fruitIngredients['stroberi'];
		return {
			reguler: [
				{ bahan_key: f.key, jumlah: f.reg, satuan_resep: f.unit, jumlah_dasar: f.base },
				{ bahan_key: 'susu-uht', jumlah: 150, satuan_resep: 'ml', jumlah_dasar: 150 },
				{ bahan_key: 'skm', jumlah: 30, satuan_resep: 'ml', jumlah_dasar: 30 }
			],
			jumbo: [
				{ bahan_key: f.key, jumlah: f.jmb, satuan_resep: f.unit, jumlah_dasar: f.baseJmb },
				{ bahan_key: 'susu-uht', jumlah: 200, satuan_resep: 'ml', jumlah_dasar: 200 },
				{ bahan_key: 'skm', jumlah: 45, satuan_resep: 'ml', jumlah_dasar: 45 }
			]
		};
	}

	if (n.endsWith('tea')) {
		return {
			reguler: [
				{ bahan_key: 'teh-base', jumlah: 200, satuan_resep: 'ml', jumlah_dasar: 200 },
				{ bahan_key: 'gula-cair', jumlah: 40, satuan_resep: 'ml', jumlah_dasar: 40 }
			],
			jumbo: [
				{ bahan_key: 'teh-base', jumlah: 300, satuan_resep: 'ml', jumlah_dasar: 300 },
				{ bahan_key: 'gula-cair', jumlah: 60, satuan_resep: 'ml', jumlah_dasar: 60 }
			]
		};
	}

	if (n.includes('sopbuah') || n.includes('esbuah')) {
		return {
			reguler: [
				{ bahan_key: 'melon', jumlah: 40, satuan_resep: 'gram', jumlah_dasar: 40 },
				{ bahan_key: 'semangka', jumlah: 40, satuan_resep: 'gram', jumlah_dasar: 40 },
				{ bahan_key: 'buah-naga', jumlah: 40, satuan_resep: 'gram', jumlah_dasar: 40 },
				{ bahan_key: 'sirup-cocopandan', jumlah: 40, satuan_resep: 'ml', jumlah_dasar: 40 },
				{ bahan_key: 'skm', jumlah: 30, satuan_resep: 'ml', jumlah_dasar: 30 }
			],
			jumbo: [
				{ bahan_key: 'melon', jumlah: 60, satuan_resep: 'gram', jumlah_dasar: 60 },
				{ bahan_key: 'semangka', jumlah: 60, satuan_resep: 'gram', jumlah_dasar: 60 },
				{ bahan_key: 'buah-naga', jumlah: 60, satuan_resep: 'gram', jumlah_dasar: 60 },
				{ bahan_key: 'sirup-cocopandan', jumlah: 60, satuan_resep: 'ml', jumlah_dasar: 60 },
				{ bahan_key: 'skm', jumlah: 45, satuan_resep: 'ml', jumlah_dasar: 45 }
			]
		};
	}

	if (n.includes('kacangmerah')) {
		return {
			reguler: [
				{ bahan_key: 'kacang-merah', jumlah: 80, satuan_resep: 'gram', jumlah_dasar: 80 },
				{ bahan_key: 'skm-cokelat', jumlah: 40, satuan_resep: 'ml', jumlah_dasar: 40 },
				{ bahan_key: 'gula-cair', jumlah: 30, satuan_resep: 'ml', jumlah_dasar: 30 }
			],
			jumbo: [
				{ bahan_key: 'kacang-merah', jumlah: 120, satuan_resep: 'gram', jumlah_dasar: 120 },
				{ bahan_key: 'skm-cokelat', jumlah: 60, satuan_resep: 'ml', jumlah_dasar: 60 },
				{ bahan_key: 'gula-cair', jumlah: 45, satuan_resep: 'ml', jumlah_dasar: 45 }
			]
		};
	}

	if (n.includes('chocobanana')) {
		return {
			reguler: [
				{ bahan_key: 'pisang-cavendish', jumlah: 1, satuan_resep: 'buah', jumlah_dasar: 1 },
				{ bahan_key: 'skm-cokelat', jumlah: 40, satuan_resep: 'ml', jumlah_dasar: 40 },
				{ bahan_key: 'susu-uht', jumlah: 100, satuan_resep: 'ml', jumlah_dasar: 100 }
			],
			jumbo: [
				{ bahan_key: 'pisang-cavendish', jumlah: 1.5, satuan_resep: 'buah', jumlah_dasar: 1.5 },
				{ bahan_key: 'skm-cokelat', jumlah: 60, satuan_resep: 'ml', jumlah_dasar: 60 },
				{ bahan_key: 'susu-uht', jumlah: 150, satuan_resep: 'ml', jumlah_dasar: 150 }
			]
		};
	}

	if (n.includes('honeylemon')) {
		return {
			reguler: [
				{ bahan_key: 'lemon-segar', jumlah: 1, satuan_resep: 'buah', jumlah_dasar: 1 },
				{ bahan_key: 'madu', jumlah: 30, satuan_resep: 'ml', jumlah_dasar: 30 },
				{ bahan_key: 'gula-cair', jumlah: 20, satuan_resep: 'ml', jumlah_dasar: 20 }
			],
			jumbo: [
				{ bahan_key: 'lemon-segar', jumlah: 1.5, satuan_resep: 'buah', jumlah_dasar: 1.5 },
				{ bahan_key: 'madu', jumlah: 45, satuan_resep: 'ml', jumlah_dasar: 45 },
				{ bahan_key: 'gula-cair', jumlah: 30, satuan_resep: 'ml', jumlah_dasar: 30 }
			]
		};
	}

	if (n.includes('3diva')) {
		return {
			reguler: [
				{ bahan_key: 'apel', jumlah: 0.5, satuan_resep: 'buah', jumlah_dasar: 0.5 },
				{ bahan_key: 'wortel', jumlah: 50, satuan_resep: 'gram', jumlah_dasar: 50 },
				{ bahan_key: 'tomat', jumlah: 1, satuan_resep: 'buah', jumlah_dasar: 1 },
				...sweetReg
			],
			jumbo: [
				{ bahan_key: 'apel', jumlah: 0.75, satuan_resep: 'buah', jumlah_dasar: 0.75 },
				{ bahan_key: 'wortel', jumlah: 75, satuan_resep: 'gram', jumlah_dasar: 75 },
				{ bahan_key: 'tomat', jumlah: 1.5, satuan_resep: 'buah', jumlah_dasar: 1.5 },
				...sweetJmb
			]
		};
	}

	if (n.includes('timunserut')) {
		return {
			reguler: [
				{ bahan_key: 'timun', jumlah: 1, satuan_resep: 'buah', jumlah_dasar: 1 },
				{ bahan_key: 'sirup-cocopandan', jumlah: 40, satuan_resep: 'ml', jumlah_dasar: 40 },
				{ bahan_key: 'gula-cair', jumlah: 30, satuan_resep: 'ml', jumlah_dasar: 30 }
			],
			jumbo: [
				{ bahan_key: 'timun', jumlah: 1.5, satuan_resep: 'buah', jumlah_dasar: 1.5 },
				{ bahan_key: 'sirup-cocopandan', jumlah: 60, satuan_resep: 'ml', jumlah_dasar: 60 },
				{ bahan_key: 'gula-cair', jumlah: 45, satuan_resep: 'ml', jumlah_dasar: 45 }
			]
		};
	}

	if (n.includes('longanleci')) {
		return {
			reguler: [
				{ bahan_key: 'sirup-cocopandan', jumlah: 40, satuan_resep: 'ml', jumlah_dasar: 40 },
				{ bahan_key: 'gula-cair', jumlah: 30, satuan_resep: 'ml', jumlah_dasar: 30 }
			],
			jumbo: [
				{ bahan_key: 'sirup-cocopandan', jumlah: 60, satuan_resep: 'ml', jumlah_dasar: 60 },
				{ bahan_key: 'gula-cair', jumlah: 45, satuan_resep: 'ml', jumlah_dasar: 45 }
			]
		};
	}

	if (n.includes('esmilo')) {
		return {
			reguler: [
				{ bahan_key: 'milo-bubuk', jumlah: 30, satuan_resep: 'gram', jumlah_dasar: 30 },
				{ bahan_key: 'skm-cokelat', jumlah: 30, satuan_resep: 'ml', jumlah_dasar: 30 },
				{ bahan_key: 'susu-uht', jumlah: 100, satuan_resep: 'ml', jumlah_dasar: 100 }
			],
			jumbo: [
				{ bahan_key: 'milo-bubuk', jumlah: 45, satuan_resep: 'gram', jumlah_dasar: 45 },
				{ bahan_key: 'skm-cokelat', jumlah: 45, satuan_resep: 'ml', jumlah_dasar: 45 },
				{ bahan_key: 'susu-uht', jumlah: 150, satuan_resep: 'ml', jumlah_dasar: 150 }
			]
		};
	}

	if (n.endsWith('yakult')) {
		const fruitName = n.replace('yakult', '');
		const f = fruitIngredients[fruitName] || fruitIngredients['jeruk'];
		return {
			reguler: [
				{ bahan_key: f.key, jumlah: f.reg, satuan_resep: f.unit, jumlah_dasar: f.base },
				{ bahan_key: 'yakult', jumlah: 1, satuan_resep: 'botol', jumlah_dasar: 1 },
				...sweetReg
			],
			jumbo: [
				{ bahan_key: f.key, jumlah: f.jmb, satuan_resep: f.unit, jumlah_dasar: f.baseJmb },
				{ bahan_key: 'yakult', jumlah: 2, satuan_resep: 'botol', jumlah_dasar: 2 },
				...sweetJmb
			]
		};
	}

	if (n.includes('mix')) {
		const clean = n.replace(/^jus/, '');
		const parts = clean.split('mix');
		if (parts.length >= 2) {
			const f1 = fruitIngredients[parts[0]] || fruitIngredients['alpukat'];
			const f2 = fruitIngredients[parts[1]] || fruitIngredients['mangga'];
			return {
				reguler: [
					{
						bahan_key: f1.key,
						jumlah: Math.round((f1.reg / 2) * 100) / 100,
						satuan_resep: f1.unit,
						jumlah_dasar: Math.round((f1.base / 2) * 100) / 100
					},
					{
						bahan_key: f2.key,
						jumlah: Math.round((f2.reg / 2) * 100) / 100,
						satuan_resep: f2.unit,
						jumlah_dasar: Math.round((f2.base / 2) * 100) / 100
					},
					...sweetReg
				],
				jumbo: [
					{
						bahan_key: f1.key,
						jumlah: Math.round((f1.jmb / 2) * 100) / 100,
						satuan_resep: f1.unit,
						jumlah_dasar: Math.round((f1.baseJmb / 2) * 100) / 100
					},
					{
						bahan_key: f2.key,
						jumlah: Math.round((f2.jmb / 2) * 100) / 100,
						satuan_resep: f2.unit,
						jumlah_dasar: Math.round((f2.baseJmb / 2) * 100) / 100
					},
					...sweetJmb
				]
			};
		}
	}

	const cleanSingle = n.replace(/^jus/, '');
	const f = fruitIngredients[cleanSingle] || fruitIngredients['alpukat'];
	return {
		reguler: [
			{ bahan_key: f.key, jumlah: f.reg, satuan_resep: f.unit, jumlah_dasar: f.base },
			...sweetReg
		],
		jumbo: [
			{ bahan_key: f.key, jumlah: f.jmb, satuan_resep: f.unit, jumlah_dasar: f.baseJmb },
			...sweetJmb
		]
	};
}
