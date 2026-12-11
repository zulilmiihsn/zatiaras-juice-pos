import { KIOSK_MAX_LINES, KIOSK_MAX_QUANTITY, KIOSK_MAX_ADD_ONS } from '$lib/utils/kioskSaleInput';
import {
	closeCoordinatedShift,
	openCoordinatedShift,
	readCoordinatedShift
} from './coordinatedShift';
import type { DurableObjectStorage, SqlStorage } from '@cloudflare/workers-types';
import { branchContext, getD1Database, normalizeBranch } from '../branchResolver';
import { isPosCatalogSnapshot } from '$lib/types/posCatalog';
import { recordCoordinatedSale, replayCoordinatedDeviceSale } from '../checkout/coordinatedSale';
import { CheckoutDomainError, normalizePaymentMethod } from '../checkout/utils';
import {
	KIOSK_CATALOG_KEY,
	readKioskCatalog,
	publishKioskCatalog,
	refreshKioskCatalogIfDue
} from './kioskCatalog';
import { authorizeKioskShift, KIOSK_SHIFT_PIN, resetProtectedKioskShiftPin } from './kioskShiftPin';
import { buildKioskCatalog } from './prepareKioskCatalog';
import { initializeKioskPilot } from './activateKioskPilot';
import { kioskPilotEnvironment } from './kioskLoginPolicy';
import { rollbackKioskPilot } from './rollbackKioskPilot';
import { initializeKioskShift } from './initializeKioskShift';
import { readKioskInventorySeed } from './kioskInventory';
import { readKioskOrderHandoff, seedKioskOrderHandoff } from './kioskOrderHandoff';
import { drainKioskProjection } from './kioskD1Projection';
import { armKioskProjection, readKioskProjectionStatus } from './kioskProjectionQueue';
import {
	KIOSK_ARCHIVE_JOB,
	OWNER_ARCHIVE_JOB,
	clearTerminalArchiveJob,
	reserveArchiveJob
} from './kioskArchiveGuard';
import { isD1DailyLimit } from '../d1DailyLimit';
import { DomainError } from '../domainError';
import { isPemilikRole } from '$lib/utils/roles';
import { manageKioskStockPolicy, OWNER_KIOSK_STOCK_POLICY } from './kioskStockPolicy';
import { OWNER_KIOSK_STOCK_RECONCILIATION } from './kioskStockReconciliationClient';
import { OWNER_KIOSK_PURCHASE, recordKioskPurchase } from './kioskPurchase';
import { OWNER_KIOSK_CATALOG, recordKioskCatalogCommand } from './kioskCatalogCommand';
import { handleKioskWebOrder, KIOSK_WEB_ORDER } from './kioskWebOrder';
import {
	queueKioskStockReconciliation,
	kioskStockReconciliationResult
} from './kioskStockReconciliation';
import { CoordinatedCashierAuth } from './coordinatedCashierAuth';
import { RealtimeDurableObject as RealtimeHub } from '../realtimeDurableObject.js';

/** The worker's public fetch does not forward these operations; only server bindings have access. */
export class RealtimeDurableObject extends RealtimeHub {
	constructor(
		private state: ConstructorParameters<typeof RealtimeHub>[0] & {
			storage: Pick<DurableObjectStorage, 'get' | 'transaction'> & { sql: SqlStorage };
		},
		env: Record<string, unknown>
	) {
		super(state, env);
	}
	private projectionAlarmAt(now: number) {
		return this.env.BRANCH_ACCOUNT_MODE === 'backend' ? now + 5000 : undefined;
	}

	async alarm() {
		if (this.env.BRANCH_ACCOUNT_MODE !== 'backend') return;
		const branch = branchContext(normalizeBranch(this.env.BRANCH_ACCOUNT_IDENTITY));
		if (!kioskPilotEnvironment(this.env, branch)) return;
		const shouldDrain = await this.state.storage.transaction(async (tx) => {
			if (
				(await tx.get('shift:active')) === undefined ||
				(await tx.get('shift:open-policy')) === 'rolled-back'
			)
				return false;
			// Reserve a durable retry before touching D1; retries must survive restarts and quota outages.
			await armKioskProjection(tx, Date.now() + 60000);
			return true;
		});
		if (!shouldDrain) return;
		try {
			await this.drainProjection(branch);
		} catch (cause) {
			console.warn({
				event: 'kiosk_projection_deferred',
				branch,
				reason: isD1DailyLimit(cause) ? 'd1_daily_limit' : 'projection_failed'
			});
			return;
		}
		await this.state.storage.transaction(async (tx) => {
			const status = await readKioskProjectionStatus(tx);
			// Keep refreshing prices off-shift, but avoid one alarm per minute when the outbox is empty.
			if (status.pending === 0) await tx.setAlarm(Date.now() + 60 * 60000);
		});
	}

	private activeProjection?: Promise<void>;

	private drainProjection(branch: ReturnType<typeof branchContext>) {
		// Alarm, cron and owner finalization must not project the same event concurrently.
		return (this.activeProjection ??= this.runProjection(branch).finally(() => {
			this.activeProjection = undefined;
		}));
	}

	private async runProjection(branch: ReturnType<typeof branchContext>) {
		if (kioskPilotEnvironment(this.env, branch)) {
			try {
				await refreshKioskCatalogIfDue(this.state.storage, branch, Date.now(), () =>
					buildKioskCatalog({ env: this.env }, branch)
				);
			} catch {
				// Keep the last valid snapshot and continue draining independently.
				console.warn('[kiosk-catalog] Penyegaran tertunda', branch);
			}
		}
		await drainKioskProjection(this.state.storage, { env: this.env }, branch);
	}

	private async changeShift(
		action: 'open' | 'close',
		actorId: string,
		body: { id?: unknown; openingCash?: unknown; pin?: unknown; branch?: unknown },
		options: { bypassPin?: boolean } = {}
	) {
		const { id, openingCash } = body;
		if (typeof id !== 'string' || !/^[\w-]{1,128}$/.test(id)) return { status: 'invalid' } as const;
		if (
			action === 'open' &&
			(typeof openingCash !== 'number' || !Number.isSafeInteger(openingCash) || openingCash < 0)
		)
			return { status: 'invalid' } as const;
		const now = Date.now();
		const bypassPin = options.bypassPin === true;
		const grant = bypassPin
			? 'trusted-bypass'
			: await authorizeKioskShift(this.state.storage, body.pin, now);
		if (!grant) {
			const status =
				(await this.state.storage.get('shift:active')) === undefined
					? 'uninitialized'
					: 'policy-blocked';
			return { status };
		}
		if (action === 'open') {
			const held = await this.state.storage.get<string>(KIOSK_ARCHIVE_JOB);
			if (held) {
				const branch = branchContext(normalizeBranch(body.branch));
				await clearTerminalArchiveJob(
					this.state.storage,
					getD1Database(this.env, branch),
					branch,
					held
				);
			}
		}
		return this.state.storage.transaction(async (tx) => {
			if ((await tx.get('shift:active')) === undefined) return { status: 'uninitialized' } as const;
			const policy = await tx.get('shift:open-policy');
			if (bypassPin) {
				if (policy !== 'unlocked' && policy !== 'pin') return { status: 'policy-blocked' } as const;
			} else {
				const currentGrant =
					policy === 'unlocked'
						? 'unlocked'
						: policy === 'pin'
							? await tx.get(KIOSK_SHIFT_PIN)
							: null;
				if (grant !== currentGrant) return { status: 'policy-blocked' } as const;
			}
			const alarmAt = this.projectionAlarmAt(now);
			if (action === 'close') return closeCoordinatedShift(tx, id, actorId, now, alarmAt);
			if (typeof openingCash !== 'number') return { status: 'invalid' } as const;
			return openCoordinatedShift(tx, { id, openingCash, userId: actorId, openedAt: now }, alarmAt);
		});
	}

	override async fetch(request: Request) {
		const url = new URL(request.url);
		if (url.origin !== 'https://cashier.internal') return super.fetch(request);
		if (request.method !== 'POST') return new Response(null, { status: 405 });
		const body = await request.json().catch(() => null);
		if (!body || typeof body !== 'object') return new Response(null, { status: 400 });
		const switchPath = /^\/projection\/(activate|rollback)-(staging|production)$/.exec(
			url.pathname
		);
		if (switchPath) {
			const branch = branchContext(normalizeBranch(body.branch));
			const target = switchPath[2] === 'staging' ? 'staging' : 'production';
			if (kioskPilotEnvironment(this.env, branch) !== target)
				return Response.json({ ok: false }, { status: 404 });
			const result =
				switchPath[1] === 'rollback'
					? await rollbackKioskPilot(this.env, this.state.storage, branch)
					: await initializeKioskPilot(this.env, this.state.storage, branch, Date.now(), target);
			if (switchPath[1] === 'activate' && this.env.BRANCH_ACCOUNT_MODE === 'backend')
				await this.state.storage.transaction((tx) =>
					armKioskProjection(tx, Date.now() + 60 * 60000)
				);
			return Response.json({ ok: true, ...result }, { headers: { 'cache-control': 'no-store' } });
		}
		if (url.pathname === '/projection/prepare-numbering') {
			const branch = branchContext(normalizeBranch(body.branch));
			const seed = await readKioskOrderHandoff(getD1Database(this.env, branch), branch, Date.now());
			const inventory = await readKioskInventorySeed(getD1Database(this.env, branch), branch);
			const handoff = await seedKioskOrderHandoff(this.state.storage, seed, inventory);
			return Response.json({ ok: true, handoff }, { headers: { 'cache-control': 'no-store' } });
		}
		if (url.pathname === '/projection/initialize') {
			const branch = branchContext(normalizeBranch(body.branch));
			const configured = this.env.KIOSK_PROJECTION_BRANCHES;
			if (
				typeof configured !== 'string' ||
				!configured
					.split(',')
					.map((value) => value.trim())
					.includes(branch)
			)
				return Response.json({ ok: false }, { status: 403 });
			const result = await initializeKioskShift(
				getD1Database(this.env, branch),
				this.state.storage,
				branch,
				Date.now()
			);
			return Response.json({ ok: true, ...result }, { headers: { 'cache-control': 'no-store' } });
		}
		if (url.pathname === '/projection/status') {
			const branch = branchContext(normalizeBranch(body.branch));
			if (
				!kioskPilotEnvironment(this.env, branch) ||
				(this.env.BRANCH_ACCOUNT_MODE === 'backend' && this.env.BRANCH_ACCOUNT_IDENTITY !== branch)
			)
				return Response.json({ ok: false }, { status: 404 });
			const status = await this.state.storage.transaction(readKioskProjectionStatus);
			return Response.json(status, { headers: { 'cache-control': 'no-store' } });
		}
		if (url.pathname === '/projection/drain') {
			const branch = branchContext(normalizeBranch(body.branch));
			await this.drainProjection(branch);
			return Response.json({ ok: true }, { headers: { 'cache-control': 'no-store' } });
		}
		if (url.pathname === KIOSK_WEB_ORDER) {
			const branch = branchContext(normalizeBranch(body.branch));
			if (
				!kioskPilotEnvironment(this.env, branch) ||
				(this.env.BRANCH_ACCOUNT_MODE === 'backend' && this.env.BRANCH_ACCOUNT_IDENTITY !== branch)
			)
				return new Response(null, { status: 404 });
			try {
				const now = Date.now();
				return Response.json(
					await handleKioskWebOrder(
						this.state.storage,
						{ env: this.env },
						branch,
						body.input,
						now,
						this.projectionAlarmAt(now)
					)
				);
			} catch (cause) {
				if (cause instanceof DomainError)
					return Response.json({ message: cause.message }, { status: cause.status });
				return Response.json(
					{ message: 'Status pesanan web belum terkonfirmasi.' },
					{ status: 503 }
				);
			}
		}
		if (url.pathname === '/device/refresh-pilot-catalog') {
			const branch = branchContext(normalizeBranch(body.branch));
			if (!kioskPilotEnvironment(this.env, branch))
				return Response.json({ ok: false }, { status: 404 });
			const catalog = await buildKioskCatalog({ env: this.env }, branch);
			const result = await publishKioskCatalog(this.state.storage, branch, catalog, Date.now());
			return Response.json(result, {
				status: result.ok ? 200 : 409,
				headers: { 'cache-control': 'no-store' }
			});
		}
		if (url.pathname === '/device/catalog') {
			const branch = normalizeBranch(body.branch);
			if (kioskPilotEnvironment(this.env, branch))
				return Response.json({ ok: false }, { status: 409 });
			const outcome = await publishKioskCatalog(
				this.state.storage,
				branch,
				body.catalog,
				Date.now()
			);
			return Response.json(outcome, {
				status: outcome.ok ? 200 : 401,
				headers: { 'cache-control': 'no-store' }
			});
		}
		if (
			url.pathname === OWNER_ARCHIVE_JOB ||
			url.pathname === OWNER_KIOSK_STOCK_POLICY ||
			url.pathname === OWNER_KIOSK_STOCK_RECONCILIATION ||
			url.pathname === OWNER_KIOSK_PURCHASE ||
			url.pathname === OWNER_KIOSK_CATALOG
		) {
			const branch = branchContext(normalizeBranch(body.branch));
			if (
				!kioskPilotEnvironment(this.env, branch) ||
				(this.env.BRANCH_ACCOUNT_MODE === 'backend' && this.env.BRANCH_ACCOUNT_IDENTITY !== branch)
			)
				return new Response(null, { status: 404 });

			// The branch-scoped owner route constructs this input; no browser credentials reach the binding.
			const input = body.input;
			if (url.pathname === OWNER_ARCHIVE_JOB) {
				if (
					typeof input?.id !== 'string' ||
					!/^[a-f0-9-]{36}$/.test(input.id) ||
					(input.action !== 'reserve' && input.action !== 'release')
				)
					return new Response(null, { status: 400 });
				const db = getD1Database(this.env, branch);
				try {
					if (input.action === 'reserve')
						await reserveArchiveJob(this.state.storage, db, branch, input.id);
					else await clearTerminalArchiveJob(this.state.storage, db, branch, input.id);
					return Response.json({ ok: true });
				} catch (cause) {
					if (cause instanceof DomainError)
						return Response.json({ message: cause.message }, { status: cause.status });
					return Response.json({ message: 'Status arsip belum dapat diperiksa.' }, { status: 503 });
				}
			}
			if (url.pathname === OWNER_KIOSK_CATALOG) {
				try {
					const now = Date.now();
					const { sequence } = await recordKioskCatalogCommand(
						this.state.storage,
						input,
						new Date(now).toISOString(),
						this.projectionAlarmAt(now)
					);
					try {
						await this.drainProjection(branch);
					} catch {
						// Catalog change is durable in DO outbox; alarm retries ordered D1 projection.
					}
					const ack = (await this.state.storage.get<number>('projection:ack')) ?? 0;
					return Response.json(
						{ ok: true, pending_sync: sequence > ack },
						{ headers: { 'cache-control': 'no-store' } }
					);
				} catch (cause) {
					if (cause instanceof DomainError)
						return Response.json({ message: cause.message }, { status: cause.status });
					return Response.json(
						{ message: 'Perubahan katalog belum terkonfirmasi. Coba lagi sebentar.' },
						{ status: 503 }
					);
				}
			}
			if (url.pathname === OWNER_KIOSK_PURCHASE) {
				if (
					!input ||
					!input.purchase ||
					typeof input.purchase !== 'object' ||
					Array.isArray(input.purchase) ||
					!isPemilikRole(input.actor?.role) ||
					typeof input.actor.userId !== 'string' ||
					!input.actor.userId ||
					input.actor.userId.length > 128 ||
					typeof input.actor.username !== 'string' ||
					input.actor.username.length > 128
				)
					return new Response(null, { status: 400 });
				try {
					const { receipt, sequence } = await recordKioskPurchase(
						this.state.storage,
						getD1Database(this.env, branch),
						branch,
						input.actor,
						input.purchase,
						this.projectionAlarmAt(Date.now())
					);
					if (sequence !== undefined) {
						try {
							await this.drainProjection(branch);
						} catch {
							// The stock movement is durable; the alarm will retry the ordered D1 batch.
						}
					}
					const ack = (await this.state.storage.get<number>('projection:ack')) ?? 0;
					return Response.json(
						{
							...receipt,
							pending_sync: sequence !== undefined && sequence > ack
						},
						{ headers: { 'cache-control': 'no-store' } }
					);
				} catch (cause) {
					if (cause instanceof DomainError)
						return Response.json({ message: cause.message }, { status: cause.status });
					return Response.json(
						{
							message: 'Hasil kulakan belum terkonfirmasi. Ulangi permintaan yang sama.'
						},
						{ status: 503 }
					);
				}
			}
			if (url.pathname === OWNER_KIOSK_STOCK_RECONCILIATION) {
				if (
					!input ||
					typeof input.jobId !== 'string' ||
					!/^[\w-]{1,128}$/.test(input.jobId) ||
					!Number.isSafeInteger(input.expectedPolicyRevision) ||
					input.expectedPolicyRevision < 1 ||
					!isPemilikRole(input.actor?.role) ||
					typeof input.actor.userId !== 'string' ||
					input.actor.userId.length === 0 ||
					input.actor.userId.length > 128 ||
					typeof input.now !== 'string' ||
					!Number.isFinite(Date.parse(input.now))
				)
					return new Response(null, { status: 400 });
				const db = getD1Database(this.env, branch);
				try {
					await queueKioskStockReconciliation(
						this.state.storage,
						db,
						branch,
						input,
						this.projectionAlarmAt(Date.now())
					);
					await this.drainProjection(branch);
					return Response.json(
						await kioskStockReconciliationResult(this.state.storage, db, branch, input),
						{
							headers: { 'cache-control': 'no-store' }
						}
					);
				} catch (cause) {
					if (cause instanceof DomainError)
						return Response.json({ message: cause.message }, { status: cause.status });
					return Response.json(
						{
							message:
								'Hasil rekonsiliasi belum terkonfirmasi. Muat ulang status sebelum mencoba lagi.'
						},
						{ status: 503 }
					);
				}
			}
			if (
				input !== undefined &&
				(!input ||
					!Number.isSafeInteger(input.expectedRevision) ||
					input.expectedRevision < 0 ||
					(input.mode !== 'tracked' && input.mode !== 'ignored') ||
					!isPemilikRole(input.actor?.role) ||
					typeof input.actor?.userId !== 'string' ||
					input.actor.userId.length === 0 ||
					input.actor.userId.length > 128 ||
					typeof input.now !== 'string' ||
					!Number.isFinite(Date.parse(input.now)))
			)
				return new Response(null, { status: 400 });

			try {
				const result = await manageKioskStockPolicy(
					this.state.storage,
					getD1Database(this.env, branch),
					branch,
					input,
					this.projectionAlarmAt(Date.now())
				);
				return Response.json(result, { headers: { 'cache-control': 'no-store' } });
			} catch (cause) {
				if (cause instanceof DomainError)
					return Response.json({ message: cause.message }, { status: cause.status });
				throw cause;
			}
		}
		const ownerShift = /^\/owner\/shift-(status|open|close|pin-reset)$/.exec(url.pathname);
		if (ownerShift) {
			const branch = branchContext(normalizeBranch(body.branch));
			if (
				!kioskPilotEnvironment(this.env, branch) ||
				(this.env.BRANCH_ACCOUNT_MODE === 'backend' && this.env.BRANCH_ACCOUNT_IDENTITY !== branch)
			)
				return new Response(null, { status: 404 });
			if (ownerShift[1] === 'status') {
				const details = await this.state.storage.transaction(async (tx) => ({
					shift: await readCoordinatedShift(tx),
					// Pemilik sudah terautentikasi lewat sesi pemilik; tidak perlu PIN toko lagi.
					pinRequired: false
				}));
				return Response.json(details, { headers: { 'Cache-Control': 'no-store' } });
			}
			// The authenticated owner route supplies the actor; browser bodies never reach this binding directly.
			if (typeof body.actorId !== 'string' || !body.actorId || body.actorId.length > 128)
				return new Response(null, { status: 400 });
			if (ownerShift[1] === 'pin-reset') {
				const outcome = await resetProtectedKioskShiftPin(this.state.storage, body.newPin);
				return Response.json(outcome, { headers: { 'Cache-Control': 'no-store' } });
			}
			const outcome = await this.changeShift(
				ownerShift[1] === 'open' ? 'open' : 'close',
				body.actorId,
				body,
				{ bypassPin: true }
			);
			return Response.json(
				{ status: outcome.status },
				{
					status: outcome.status === 'invalid' ? 400 : 200,
					headers: { 'Cache-Control': 'no-store' }
				}
			);
		}
		const auth = new CoordinatedCashierAuth(this.state.storage.sql);
		let result;
		switch (url.pathname) {
			case '/device/sale': {
				const identity = await auth.session(body.token, body.sid);
				if (
					!identity.ok ||
					!('userId' in identity) ||
					(body.expectedUserId !== undefined && body.expectedUserId !== identity.userId)
				) {
					result = { ok: false };
					break;
				}
				const branch = branchContext(normalizeBranch(body.branch));
				const now = Date.now();
				try {
					const selection: unknown[] = Array.isArray(body.lines) ? body.lines : [body];
					if (!selection.length || selection.length > KIOSK_MAX_LINES)
						throw new CheckoutDomainError(400, 'Jumlah baris pesanan tidak valid');
					const replay = await replayCoordinatedDeviceSale(
						this.state.storage,
						identity.userId,
						body,
						selection
					);
					if (replay) {
						result = { ok: true, ...replay };
						break;
					}
					const snapshot = await this.state.storage.get(KIOSK_CATALOG_KEY);
					const products = readKioskCatalog(snapshot, branch, now);
					let total = 0;
					const items = selection.map((raw) => {
						const line = raw as {
							productId?: unknown;
							qty?: unknown;
							unitPrice?: unknown;
							portion?: unknown;
							addOnIds?: unknown;
							gula?: unknown;
							es?: unknown;
							catatan?: unknown;
						} | null;
						const product = products?.find((p) => p.id === line?.productId);
						if (
							!product ||
							typeof line?.qty !== 'number' ||
							!Number.isInteger(line.qty) ||
							line.qty < 1 ||
							line.qty > KIOSK_MAX_QUANTITY
						)
							throw new CheckoutDomainError(409, 'Produk atau harga kios belum tersedia.');
						const portion = line.portion ?? 'reguler';
						const ids = line.addOnIds ?? [];
						if (
							(portion !== 'reguler' && portion !== 'jumbo') ||
							!Array.isArray(ids) ||
							ids.length > KIOSK_MAX_ADD_ONS ||
							new Set(ids).size !== ids.length
						)
							throw new CheckoutDomainError(400, 'Pilihan produk tidak valid');
						const base = portion === 'jumbo' ? product.hargaJumbo : product.harga;
						const extras = ids.map((id) => product.addOns.find((addOn) => addOn.id === id));
						if (base === null || extras.some((extra) => !extra))
							throw new CheckoutDomainError(
								409,
								'Porsi atau tambahan tidak tersedia untuk produk ini'
							);
						const selected = extras.filter((extra) => extra !== undefined);
						const price = base + selected.reduce((sum, extra) => sum + extra.harga, 0);
						if (line.unitPrice !== price)
							throw new CheckoutDomainError(
								409,
								'Harga berubah. Periksa menu dan nominal sebelum menerima pembayaran.'
							);
						total += price * line.qty;
						return {
							product_id: product.id,
							porsi: portion,
							add_on_ids: selected.map((extra) => extra.id),
							add_on_price_tokens: selected.map((extra) => extra.price_token),
							jumlah: line.qty,
							product_price_token: product.price_token,
							gula: line.gula,
							es: line.es,
							catatan: line.catatan
						};
					});
					const payment = normalizePaymentMethod(body.payment);
					const cash = payment === 'non-tunai' ? total : body.cash;
					result = {
						ok: true,
						...(await recordCoordinatedSale(
							this.state.storage,
							{ env: this.env },
							branch,
							identity.userId,
							{
								id: body.id,
								shiftId: body.shiftId,
								payment,
								cash,
								customerName: body.customerName,
								items
							},
							now,
							isPosCatalogSnapshot(snapshot) ? snapshot.stock_policy?.epoch_token : undefined,
							this.projectionAlarmAt(now)
						))
					};
				} catch (error) {
					if (!(error instanceof CheckoutDomainError)) throw error;
					result = { ok: true, status: 'rejected', message: error.message };
				}
				break;
			}
			case '/device/shift-close':
			case '/device/shift-open': {
				const identity = await auth.session(body.token, body.sid);
				if (
					!identity.ok ||
					!('userId' in identity) ||
					(body.expectedUserId !== undefined && body.expectedUserId !== identity.userId)
				) {
					result = { ok: false };
					break;
				}
				const outcome = await this.changeShift(
					url.pathname === '/device/shift-close' ? 'close' : 'open',
					identity.userId,
					body,
					{ bypassPin: body.pinVerifiedByWebSession === true && body.pin === undefined }
				);
				if (outcome.status === 'invalid') return Response.json({ ok: false }, { status: 400 });
				result = { ok: true, ...outcome };
				break;
			}
			case '/device/enroll':
				result = await auth.enroll(body);
				break;
			case '/device/login':
				result = await auth.login(body.token, body.username, body.password);
				break;
			case '/device/session': {
				const identity = await auth.session(body.token, body.sid);
				result = identity;
				if (identity.ok) {
					const shiftStatus = await this.state.storage.transaction(readCoordinatedShift);
					const snapshot =
						body.statusOnly !== true &&
						body.branch &&
						(shiftStatus.state === 'open' || shiftStatus.state === 'closed')
							? await this.state.storage.get(KIOSK_CATALOG_KEY)
							: null;
					const products = snapshot
						? readKioskCatalog(snapshot, normalizeBranch(body.branch), Date.now())
						: null;
					result = {
						...identity,
						shiftStatus,
						pinRequired: Boolean(await this.state.storage.get(KIOSK_SHIFT_PIN)),
						catalogExpiresAt:
							products?.length && isPosCatalogSnapshot(snapshot)
								? Date.parse(snapshot.expires_at)
								: null,
						products:
							products?.map(
								({ id, nama, harga, hargaJumbo, tipe, gambar, deskripsi, category, addOns }) => ({
									id,
									nama,
									harga,
									hargaJumbo,
									tipe,
									gambar,
									deskripsi,
									category: category && { id: category.id, nama: category.nama },
									addOns: addOns.map(({ id, nama, harga }) => ({ id, nama, harga }))
								})
							) ?? []
					};
				}
				break;
			}
			case '/device/logout':
				result = await auth.logout(body.token, body.sid);
				break;
			case '/device/revoke-credential':
				result = auth.revokeCredential(body.userId, body.credentialVersion);
				break;
			case '/device/revoke':
				result = await auth.revoke(body.token);
				break;
			default:
				return new Response(null, { status: 404 });
		}
		return Response.json(result, {
			status: result.ok ? (url.pathname === '/device/enroll' ? 201 : 200) : 401,
			headers: { 'cache-control': 'no-store' }
		});
	}
}
