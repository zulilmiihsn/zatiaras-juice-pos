// @ts-check
const JSON_HEADERS = { 'Content-Type': 'application/json' };

/**
 * @typedef {{
 *   send(payload: string): void;
 *   close(code?: number, reason?: string): void;
 *   serializeAttachment?(value: unknown): void;
 *   deserializeAttachment?(): unknown;
 * }} RealtimeSocket
 *
 * @typedef {{
 *   get(key: string): Promise<unknown>;
 *   put(key: string, value: unknown): Promise<void>;
 *   delete?(key: string | string[]): Promise<boolean | number>;
 *   list?(options?: { prefix?: string }): Promise<Map<string, unknown>>;
 *   getAlarm?(): Promise<number | null>;
 *   setAlarm?(scheduledTime: number): Promise<void>;
 * }} RealtimeStorage
 *
 * @typedef {{
 *   acceptWebSocket(socket: RealtimeSocket): void;
 *   getWebSockets(): RealtimeSocket[];
 *   storage: RealtimeStorage;
 * }} RealtimeContext
 */

/**
 * @param {unknown} body
 * @param {ResponseInit & { headers?: HeadersInit }} init
 */
function jsonResponse(body, init = {}) {
	return new Response(JSON.stringify(body), {
		...init,
		headers: { ...JSON_HEADERS, ...(init.headers || {}) }
	});
}

/**
 * @param {RealtimeSocket} socket
 * @param {string} payload
 */
function safeSend(socket, payload) {
	try {
		socket.send(payload);
		return true;
	} catch {
		try {
			socket.close(1011, 'send failed');
		} catch {
			// Socket may already be disconnected; no further close recovery is possible.
			return false;
		}
		return false;
	}
}

/**
 * @param {unknown} value
 * @param {number} fallback
 */
function positiveNumber(value, fallback) {
	const number = Number(value);
	if (!Number.isFinite(number) || number <= 0) return fallback;
	return number;
}

/**
 * @param {unknown} value
 */
function rateIdentifier(value) {
	return String(value || '')
		.trim()
		.slice(0, 240);
}

export class RealtimeDurableObject {
	/**
	 * @param {RealtimeContext} ctx
	 * @param {Record<string, unknown>} env
	 */
	constructor(ctx, env) {
		this.ctx = ctx;
		this.env = env;
	}

	/**
	 * @param {Request} request
	 */
	async fetch(request) {
		const url = new URL(request.url);

		if (request.method === 'GET' && url.pathname.endsWith('/connect')) {
			if ((request.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') {
				return jsonResponse({ error: 'Expected WebSocket upgrade' }, { status: 426 });
			}

			const WebSocketPairConstructor =
				/** @type {new () => { 0: RealtimeSocket; 1: RealtimeSocket }} */ (
					/** @type {Record<string, unknown>} */ (globalThis).WebSocketPair
				);
			const pair = new WebSocketPairConstructor();
			const client = pair[0];
			const server = pair[1];
			this.ctx.acceptWebSocket(server);
			const sessionId = (request.headers.get('x-realtime-session-id') || '').trim() || undefined;
			const parsedExpiresAt = Number(request.headers.get('x-realtime-expires-at') || '');
			const expiresAt =
				Number.isFinite(parsedExpiresAt) && parsedExpiresAt > 0 ? parsedExpiresAt : undefined;
			server.serializeAttachment?.({
				connectedAt: new Date().toISOString(),
				...(sessionId ? { sessionId } : {}),
				...(expiresAt ? { expiresAt } : {})
			});

			return new Response(
				null,
				/** @type {ResponseInit & { webSocket: RealtimeSocket }} */ ({
					status: 101,
					webSocket: client
				})
			);
		}

		if (request.method === 'POST' && url.pathname.endsWith('/disconnect-session')) {
			const payload = await request.json().catch(() => null);
			const sessionId =
				payload && typeof payload === 'object' && typeof payload.sessionId === 'string'
					? payload.sessionId.trim()
					: '';
			if (!sessionId) {
				return jsonResponse({ error: 'sessionId required' }, { status: 400 });
			}
			let closed = 0;
			for (const socket of this.ctx.getWebSockets()) {
				const attachment =
					/** @type {{ sessionId?: unknown } | null | undefined} */ (
						socket.deserializeAttachment?.()
					) || null;
				if (attachment?.sessionId === sessionId) {
					try {
						socket.close(4001, 'session revoked');
					} catch {
						// Socket may already be closed; revocation loop must continue for peers.
					}
					closed += 1;
				}
			}
			return jsonResponse({ ok: true, closed });
		}

		if (request.method === 'POST' && url.pathname.endsWith('/publish')) {
			const payload = await request.json().catch(() => null);
			if (!payload || typeof payload !== 'object') {
				return jsonResponse({ error: 'Invalid realtime payload' }, { status: 400 });
			}

			const message = JSON.stringify(payload);
			const now = Date.now();
			let delivered = 0;
			for (const socket of this.ctx.getWebSockets()) {
				const attachment =
					/** @type {{ expiresAt?: unknown } | null | undefined} */ (
						socket.deserializeAttachment?.()
					) || null;
				if (
					attachment &&
					typeof attachment.expiresAt === 'number' &&
					attachment.expiresAt > 0 &&
					attachment.expiresAt <= now
				) {
					try {
						socket.close(4001, 'session expired');
					} catch {
						// Best-effort close on expired socket; never block delivery to active peers.
					}
					continue;
				}
				if (safeSend(socket, message)) delivered += 1;
			}

			return jsonResponse({ ok: true, delivered });
		}

		if (request.method === 'POST' && url.pathname.endsWith('/rate-limit')) {
			const payload = await request.json().catch(() => null);
			if (!payload || typeof payload !== 'object') {
				return jsonResponse({ error: 'Invalid rate-limit payload' }, { status: 400 });
			}

			const identifier = rateIdentifier(payload.identifier);
			if (!identifier) return jsonResponse({ error: 'identifier required' }, { status: 400 });

			if (payload.limit !== undefined) {
				const rawLimit = Number(payload.limit);
				if (!Number.isFinite(rawLimit) || rawLimit < 1) {
					return jsonResponse({ error: 'invalid limit' }, { status: 400 });
				}
			}
			const limit = Math.min(positiveNumber(payload.limit, 30), 1000);
			const windowMs = Math.min(positiveNumber(payload.windowMs, 60000), 60 * 60 * 1000);
			const now = Date.now();
			const storageKey = `rate:${identifier}`;

			/** @param {RealtimeStorage} tx */
			const updateRate = async (tx) => {
				const current =
					/** @type {{ count?: number; resetAt?: number } | null} */ (await tx.get(storageKey)) ||
					null;

				if (!current || Number(current.resetAt || 0) <= now) {
					const resetAt = now + windowMs;
					await tx.put(storageKey, { count: 1, resetAt });
					return { allowed: true, limit, count: 1, retryAfterSeconds: 0, resetAt };
				}

				const count = Number(current.count || 0);
				const resetAt = Number(current.resetAt || now + windowMs);
				if (count >= limit) {
					return {
						allowed: false,
						limit,
						count,
						retryAfterSeconds: Math.max(1, Math.ceil((resetAt - now) / 1000)),
						resetAt
					};
				}

				const nextCount = count + 1;
				await tx.put(storageKey, { count: nextCount, resetAt });
				return {
					allowed: true,
					limit,
					count: nextCount,
					retryAfterSeconds: 0,
					resetAt
				};
			};

			const result = await this.withRateStorage(updateRate);

			// Durable Object storage ignores KV expirationTtl; schedule alarm pruning for expired rate keys.
			if (typeof this.ctx.storage.setAlarm === 'function') {
				try {
					await this.withRateStorage((tx) => this.armRatePrune(tx, result.resetAt + 1000));
				} catch {
					// Alarm scheduling is best-effort cleanup and must not break rate-limit enforcement.
				}
			}

			return jsonResponse(result);
		}

		return jsonResponse({ error: 'Not found' }, { status: 404 });
	}

	/** @template T @param {(tx: RealtimeStorage) => Promise<T>} work */
	withRateStorage(work) {
		const storage = /** @type {RealtimeStorage & {
			transaction?: <T>(closure: (txn: RealtimeStorage) => Promise<T>) => Promise<T>;
		}} */ (this.ctx.storage);
		return storage.transaction ? storage.transaction(work) : work(storage);
	}

	/** @param {RealtimeStorage} storage @param {number} at */
	async armRatePrune(storage, at) {
		if (typeof storage.setAlarm !== 'function') return;
		const current = typeof storage.getAlarm === 'function' ? await storage.getAlarm() : null;
		if (current === null || at < current) await storage.setAlarm(at);
	}

	async alarm() {
		await this.withRateStorage((tx) => this.pruneRates(tx));
	}

	/** @param {RealtimeStorage} storage */
	async pruneRates(storage) {
		if (typeof storage.list !== 'function' || typeof storage.delete !== 'function') {
			return;
		}
		const now = Date.now();
		const entries = await storage.list({ prefix: 'rate:' });
		/** @type {string[]} */
		const expiredKeys = [];
		let nextExpiry = Number.POSITIVE_INFINITY;
		for (const [key, value] of entries.entries()) {
			const resetAt =
				value && typeof value === 'object'
					? Number(/** @type {{ resetAt?: unknown }} */ (value).resetAt || 0)
					: 0;
			if (!Number.isFinite(resetAt) || resetAt <= now) {
				expiredKeys.push(key);
			} else if (resetAt < nextExpiry) {
				nextExpiry = resetAt;
			}
		}
		for (let i = 0; i < expiredKeys.length; i += 128) {
			await storage.delete(expiredKeys.slice(i, i + 128));
		}
		if (Number.isFinite(nextExpiry)) await this.armRatePrune(storage, nextExpiry + 1000);
	}

	/**
	 * @param {RealtimeSocket} socket
	 * @param {unknown} message
	 */
	async webSocketMessage(socket, message) {
		if (message === 'ping') {
			safeSend(socket, 'pong');
		}
	}

	/**
	 * @param {RealtimeSocket} socket
	 * @param {number} code
	 */
	async webSocketClose(socket, code) {
		try {
			// Hibernating sockets need an explicit peer acknowledgement; reserved codes are not sendable.
			const closeCode =
				code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code) ? code : 1000;
			socket.close(closeCode, 'peer closed');
		} catch {
			// A transport error can close the socket before this best-effort acknowledgement.
			return;
		}
	}

	/**
	 * @param {RealtimeSocket} socket
	 */
	async webSocketError(socket) {
		try {
			socket.close(1011, 'websocket error');
		} catch {
			// Error callbacks may run after peer closure; cleanup must not throw again.
			return;
		}
	}
}
