import { sweetReg, sweetJmb } from './samarinda-sweeteners.mjs';

export default [
	// ─── 1. Aneka Jus Buah dan Sayur (28 menu) ───
	{
		id: 'smd-alpukat',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-alpukat', jumlah: 2, satuan_resep: 'potong', jumlah_dasar: 166.67 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-alpukat', jumlah: 3, satuan_resep: 'potong', jumlah_dasar: 250 }
		]
	},
	{
		id: 'smd-mangga',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-mangga', jumlah: 2, satuan_resep: 'potong', jumlah_dasar: 166.67 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-mangga', jumlah: 3, satuan_resep: 'potong', jumlah_dasar: 250 }
		]
	},
	{
		id: 'smd-buah-naga',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-buah-naga', jumlah: 0.5, satuan_resep: 'buah', jumlah_dasar: 250 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-buah-naga', jumlah: 0.75, satuan_resep: 'buah', jumlah_dasar: 375 }
		]
	},
	{
		id: 'smd-jeruk',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-jeruk-peras', jumlah: 3, satuan_resep: 'buah', jumlah_dasar: 3 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-jeruk-peras', jumlah: 5, satuan_resep: 'buah', jumlah_dasar: 5 }
		]
	},
	{
		id: 'smd-stroberi',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-stroberi', jumlah: 12, satuan_resep: 'buah', jumlah_dasar: 12 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-stroberi', jumlah: 22, satuan_resep: 'buah', jumlah_dasar: 22 }
		]
	},
	{
		id: 'smd-durian',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-durian', jumlah: 2, satuan_resep: 'potong', jumlah_dasar: 166.67 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-durian', jumlah: 3, satuan_resep: 'potong', jumlah_dasar: 250 }
		]
	},
	{
		id: 'smd-jambu-guava',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-jambu-guava', jumlah: 4, satuan_resep: 'potong', jumlah_dasar: 200 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-jambu-guava', jumlah: 6, satuan_resep: 'potong', jumlah_dasar: 300 }
		]
	},
	{
		id: 'smd-sirsak',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-sirsak', jumlah: 2, satuan_resep: 'potong', jumlah_dasar: 140 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-sirsak', jumlah: 3, satuan_resep: 'potong', jumlah_dasar: 210 }
		]
	},
	{
		id: 'smd-apel',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-apel', jumlah: 1.5, satuan_resep: 'buah', jumlah_dasar: 1.5 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-apel', jumlah: 2, satuan_resep: 'buah', jumlah_dasar: 2 }
		]
	},
	{
		id: 'smd-melon',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-melon', jumlah: 6, satuan_resep: 'potong', jumlah_dasar: 150 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-melon', jumlah: 9, satuan_resep: 'potong', jumlah_dasar: 225 }
		]
	},
	{
		id: 'smd-semangka',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-semangka', jumlah: 5, satuan_resep: 'potong', jumlah_dasar: 175 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-semangka', jumlah: 8, satuan_resep: 'potong', jumlah_dasar: 280 }
		]
	},
	{
		id: 'smd-nanas',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-nanas', jumlah: 4, satuan_resep: 'potong', jumlah_dasar: 140 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-nanas', jumlah: 7, satuan_resep: 'potong', jumlah_dasar: 245 }
		]
	},
	{
		id: 'smd-pisang-cavendish',
		reguler: [
			...sweetReg,
			{
				bahan_id: 'bhn-smd-pisang-cavendish',
				jumlah: 1.25,
				satuan_resep: 'buah',
				jumlah_dasar: 1.25
			}
		],
		jumbo: [
			...sweetJmb,
			{
				bahan_id: 'bhn-smd-pisang-cavendish',
				jumlah: 1.75,
				satuan_resep: 'buah',
				jumlah_dasar: 1.75
			}
		]
	},
	{
		id: 'smd-wortel',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-wortel', jumlah: 3.5, satuan_resep: 'buah', jumlah_dasar: 3.5 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-wortel', jumlah: 5.5, satuan_resep: 'buah', jumlah_dasar: 5.5 }
		]
	},
	{
		id: 'smd-tomat',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-tomat', jumlah: 2.5, satuan_resep: 'buah', jumlah_dasar: 2.5 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-tomat', jumlah: 4.5, satuan_resep: 'buah', jumlah_dasar: 4.5 }
		]
	},
	{
		id: 'smd-timun',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-timun', jumlah: 1, satuan_resep: 'buah', jumlah_dasar: 1 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-timun', jumlah: 1.5, satuan_resep: 'buah', jumlah_dasar: 1.5 }
		]
	},
	{
		id: 'smd-bit-beetroot',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-bit-beetroot', jumlah: 1, satuan_resep: 'potong', jumlah_dasar: 50 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-bit-beetroot', jumlah: 1.5, satuan_resep: 'potong', jumlah_dasar: 75 }
		]
	},
	{
		id: 'smd-pepaya',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-pepaya', jumlah: 6, satuan_resep: 'potong', jumlah_dasar: 180 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-pepaya', jumlah: 9, satuan_resep: 'potong', jumlah_dasar: 270 }
		]
	},
	{
		id: 'smd-mangga-kuini',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-mangga-kuini', jumlah: 2, satuan_resep: 'potong', jumlah_dasar: 166.67 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-mangga-kuini', jumlah: 3, satuan_resep: 'potong', jumlah_dasar: 250 }
		]
	},
	{
		id: 'smd-anggur-merah',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-anggur-merah', jumlah: 15, satuan_resep: 'buah', jumlah_dasar: 15 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-anggur-merah', jumlah: 25, satuan_resep: 'buah', jumlah_dasar: 25 }
		]
	},
	{
		id: 'smd-anggur-hijau',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-anggur-hijau', jumlah: 15, satuan_resep: 'buah', jumlah_dasar: 15 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-anggur-hijau', jumlah: 25, satuan_resep: 'buah', jumlah_dasar: 25 }
		]
	},
	{
		id: 'smd-kurma',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-kurma', jumlah: 7, satuan_resep: 'buah', jumlah_dasar: 7 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-kurma', jumlah: 10, satuan_resep: 'buah', jumlah_dasar: 10 }
		]
	},
	{
		id: 'smd-pir',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-pir', jumlah: 1, satuan_resep: 'buah', jumlah_dasar: 1 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-pir', jumlah: 1.5, satuan_resep: 'buah', jumlah_dasar: 1.5 }
		]
	},
	{
		id: 'smd-kiwi-hijau',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-kiwi-hijau', jumlah: 1, satuan_resep: 'buah', jumlah_dasar: 1 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-kiwi-hijau', jumlah: 1.5, satuan_resep: 'buah', jumlah_dasar: 1.5 }
		]
	},
	{
		id: 'smd-kiwi-gold',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-kiwi-gold', jumlah: 1, satuan_resep: 'buah', jumlah_dasar: 1 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-kiwi-gold', jumlah: 1.5, satuan_resep: 'buah', jumlah_dasar: 1.5 }
		]
	},
	{
		id: 'smd-nangka',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-nangka', jumlah: 2, satuan_resep: 'potong', jumlah_dasar: 166.67 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-nangka', jumlah: 3, satuan_resep: 'potong', jumlah_dasar: 250 }
		]
	},
	{
		id: 'smd-belimbing',
		reguler: [
			...sweetReg,
			{ bahan_id: 'bhn-smd-belimbing', jumlah: 1.5, satuan_resep: 'buah', jumlah_dasar: 1.5 }
		],
		jumbo: [
			...sweetJmb,
			{ bahan_id: 'bhn-smd-belimbing', jumlah: 2, satuan_resep: 'buah', jumlah_dasar: 2 }
		]
	},
	{
		id: 'smd-kelapa',
		reguler: [
			{ bahan_id: 'bhn-smd-kelapa-muda', jumlah: 250, satuan_resep: 'gram', jumlah_dasar: 250 },
			{ bahan_id: 'bhn-smd-gula-cair', jumlah: 35, satuan_resep: 'ml', jumlah_dasar: 35 }
		],
		jumbo: [
			{ bahan_id: 'bhn-smd-kelapa-muda', jumlah: 350, satuan_resep: 'gram', jumlah_dasar: 350 },
			{ bahan_id: 'bhn-smd-gula-cair', jumlah: 50, satuan_resep: 'ml', jumlah_dasar: 50 }
		]
	}
];
