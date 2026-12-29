/**
 * Unified Multi-Method Printer Engine (Thermal POS Exclusive)
 * Mendukung 4 jalur pencetakan kasir murni:
 * 1. Web Bluetooth (BLE 4.0/5.0) — ESC/POS Direct
 * 2. WebUSB (Kabel USB Printer POS) — ESC/POS Direct
 * 3. Android Intent (RawBT / iMin Helper App) — Gzip Base64
 * 4. Server Lokal (RawBT Print Server di Windows/PC) — ESC/POS via WebSocket
 */

import { browser } from '$app/environment';
import {
	buildRawBtIntentUrl,
	buildSampleReceipt,
	DEFAULT_RECEIPT_SETTINGS,
	launchIntent,
	printViaIntent
} from '$lib/utils/receiptPrint';
import { renderReceipt } from '$lib/utils/receiptRaster';
import type { ReceiptData } from '$lib/utils/receiptLayout';
import {
	DEFAULT_PRINTER_CONFIG,
	parsePrinterConfig,
	type PaperSize,
	type PrinterConfig,
	type PrinterMethod,
	type PrintMode
} from '$lib/utils/printerConfig';
import {
	connectBluetoothDevice,
	connectUsbDevice,
	disconnectBluetooth,
	disconnectUsb,
	isBluetoothConnected,
	isBluetoothSupported,
	isUsbConnected,
	isUsbSupported,
	sendActiveBluetooth,
	sendActiveUsb,
	sendToLocalServer
} from './printerHardwareTransports';

export type { PaperSize, PrinterConfig, PrinterMethod, PrintMode };
export type { AndroidPrinterApp } from '$lib/utils/printerConfig';
export { disconnectBluetooth, isBluetoothSupported, isUsbSupported };

let printing = false;

/** Baca konfigurasi printer dari localStorage */
export function getPrinterConfig(): PrinterConfig {
	if (!browser) return { ...DEFAULT_PRINTER_CONFIG };
	try {
		const raw = localStorage.getItem('pos_printer_config');
		if (raw) return parsePrinterConfig(JSON.parse(raw));
	} catch {
		// fallback
	}
	return { ...DEFAULT_PRINTER_CONFIG };
}

/** Simpan konfigurasi printer ke localStorage */
export function savePrinterConfig(config: Partial<PrinterConfig>): PrinterConfig {
	const current = getPrinterConfig();
	const updated = parsePrinterConfig({ ...current, ...config });
	if (browser) {
		try {
			localStorage.setItem('pos_printer_config', JSON.stringify(updated));
		} catch {
			throw new Error(
				'Pengaturan printer tidak dapat disimpan. Izinkan penyimpanan situs lalu coba lagi.'
			);
		}
	}
	return updated;
}

/**
 * Nama perangkat yang diingat hanya kenyamanan. Penyimpanan situs yang diblokir tidak boleh
 * menggagalkan koneksi atau cetak; halaman Pengaturan Printer tetap melaporkannya lewat
 * savePrinterConfig langsung.
 */
function rememberPrinter(deviceName: string, method: 'bluetooth' | 'usb'): void {
	try {
		savePrinterConfig({ deviceName, method });
	} catch {
		// Koneksi yang baru dibuat tetap dipakai pada sesi ini.
	}
}

/** Hubungkan ke Printer Thermal Bluetooth (BLE) */
export async function connectBluetoothPrinter(): Promise<{ name: string }> {
	const connected = await connectBluetoothDevice();
	rememberPrinter(connected.name, 'bluetooth');
	return connected;
}

/** Hubungkan ke Printer Thermal USB */
export async function connectUsbPrinter(): Promise<{ name: string }> {
	const connected = await connectUsbDevice();
	rememberPrinter(connected.name, 'usb');
	return connected;
}

type ReceiptSource = ReceiptData | (() => Promise<ReceiptData>);

interface UnifiedPrintPayload {
	receiptData: ReceiptSource;
}

/**
 * Router Utama Cetak Struk
 * Otomatis menggunakan salah satu dari 4 metode yang dipilih user di Pengaturan Printer.
 */
export async function printReceiptUnified(payload: UnifiedPrintPayload): Promise<void> {
	await executePrint(payload.receiptData, getPrinterConfig());
}

async function executePrint(data: ReceiptSource, config: PrinterConfig): Promise<void> {
	if (!browser) throw new Error('Cetak struk hanya tersedia di browser.');
	if (printing) throw new Error('Pencetakan masih berlangsung. Tunggu sampai pengiriman selesai.');
	printing = true;
	try {
		// Device selection must start within the click's user activation, before rasterization awaits.
		if (config.method === 'bluetooth' && !isBluetoothConnected()) await connectBluetoothPrinter();
		if (config.method === 'usb' && !isUsbConnected()) await connectUsbPrinter();
		if (config.method === 'intent' && !/Android/i.test(navigator.userAgent))
			throw new Error(
				'Metode Aplikasi Android membutuhkan perangkat Android dan aplikasi helper. Pilih USB atau Server Lokal untuk komputer.'
			);
		// The HTML print-intent helper prints a picture, so it never takes the printer-font mode.
		const htmlOnly = config.method === 'intent' && config.androidApp !== 'rawbt';
		const rendered = await renderReceipt(
			typeof data === 'function' ? await data() : data,
			config.paperSize,
			htmlOnly ? 'image' : config.printMode
		);
		const bytes = rendered.escpos;
		switch (config.method) {
			case 'bluetooth':
				await sendActiveBluetooth(bytes);
				break;
			case 'usb':
				await sendActiveUsb(bytes);
				break;
			case 'server':
				await sendToLocalServer(buildRawBtIntentUrl(bytes));
				break;
			case 'intent':
				if (config.androidApp === 'rawbt') {
					const intent = buildRawBtIntentUrl(bytes);
					if (intent.length > 400_000)
						throw new Error(
							'Struk terlalu panjang untuk RawBT Android. Gunakan USB atau Bluetooth langsung.'
						);
					launchIntent(intent);
				} else {
					await printViaIntent(rendered.html);
				}
				break;
		}
	} catch (error) {
		if (config.method === 'bluetooth') disconnectBluetooth();
		if (config.method === 'usb') await disconnectUsb();
		throw error;
	} finally {
		printing = false;
	}
}

/** Jalankan Tes Cetak Struk Uji Coba */
export async function testPrintUnified(
	method: PrinterMethod,
	paperSize: PaperSize,
	data: ReceiptData = buildSampleReceipt(DEFAULT_RECEIPT_SETTINGS),
	androidApp: PrinterConfig['androidApp'] = getPrinterConfig().androidApp,
	printMode: PrintMode = getPrinterConfig().printMode
): Promise<void> {
	await executePrint(data, { ...getPrinterConfig(), method, paperSize, androidApp, printMode });
}
