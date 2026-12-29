import assert from 'node:assert/strict';
import {
	buildSampleReceipt,
	buildRawBtIntentUrl,
	buildPrintIntentUrl
} from '../../lib/utils/receiptPrint.js';
import {
	buildReceiptLayout,
	buildReceiptDocumentHtml,
	cleanReceiptText,
	wrapReceiptText
} from '../../lib/utils/receiptLayout.js';
import {
	buildReceiptEscPos,
	buildReceiptTextEscPos,
	EscPosBuilder
} from '../../lib/utils/escposBuilder.js';
import {
	buildReceiptTextBlocks,
	logoRasterWidth,
	rasterizeReceiptText,
	receiptTextContent,
	toPrinterAscii,
	wrapColumns
} from '../../lib/utils/receiptText.js';
import { buildOfflineReceipt, buildSaleReceiptPrint } from '../../lib/utils/saleReceipt.js';
import { parsePrinterConfig } from '../../lib/utils/printerConfig.js';
import type { CartItem } from '$lib/types/cart';
import type { ReceiptSettings } from '$lib/types/laporan';

export function runOfflineAndSaleReceiptChecks(settings: ReceiptSettings): void {
	// Struk penjualan POS: snapshot offline dan data cetak dari satu sumber.
	const cart: CartItem[] = [
		{
			product: { id: 9, nama: 'Jus Mangga', harga: 10_000, harga_jumbo: 14_000, tipe: 'minuman' },
			jumlah: 2,
			porsi: 'jumbo',
			addOns: [{ id: 3, nama: 'Keju', harga: 2_000 }],
			gula: 'less',
			es: '',
			catatan: ''
		}
	];
	const committedAt = new Date('2026-06-29T08:30:00.000Z');
	const offline = buildOfflineReceipt(
		cart,
		{ totalAmount: 32_000, totalQty: 2, cashReceived: 50_000, paymentMethod: 'tunai' },
		committedAt
	);
	assert.deepEqual(offline.items[0], {
		product_id: '9',
		nama: 'Jus Mangga',
		jumlah: 2,
		harga: 16_000,
		nominal: 32_000,
		harga_dasar: 14_000,
		total_tambahan: 2_000,
		tambahan: [{ id: '3', nama: 'Keju', harga: 2_000 }],
		gula: 'less',
		es: null,
		catatan: null
	});
	assert.equal(offline.change, 18_000, 'kembalian tunai');
	assert.equal(offline.committed_at, committedAt.toISOString());
	const qris = buildOfflineReceipt(cart, {
		totalAmount: 32_000,
		totalQty: 2,
		cashReceived: 50_000,
		paymentMethod: 'qris'
	});
	assert.equal(qris.metode_bayar, 'non-tunai', 'QRIS tercatat non-tunai');
	assert.equal(qris.change, 0, 'non-tunai tanpa kembalian');

	// Struk komit menang atas nilai keranjang; header kosong diberi tanda, bukan header terkini.
	const printed = buildSaleReceiptPrint({
		receipt: offline,
		cart: [],
		settings,
		nomorHarian: null,
		customerName: '',
		total: 1,
		paymentMethod: 'qris',
		cashReceived: 1,
		change: 1,
		queuedOffline: true
	});
	assert.equal(printed.receiptData.storeName, 'Header toko saat transaksi tidak tersimpan');
	assert.equal(printed.receiptData.customerName, 'Pelanggan');
	assert.equal(printed.receiptData.total, 32_000);
	assert.equal(printed.receiptData.paymentMethod, 'tunai');
	assert.equal(printed.receiptData.change, 18_000);
	assert.deepEqual(
		printed.receiptData.items.map(({ name, qty, price, addOns }) => ({ name, qty, price, addOns })),
		[{ name: 'Jus Mangga', qty: 2, price: 28_000, addOns: [{ name: 'Keju', price: 4_000 }] }],
		'harga dasar dan topping terpisah, tidak ganda'
	);
	assert.ok(printed.html.includes('MENUNGGU SINKRONISASI'));
	assert.ok(printed.html.includes('Rp28.000') && printed.html.includes('Rp4.000'));

	// Tanpa struk komit: keranjang terbuka + pengaturan terkini, porsi jumbo diberi label.
	const draft = buildSaleReceiptPrint({
		receipt: null,
		cart,
		settings,
		nomorHarian: 12,
		customerName: 'Budi',
		total: 32_000,
		paymentMethod: 'tunai',
		cashReceived: 40_000,
		change: 8_000,
		queuedOffline: false
	});
	assert.equal(draft.receiptData.storeName, 'Toko UAT');
	assert.equal(draft.receiptData.footerMessage, settings.ucapan);
	assert.equal(draft.receiptData.items[0].name, 'Jus Mangga (Jumbo)');
	assert.equal(draft.receiptData.items[0].price, 28_000);
	assert.equal(draft.receiptData.change, 8_000);
	assert.ok(draft.html.includes('Budi') && draft.html.includes('Toko UAT'));
}

export async function runEscPosAndPrinterFontChecks(
	settings: ReceiptSettings,
	sale: string
): Promise<void> {
	// Long names must wrap completely; printer firmware must never decide column alignment.
	for (const paperSize of ['58mm', '80mm'] as const) {
		const sample = buildSampleReceipt(settings, new Date('2026-06-29T08:30:00.000Z'));
		const layout = buildReceiptLayout(sample, paperSize);
		assert.equal(layout.width, paperSize === '80mm' ? 576 : 384);
		assert.ok(
			layout.nodes.some((node) => node.type === 'logo'),
			'every transport receives the logo'
		);
		const html = buildReceiptDocumentHtml(sample, paperSize);
		assert.ok(html.includes(`size:${paperSize === '80mm' ? 80 : 58}mm`));
		assert.ok(html.includes(`width:${paperSize === '80mm' ? 72 : 48}mm`));
		assert.equal(
			sample.total,
			sample.items.reduce(
				(total, item) =>
					total + item.price + (item.addOns ?? []).reduce((sum, addOn) => sum + addOn.price, 0),
				0
			)
		);
		assert.equal(sample.change, sample.cashReceived! - sample.total);
		const bytesPerRow = layout.width / 8;
		const bitmap = {
			width: layout.width,
			height: 257,
			bytes: Uint8Array.from({ length: bytesPerRow * 257 }, (_, i) => i % 256)
		};
		const encoded = buildReceiptEscPos(bitmap);
		const rawBt = buildRawBtIntentUrl(encoded);
		const rawBtSuffix = '#Intent;scheme=rawbt;package=ru.a402d.rawbtprinter;end;';
		assert.ok(rawBt.startsWith('intent:base64,'));
		assert.ok(rawBt.endsWith(rawBtSuffix));
		assert.deepEqual(
			new Uint8Array(
				Buffer.from(rawBt.slice('intent:base64,'.length, -rawBtSuffix.length), 'base64')
			),
			encoded
		);
		assert.deepEqual([...encoded.slice(0, 5)], [0x1b, 0x40, 0x1b, 0x61, 0]);
		let offset = 5;
		let row = 0;
		while (row < bitmap.height) {
			assert.deepEqual([...encoded.slice(offset, offset + 4)], [0x1d, 0x76, 0x30, 0]);
			assert.equal(encoded[offset + 4] + encoded[offset + 5] * 256, bytesPerRow);
			const rows = encoded[offset + 6] + encoded[offset + 7] * 256;
			assert.equal(rows, Math.min(128, bitmap.height - row));
			offset += 8;
			assert.deepEqual(
				encoded.slice(offset, offset + rows * bytesPerRow),
				bitmap.bytes.slice(row * bytesPerRow, (row + rows) * bytesPerRow)
			);
			offset += rows * bytesPerRow;
			row += rows;
		}
		assert.deepEqual([...encoded.slice(offset)], [10, 10, 10, 0x1d, 0x56, 0x41, 0x10]);
	}
	{
		// Blank gaps are fed, not sent, and decoding the stream must give back the exact same image.
		const bytesPerRow = 48;
		const height = 700;
		const bytes = new Uint8Array(bytesPerRow * height);
		const inkRows = [0, 1, 2, 30, 31, 32, 40, 41, 300, 301, 302, 303, 304, 305, 306, 307, 308, 309];
		for (const r of inkRows) bytes.fill(0xaa, r * bytesPerRow, (r + 1) * bytesPerRow);
		const encoded = buildReceiptEscPos({ width: 384, height, bytes });
		assert.ok(encoded.length < bytes.length / 4, 'blank gaps must not be sent as image rows');
		const decoded = new Uint8Array(bytes.length);
		let offset = 5;
		let row = 0;
		const end = encoded.length - 7;
		while (offset < end) {
			if (encoded[offset] === 0x1b && encoded[offset + 1] === 0x4a) {
				row += encoded[offset + 2];
				offset += 3;
				continue;
			}
			assert.deepEqual([...encoded.slice(offset, offset + 4)], [0x1d, 0x76, 0x30, 0]);
			const rows = encoded[offset + 6] + encoded[offset + 7] * 256;
			assert.ok(rows >= 1 && rows <= 128);
			decoded.set(encoded.slice(offset + 8, offset + 8 + rows * bytesPerRow), row * bytesPerRow);
			offset += 8 + rows * bytesPerRow;
			row += rows;
		}
		assert.equal(row, height);
		assert.deepEqual(decoded, bytes);
		// A fully blank image becomes feed commands only.
		const blank = buildReceiptEscPos({ width: 384, height: 600, bytes: new Uint8Array(48 * 600) });
		assert.deepEqual(
			[...blank],
			[
				0x1b, 0x40, 0x1b, 0x61, 0, 0x1b, 0x4a, 255, 0x1b, 0x4a, 255, 0x1b, 0x4a, 90, 10, 10, 10
			].concat([0x1d, 0x56, 0x41, 0x10])
		);
		// Inter-line text gaps (e.g. 12 blank rows) must stay inside one GS v 0 band without ESC J splits.
		const interLineBytes = new Uint8Array(bytesPerRow * 40);
		interLineBytes.fill(0xff, 0, bytesPerRow * 10);
		interLineBytes.fill(0xff, bytesPerRow * 22, bytesPerRow * 32);
		const interLineEncoded = buildReceiptEscPos({ width: 384, height: 40, bytes: interLineBytes });
		assert.deepEqual(
			[...interLineEncoded.slice(5, 13)],
			[0x1d, 0x76, 0x30, 0, bytesPerRow, 0, 40, 0]
		);
		assert.deepEqual(
			interLineEncoded.slice(13, -7),
			interLineBytes,
			'short gaps stay in the raster'
		);
	}
	{
		// Kolom nama_toko boleh NULL di database; struk tidak boleh gagal atau berkepala kosong.
		const printedAt = new Date('2026-06-29T08:30:00.000Z');
		for (const missing of [null, undefined, '', '   ']) {
			const data = buildSampleReceipt(
				{ ...settings, nama_toko: missing as unknown as string },
				printedAt
			);
			assert.equal(data.storeName, 'Zatiaras Juice', `nama_toko ${JSON.stringify(missing)}`);
			assert.doesNotThrow(() => buildReceiptLayout(data));
		}
		assert.equal(
			buildSampleReceipt({ ...settings, nama_toko: '  Toko UAT ' }, printedAt).storeName,
			'Toko UAT'
		);
	}
	for (const value of [
		'a'.repeat(1000),
		'Alamat toko sangat panjang '.repeat(15),
		'\u00c9lodie Cafe\u0301 \u6d4b\u8bd5 '.repeat(10)
	]) {
		const lines = wrapReceiptText(value, 30, (s) => Array.from(s).length);
		assert.ok(lines.every((line) => Array.from(line).length <= 30));
		assert.equal(lines.join('').replaceAll(' ', ''), cleanReceiptText(value).replaceAll(' ', ''));
	}
	assert.equal(cleanReceiptText('Pelanggan\u001b@\u001dV\u0000'), 'Pelanggan@V');
	assert.throws(
		() => buildReceiptEscPos({ width: 385, height: 1, bytes: new Uint8Array(48) }),
		/Gambar struk tidak valid/
	);
	assert.throws(
		() => buildReceiptEscPos({ width: 384, height: 2, bytes: new Uint8Array(48) }),
		/Gambar struk tidak valid/
	);
	assert.throws(
		() => buildReceiptEscPos({ width: 384, height: 0, bytes: new Uint8Array() }),
		/Gambar struk tidak valid/
	);
	{
		const intent = await buildPrintIntentUrl(sale);
		assert.ok(intent.startsWith('intent://#Intent;scheme=print-intent;S.content='));
		const content = intent.split('S.content=')[1].split(';end')[0];
		const { ungzip } = await import('pako');
		assert.deepEqual(JSON.parse(new TextDecoder().decode(ungzip(Buffer.from(content, 'base64')))), [
			sale
		]);
	}
	assert.deepEqual(parsePrinterConfig({ method: 'intent', paperSize: '58mm' }), {
		method: 'intent',
		paperSize: '58mm',
		printMode: 'image',
		deviceName: ''
	});
	assert.equal(parsePrinterConfig({ printMode: 'text' }).printMode, 'text');
	assert.equal(parsePrinterConfig({ printMode: 'raw' }).printMode, 'image');

	// Printer-font receipt: ASCII only, fits the 32/48 columns, and carries the same amounts.
	assert.equal(toPrinterAscii('Café “Ñam” – 2×\u0007 测试'), 'Cafe "Nam" - 2x ??');
	assert.deepEqual(wrapColumns('  Catatan sangat panjang sekali', 12), [
		'  Catatan',
		'  sangat',
		'  panjang',
		'  sekali'
	]);
	assert.deepEqual(wrapColumns('ABCDEFGHIJKLMNOP', 6), ['ABCDEF', 'GHIJKL', 'MNOP']);
	{
		const data = buildSampleReceipt(
			{ nama_toko: 'Zatiaras Juice', alamat: 'Jalan Panjang '.repeat(6), ucapan: 'Terima kasih' },
			new Date('2026-10-25T02:30:00.000Z')
		);
		data.items[0].name = 'Jus Mangga Jumbo dengan nama sangat panjang sekali';
		data.items[0].details = 'Catatan\n<script>\u001b@</script> Café';
		for (const paperSize of ['58mm', '80mm'] as const) {
			// One normal-size space (12 dots) stays blank on each side, like the image layout's padding.
			const columns = paperSize === '80mm' ? 46 : 30;
			const blocks = buildReceiptTextBlocks(data, paperSize);
			const lines = blocks.flatMap((block) => (block.type === 'text' ? [block] : []));
			for (const line of lines) {
				assert.ok(line.text.length * line.scale <= columns, `${line.text} fits ${paperSize}`);
				assert.match(line.text, /^[\x20-\x7e]*$/);
			}
			const content = receiptTextContent(blocks).join('\n');
			for (const expected of [
				'NOMOR PESANAN',
				'007',
				'Rp39.000',
				'Rp50.000',
				'Rp11.000',
				'Rp4.000'
			])
				assert.ok(content.includes(expected), `${expected} on ${paperSize}`);
			assert.equal(lines.find((line) => line.text === '007')?.scale, 3);
			const width = logoRasterWidth(paperSize);
			const logo = { width, height: 96, bytes: new Uint8Array((width / 8) * 96) };
			const bytes = buildReceiptTextEscPos(blocks, logo);
			// Only the logo raster may carry bytes outside printable ASCII and the known commands.
			assert.ok(bytes.length < 4_000 + logo.bytes.length, `${bytes.length} bytes on ${paperSize}`);
			assert.deepEqual([...bytes.slice(-4)], [0x1d, 0x56, 0x41, 0x10]);
			// With every glyph dot inked, nothing may reach the outer 12 dots of the head.
			const solid = (code: number) => new Uint8Array(48).fill(code === 0x20 ? 0 : 0xff);
			const paper = rasterizeReceiptText(blocks, logo, paperSize, solid);
			const perRow = paper.width / 8;
			let edgeInk = 0;
			let contentInk = 0;
			for (let r = 0; r < paper.height; r++)
				for (let x = 0; x < paper.width; x++) {
					const inked = paper.bytes[r * perRow + (x >> 3)] & (0x80 >> (x & 7));
					if (!inked) continue;
					if (x < 12 || x >= paper.width - 12) edgeInk++;
					else contentInk++;
				}
			assert.equal(edgeInk, 0, `text touches the paper edge on ${paperSize}`);
			assert.ok(contentInk > 0);
		}
	}
	assert.throws(() => new EscPosBuilder().text('a\u001bb'), /karakter tidak dikenal/);
	assert.throws(() => new EscPosBuilder().scale(9), /Ukuran huruf/);
	assert.equal(parsePrinterConfig({ androidApp: 'rawbt' }).androidApp, 'rawbt');
	assert.equal(parsePrinterConfig({ androidApp: 'print-intent' }).androidApp, 'print-intent');
	assert.equal(parsePrinterConfig({ androidApp: 'unknown' }).androidApp, undefined);
}
