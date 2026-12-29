import { sweetReg, sweetJmb } from './samarinda-sweeteners.mjs';

export default [
	// ─── 2. Aneka Jus Mix (27 menu) ───
	{
		id: 'smd-alpukat-mix-durian',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-alpukat', jumlah: 2, satuan_resep: 'potong', jumlah_dasar: 166.67 },
			{ bahan_id: 'bhn-smd-durian', jumlah: 1, satuan_resep: 'potong', jumlah_dasar: 83.33 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-alpukat', jumlah: 4, satuan_resep: 'potong', jumlah_dasar: 333.33 },
			{ bahan_id: 'bhn-smd-durian', jumlah: 1, satuan_resep: 'potong', jumlah_dasar: 83.33 }
		]
	},
	{
		id: 'smd-3-diva',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-apel', jumlah: 0.75, satuan_resep: 'buah', jumlah_dasar: 0.75 },
			{ bahan_id: 'bhn-smd-wortel', jumlah: 1, satuan_resep: 'buah', jumlah_dasar: 1 },
			{ bahan_id: 'bhn-smd-tomat', jumlah: 0.5, satuan_resep: 'buah', jumlah_dasar: 0.5 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-apel', jumlah: 1.2, satuan_resep: 'buah', jumlah_dasar: 1.2 },
			{ bahan_id: 'bhn-smd-wortel', jumlah: 1, satuan_resep: 'buah', jumlah_dasar: 1 },
			{ bahan_id: 'bhn-smd-tomat', jumlah: 1, satuan_resep: 'buah', jumlah_dasar: 1 }
		]
	},
	{
		id: 'smd-stroberi-mix-pisang',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-stroberi', jumlah: 10, satuan_resep: 'buah', jumlah_dasar: 10 },
			{ bahan_id: 'bhn-smd-pisang-cavendish', jumlah: 0.5, satuan_resep: 'buah', jumlah_dasar: 0.5 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-stroberi', jumlah: 15, satuan_resep: 'buah', jumlah_dasar: 15 },
			{ bahan_id: 'bhn-smd-pisang-cavendish', jumlah: 1, satuan_resep: 'buah', jumlah_dasar: 1 }
		]
	},
	{
		id: 'smd-mangga-mix-buah-naga',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-mangga', jumlah: 1.5, satuan_resep: 'potong', jumlah_dasar: 125 },
			{ bahan_id: 'bhn-smd-buah-naga', jumlah: 0.25, satuan_resep: 'buah', jumlah_dasar: 125 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-mangga', jumlah: 3, satuan_resep: 'potong', jumlah_dasar: 250 },
			{ bahan_id: 'bhn-smd-buah-naga', jumlah: 0.25, satuan_resep: 'buah', jumlah_dasar: 125 }
		]
	},
	{
		id: 'smd-stroberi-mix-mangga',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-mangga', jumlah: 1.5, satuan_resep: 'potong', jumlah_dasar: 125 },
			{ bahan_id: 'bhn-smd-stroberi', jumlah: 7, satuan_resep: 'buah', jumlah_dasar: 7 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-mangga', jumlah: 2, satuan_resep: 'potong', jumlah_dasar: 166.67 },
			{ bahan_id: 'bhn-smd-stroberi', jumlah: 11, satuan_resep: 'buah', jumlah_dasar: 11 }
		]
	},
	{
		id: 'smd-alpukat-mix-jeruk',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-alpukat', jumlah: 1.5, satuan_resep: 'potong', jumlah_dasar: 125 },
			{ bahan_id: 'bhn-smd-jeruk-peras', jumlah: 2, satuan_resep: 'buah', jumlah_dasar: 2 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-alpukat', jumlah: 2.5, satuan_resep: 'potong', jumlah_dasar: 208.33 },
			{ bahan_id: 'bhn-smd-jeruk-peras', jumlah: 3, satuan_resep: 'buah', jumlah_dasar: 3 }
		]
	},
	{
		id: 'smd-buah-naga-mix-sirsak',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-sirsak', jumlah: 1.5, satuan_resep: 'potong', jumlah_dasar: 105 },
			{ bahan_id: 'bhn-smd-buah-naga', jumlah: 0.25, satuan_resep: 'buah', jumlah_dasar: 125 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-sirsak', jumlah: 2, satuan_resep: 'potong', jumlah_dasar: 140 },
			{ bahan_id: 'bhn-smd-buah-naga', jumlah: 0.35, satuan_resep: 'buah', jumlah_dasar: 175 }
		]
	},
	{
		id: 'smd-buah-naga-mix-jeruk',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-buah-naga', jumlah: 0.25, satuan_resep: 'buah', jumlah_dasar: 125 },
			{ bahan_id: 'bhn-smd-jeruk-peras', jumlah: 2, satuan_resep: 'buah', jumlah_dasar: 2 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-buah-naga', jumlah: 0.35, satuan_resep: 'buah', jumlah_dasar: 175 },
			{ bahan_id: 'bhn-smd-jeruk-peras', jumlah: 3, satuan_resep: 'buah', jumlah_dasar: 3 }
		]
	},
	{
		id: 'smd-apel-mix-jambu-guava',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-apel', jumlah: 0.75, satuan_resep: 'buah', jumlah_dasar: 0.75 },
			{ bahan_id: 'bhn-smd-jambu-guava', jumlah: 2, satuan_resep: 'potong', jumlah_dasar: 100 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-apel', jumlah: 1, satuan_resep: 'buah', jumlah_dasar: 1 },
			{ bahan_id: 'bhn-smd-jambu-guava', jumlah: 4, satuan_resep: 'potong', jumlah_dasar: 200 }
		]
	},
	{
		id: 'smd-stroberi-pisang-nanas',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-stroberi', jumlah: 5, satuan_resep: 'buah', jumlah_dasar: 5 },
			{
				bahan_id: 'bhn-smd-pisang-cavendish',
				jumlah: 0.5,
				satuan_resep: 'buah',
				jumlah_dasar: 0.5
			},
			{ bahan_id: 'bhn-smd-nanas', jumlah: 2, satuan_resep: 'potong', jumlah_dasar: 70 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-stroberi', jumlah: 10, satuan_resep: 'buah', jumlah_dasar: 10 },
			{ bahan_id: 'bhn-smd-pisang-cavendish', jumlah: 1, satuan_resep: 'buah', jumlah_dasar: 1 },
			{ bahan_id: 'bhn-smd-nanas', jumlah: 3, satuan_resep: 'potong', jumlah_dasar: 105 }
		]
	},
	{
		id: 'smd-stroberi-mix-pir',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-stroberi', jumlah: 7, satuan_resep: 'buah', jumlah_dasar: 7 },
			{ bahan_id: 'bhn-smd-pir', jumlah: 0.5, satuan_resep: 'buah', jumlah_dasar: 0.5 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-stroberi', jumlah: 11, satuan_resep: 'buah', jumlah_dasar: 11 },
			{ bahan_id: 'bhn-smd-pir', jumlah: 0.75, satuan_resep: 'buah', jumlah_dasar: 0.75 }
		]
	},
	{
		id: 'smd-apel-mix-nanas',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-apel', jumlah: 0.75, satuan_resep: 'buah', jumlah_dasar: 0.75 },
			{ bahan_id: 'bhn-smd-nanas', jumlah: 2, satuan_resep: 'potong', jumlah_dasar: 70 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-apel', jumlah: 1, satuan_resep: 'buah', jumlah_dasar: 1 },
			{ bahan_id: 'bhn-smd-nanas', jumlah: 4, satuan_resep: 'potong', jumlah_dasar: 140 }
		]
	},
	{
		id: 'smd-apel-mix-nanas-yogurt',
		reguler: [
			{ bahan_id: 'bhn-smd-apel', jumlah: 0.5, satuan_resep: 'buah', jumlah_dasar: 0.5 },
			{ bahan_id: 'bhn-smd-nanas', jumlah: 2, satuan_resep: 'potong', jumlah_dasar: 70 },
			{ bahan_id: 'bhn-smd-yogurt', jumlah: 50, satuan_resep: 'ml', jumlah_dasar: 50 },
			{ bahan_id: 'bhn-smd-gula-cair', jumlah: 30, satuan_resep: 'ml', jumlah_dasar: 30 }
		],
		jumbo: [
			{ bahan_id: 'bhn-smd-apel', jumlah: 0.75, satuan_resep: 'buah', jumlah_dasar: 0.75 },
			{ bahan_id: 'bhn-smd-nanas', jumlah: 3, satuan_resep: 'potong', jumlah_dasar: 105 },
			{ bahan_id: 'bhn-smd-yogurt', jumlah: 75, satuan_resep: 'ml', jumlah_dasar: 75 },
			{ bahan_id: 'bhn-smd-gula-cair', jumlah: 45, satuan_resep: 'ml', jumlah_dasar: 45 }
		]
	},
	{
		id: 'smd-kurma-mix-mangga',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-mangga', jumlah: 1.5, satuan_resep: 'potong', jumlah_dasar: 125 },
			{ bahan_id: 'bhn-smd-kurma', jumlah: 4, satuan_resep: 'buah', jumlah_dasar: 4 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-mangga', jumlah: 2, satuan_resep: 'potong', jumlah_dasar: 166.67 },
			{ bahan_id: 'bhn-smd-kurma', jumlah: 6, satuan_resep: 'buah', jumlah_dasar: 6 }
		]
	},
	{
		id: 'smd-pisang-mix-milo',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-pisang-cavendish', jumlah: 1, satuan_resep: 'buah', jumlah_dasar: 1 },
			{ bahan_id: 'bhn-smd-milo-bubuk', jumlah: 15, satuan_resep: 'gram', jumlah_dasar: 15 }
		],
		jumbo: [
			...sweetJmb,
			{
				bahan_id: 'bhn-smd-pisang-cavendish',
				jumlah: 1.5,
				satuan_resep: 'buah',
				jumlah_dasar: 1.5
			},
			{ bahan_id: 'bhn-smd-milo-bubuk', jumlah: 20, satuan_resep: 'gram', jumlah_dasar: 20 }
		]
	},
	{
		id: 'smd-pisang-mix-jeruk',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-pisang-cavendish', jumlah: 1, satuan_resep: 'buah', jumlah_dasar: 1 },
			{ bahan_id: 'bhn-smd-jeruk-peras', jumlah: 2, satuan_resep: 'buah', jumlah_dasar: 2 }
		],
		jumbo: [
			...sweetJmb,
			{
				bahan_id: 'bhn-smd-pisang-cavendish',
				jumlah: 1.5,
				satuan_resep: 'buah',
				jumlah_dasar: 1.5
			},
			{ bahan_id: 'bhn-smd-jeruk-peras', jumlah: 3, satuan_resep: 'buah', jumlah_dasar: 3 }
		]
	},
	{
		id: 'smd-kiwi-mix-jeruk',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-kiwi-hijau', jumlah: 0.5, satuan_resep: 'buah', jumlah_dasar: 0.5 },
			{ bahan_id: 'bhn-smd-jeruk-peras', jumlah: 2, satuan_resep: 'buah', jumlah_dasar: 2 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-kiwi-hijau', jumlah: 1, satuan_resep: 'buah', jumlah_dasar: 1 },
			{ bahan_id: 'bhn-smd-jeruk-peras', jumlah: 3, satuan_resep: 'buah', jumlah_dasar: 3 }
		]
	},
	{
		id: 'smd-jeruk-mix-wortel',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-jeruk-peras', jumlah: 2, satuan_resep: 'buah', jumlah_dasar: 2 },
			{ bahan_id: 'bhn-smd-wortel', jumlah: 2, satuan_resep: 'buah', jumlah_dasar: 2 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-jeruk-peras', jumlah: 3, satuan_resep: 'buah', jumlah_dasar: 3 },
			{ bahan_id: 'bhn-smd-wortel', jumlah: 3, satuan_resep: 'buah', jumlah_dasar: 3 }
		]
	},
	{
		id: 'smd-wortel-mix-tomat',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-wortel', jumlah: 2, satuan_resep: 'buah', jumlah_dasar: 2 },
			{ bahan_id: 'bhn-smd-tomat', jumlah: 1.5, satuan_resep: 'buah', jumlah_dasar: 1.5 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-wortel', jumlah: 3, satuan_resep: 'buah', jumlah_dasar: 3 },
			{ bahan_id: 'bhn-smd-tomat', jumlah: 2.5, satuan_resep: 'buah', jumlah_dasar: 2.5 }
		]
	},
	{
		id: 'smd-bit-mix-apel',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-bit-beetroot', jumlah: 1, satuan_resep: 'potong', jumlah_dasar: 40 },
			{ bahan_id: 'bhn-smd-apel', jumlah: 1, satuan_resep: 'buah', jumlah_dasar: 1 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-bit-beetroot', jumlah: 1.5, satuan_resep: 'potong', jumlah_dasar: 60 },
			{ bahan_id: 'bhn-smd-apel', jumlah: 1.5, satuan_resep: 'buah', jumlah_dasar: 1.5 }
		]
	},
	{
		id: 'smd-bit-mix-nanas',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-bit-beetroot', jumlah: 1, satuan_resep: 'potong', jumlah_dasar: 40 },
			{ bahan_id: 'bhn-smd-nanas', jumlah: 3, satuan_resep: 'potong', jumlah_dasar: 105 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-bit-beetroot', jumlah: 1.5, satuan_resep: 'potong', jumlah_dasar: 60 },
			{ bahan_id: 'bhn-smd-nanas', jumlah: 5, satuan_resep: 'potong', jumlah_dasar: 175 }
		]
	},
	{
		id: 'smd-pakcoy-mix-nanas',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-pakcoy', jumlah: 2.5, satuan_resep: 'lembar', jumlah_dasar: 2.5 },
			{ bahan_id: 'bhn-smd-nanas', jumlah: 3.5, satuan_resep: 'potong', jumlah_dasar: 122.5 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-pakcoy', jumlah: 4.5, satuan_resep: 'lembar', jumlah_dasar: 4.5 },
			{ bahan_id: 'bhn-smd-nanas', jumlah: 6.5, satuan_resep: 'potong', jumlah_dasar: 227.5 }
		]
	},
	{
		id: 'smd-pakcoy-nanas-apel',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-pakcoy', jumlah: 2.5, satuan_resep: 'lembar', jumlah_dasar: 2.5 },
			{ bahan_id: 'bhn-smd-nanas', jumlah: 2, satuan_resep: 'potong', jumlah_dasar: 70 },
			{ bahan_id: 'bhn-smd-apel', jumlah: 0.5, satuan_resep: 'buah', jumlah_dasar: 0.5 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-pakcoy', jumlah: 4.5, satuan_resep: 'lembar', jumlah_dasar: 4.5 },
			{ bahan_id: 'bhn-smd-nanas', jumlah: 4, satuan_resep: 'potong', jumlah_dasar: 140 },
			{ bahan_id: 'bhn-smd-apel', jumlah: 0.5, satuan_resep: 'buah', jumlah_dasar: 0.5 }
		]
	},
	{
		id: 'smd-apel-mix-selada',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-apel', jumlah: 1, satuan_resep: 'buah', jumlah_dasar: 1 },
			{ bahan_id: 'bhn-smd-pakcoy', jumlah: 3, satuan_resep: 'lembar', jumlah_dasar: 3 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-apel', jumlah: 1.5, satuan_resep: 'buah', jumlah_dasar: 1.5 },
			{ bahan_id: 'bhn-smd-pakcoy', jumlah: 5, satuan_resep: 'lembar', jumlah_dasar: 5 }
		]
	},
	{
		id: 'smd-pir-mix-timun',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-pir', jumlah: 0.75, satuan_resep: 'buah', jumlah_dasar: 0.75 },
			{ bahan_id: 'bhn-smd-timun', jumlah: 1, satuan_resep: 'buah', jumlah_dasar: 1 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-pir', jumlah: 1, satuan_resep: 'buah', jumlah_dasar: 1 },
			{ bahan_id: 'bhn-smd-timun', jumlah: 1.5, satuan_resep: 'buah', jumlah_dasar: 1.5 }
		]
	},
	{
		id: 'smd-timun-mix-pisang',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-timun', jumlah: 1, satuan_resep: 'buah', jumlah_dasar: 1 },
			{ bahan_id: 'bhn-smd-pisang-cavendish', jumlah: 0.5, satuan_resep: 'buah', jumlah_dasar: 0.5 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-timun', jumlah: 1.5, satuan_resep: 'buah', jumlah_dasar: 1.5 },
			{ bahan_id: 'bhn-smd-pisang-cavendish', jumlah: 1, satuan_resep: 'buah', jumlah_dasar: 1 }
		]
	},
	{
		id: 'smd-timun-kiwi-nanas',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-timun', jumlah: 0.5, satuan_resep: 'buah', jumlah_dasar: 0.5 },
			{ bahan_id: 'bhn-smd-kiwi-hijau', jumlah: 0.5, satuan_resep: 'buah', jumlah_dasar: 0.5 },
			{ bahan_id: 'bhn-smd-nanas', jumlah: 2, satuan_resep: 'potong', jumlah_dasar: 70 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-timun', jumlah: 1, satuan_resep: 'buah', jumlah_dasar: 1 },
			{ bahan_id: 'bhn-smd-kiwi-hijau', jumlah: 0.5, satuan_resep: 'buah', jumlah_dasar: 0.5 },
			{ bahan_id: 'bhn-smd-nanas', jumlah: 4, satuan_resep: 'potong', jumlah_dasar: 140 }
		]
	}
];
