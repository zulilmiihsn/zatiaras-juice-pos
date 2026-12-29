import tls from 'node:tls';
import net from 'node:net';
import { randomBytes } from 'node:crypto';

export class RawWebSocket {
	constructor(socket) {
		this.socket = socket;
		this.listeners = new Map();
		this.buffer = Buffer.alloc(0);
		socket.on('data', (chunk) => this.onData(chunk));
		socket.on('close', () => this.emit('close', { code: 1006 }));
		socket.on('error', (error) => this.emit('error', error));
	}

	addEventListener(type, callback) {
		const callbacks = this.listeners.get(type) ?? new Set();
		callbacks.add(callback);
		this.listeners.set(type, callbacks);
	}

	removeEventListener(type, callback) {
		this.listeners.get(type)?.delete(callback);
	}

	emit(type, event) {
		for (const callback of this.listeners.get(type) ?? []) callback(event);
	}

	onData(chunk) {
		this.buffer = Buffer.concat([this.buffer, chunk]);
		while (this.buffer.length >= 2) {
			const first = this.buffer[0];
			const second = this.buffer[1];
			const opcode = first & 0x0f;
			let length = second & 0x7f;
			let offset = 2;
			if (length === 126) {
				if (this.buffer.length < 4) return;
				length = this.buffer.readUInt16BE(2);
				offset = 4;
			} else if (length === 127) {
				if (this.buffer.length < 10) return;
				const largeLength = this.buffer.readBigUInt64BE(2);
				if (largeLength > BigInt(Number.MAX_SAFE_INTEGER))
					throw new Error('Frame realtime terlalu besar');
				length = Number(largeLength);
				offset = 10;
			}
			if (this.buffer.length < offset + length) return;
			const payload = this.buffer.subarray(offset, offset + length);
			this.buffer = this.buffer.subarray(offset + length);
			if (opcode === 1) this.emit('message', { data: payload.toString('utf8') });
			if (opcode === 8) {
				this.close();
				return;
			}
		}
	}

	close() {
		this.socket.end();
	}
}

export function openRawSocket({ baseUrl, branch, cookie, label }) {
	const wsUrl = new URL(
		`${baseUrl.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:')}/api/realtime?branch=${encodeURIComponent(branch)}`
	);
	return new Promise((resolveSocket, reject) => {
		const port = Number(wsUrl.port || (wsUrl.protocol === 'wss:' ? 443 : 80));
		const socket =
			wsUrl.protocol === 'wss:'
				? tls.connect({ host: wsUrl.hostname, port, servername: wsUrl.hostname })
				: net.connect({ host: wsUrl.hostname, port });
		const timer = setTimeout(() => reject(new Error(`${label} realtime open timeout`)), 10000);
		const chunks = [];
		socket.once('connect', () => {
			const key = randomBytes(16).toString('base64');
			socket.write(
				[
					`GET ${wsUrl.pathname}${wsUrl.search} HTTP/1.1`,
					`Host: ${wsUrl.host}`,
					'Upgrade: websocket',
					'Connection: Upgrade',
					`Sec-WebSocket-Key: ${key}`,
					'Sec-WebSocket-Version: 13',
					`Cookie: ${cookie}`,
					'\r\n'
				].join('\r\n')
			);
		});
		function onHandshakeData(chunk) {
			chunks.push(chunk);
			const buffer = Buffer.concat(chunks);
			const marker = buffer.indexOf('\r\n\r\n');
			if (marker === -1) return;
			socket.off('data', onHandshakeData);
			const header = buffer.subarray(0, marker).toString('utf8');
			const rest = buffer.subarray(marker + 4);
			if (!header.startsWith('HTTP/1.1 101')) {
				clearTimeout(timer);
				socket.end();
				reject(new Error(`${label} realtime ditolak`));
				return;
			}
			clearTimeout(timer);
			const raw = new RawWebSocket(socket);
			if (rest.length) raw.onData(rest);
			resolveSocket(raw);
		}
		socket.on('data', onHandshakeData);
		socket.once('error', (error) => {
			clearTimeout(timer);
			reject(error);
		});
	});
}

export class RealtimeCollector {
	constructor(socket, label) {
		this.socket = socket;
		this.label = label;
		this.messages = [];
		this.waiters = new Set();
		this.onMessage = (event) => {
			if (event.data === 'pong') return;
			let message;
			try {
				message = JSON.parse(String(event.data));
			} catch {
				return;
			}
			this.messages.push(message);
			for (const wake of this.waiters) wake();
		};
		socket.addEventListener('message', this.onMessage);
	}

	async waitFor(predicate, timeoutMs = 10000) {
		const existing = this.messages.find(predicate);
		if (existing) return existing;
		return new Promise((resolveWait, reject) => {
			const timer = setTimeout(() => {
				this.waiters.delete(check);
				reject(new Error(`${this.label} realtime exact-event timeout`));
			}, timeoutMs);
			const check = () => {
				const match = this.messages.find(predicate);
				if (!match) return;
				clearTimeout(timer);
				this.waiters.delete(check);
				resolveWait(match);
			};
			this.waiters.add(check);
		});
	}

	close() {
		this.socket.removeEventListener('message', this.onMessage);
		this.socket.close();
	}
}

export function exactRealtimePredicate({ branch, transactionId, bukuKasId }) {
	return (message) =>
		message?.branch_id === branch &&
		message?.action === 'insert' &&
		((message?.table === 'transaksi_kasir' && message?.transaction_id === transactionId) ||
			(message?.table === 'buku_kas' &&
				(message?.transaction_id === transactionId || String(message?.id) === String(bukuKasId))));
}
