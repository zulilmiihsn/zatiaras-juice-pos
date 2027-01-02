import { productionRequest } from './kioskProduction';
import { handleDeviceSale } from './kioskDeviceSale';
import { MS_PER_HOUR } from '$lib/constants/time';
import {
	closeCoordinatedShift,
	openCoordinatedShift,
	readCoordinatedShift
} from './coordinatedShift';
import type { DurableObjectStorage, SqlStorage } from '@cloudflare/workers-types';
import { branchContext, getD1Database, normalizeBranch } from '../branchResolver';
import { isPosCatalogSnapshot } from '$lib/types/posCatalog';
import {
	KIOSK_CATALOG_KEY,
	readKioskCatalog,
	publicKioskProduct,
	publishKioskCatalog,
	refreshKioskCatalogIfDue
} from './kioskCatalog';
import { authorizeKioskShift, KIOSK_SHIFT_PIN, resetProtectedKioskShiftPin } from './kioskShiftPin';
import { buildKioskCatalog } from './prepareKioskCatalog';
import { initializeKioskPilot } from './activateKioskPilot';
import { rollbackKioskPilot } from './rollbackKioskPilot';
import { initializeKioskShift } from './initializeKioskShift';
import { readKioskInventorySeed } from './kioskInventory';
import { readKioskOrderHandoff, seedKioskOrderHandoff } from './kioskOrderHandoff';
import { drainKioskProjection } from './kioskD1Projection';
import {
	armKioskProjection,
	readKioskProjectionStatus,
	reserveProjectionRetry,
	scheduleIdleProjection
} from './kioskProjectionQueue';
import { KIOSK_ARCHIVE_JOB, clearTerminalArchiveJob } from './kioskArchiveGuard';
import { isD1DailyLimit } from '../d1DailyLimit';
import { DomainError } from '../domainError';
import { lookupKioskReview } from './kioskReview';
import { handleKioskWebOrder, KIOSK_WEB_ORDER } from './kioskWebOrder';
import { CoordinatedCashierAuth } from './coordinatedCashierAuth';
import { RealtimeDurableObject as RealtimeHub } from '../realtimeDurableObject.js';
import { isKioskBranchCommand, handleKioskBranchCommand } from './kioskBranchCommands';

const DEFAULT_OFFLINE_CASH_SHIFT_HOURS = 24;
const MAX_OFFLINE_CASH_SHIFT_HOURS = 24;

function resolveOfflineCashShiftHours(raw: unknown): number {
	if (raw === undefined || raw === null || raw === '') return DEFAULT_OFFLINE_CASH_SHIFT_HOURS;
	if (typeof raw !== 'string' || !/^\d{1,2}$/.test(raw.trim())) return 0;
	const hours = Number(raw.trim());
	return hours >= 1 && hours <= MAX_OFFLINE_CASH_SHIFT_HOURS ? hours : 0;
}

/** The worker's public fetch does not forward these operations; only server bindings have access. */
export class RealtimeDurableObject extends RealtimeHub {
	constructor(
		private state: ConstructorParameters<typeof RealtimeHub>[0] & {
			waitUntil?(promise: Promise<unknown>): void;
			storage: Pick<DurableObjectStorage, 'get' | 'transaction'> & { sql: SqlStorage };
		},
		env: Record<string, unknown>
	) {
		super(state, env);
	}
	private acceptsBranch(branch: ReturnType<typeof branchContext>) {
		return (
			this.env.BRANCH_ACCOUNT_MODE !== 'backend' ||
			(this.env.BRANCH_ACCOUNT_IDENTITY === branch &&
				(this.env.BRANCH_CUTOVER_STATE !== 'paused' || this.env.BRANCH_OPERATIONAL_READY === 'yes'))
		);
	}

	private projectionAlarmAt(now: number) {
		return this.env.BRANCH_ACCOUNT_MODE === 'backend' ? now + 5000 : undefined;
	}

	async alarm() {
		try {
			await this.projectOnAlarm();
		} catch (projectionError) {
			await super.alarm().catch((cause: unknown) => {
				console.warn('Realtime rate-limit cleanup failed', cause);
			});
			throw projectionError;
		}
		await super.alarm();
	}

	private async projectOnAlarm() {
		if (this.env.BRANCH_ACCOUNT_MODE !== 'backend') return;
		const branch = branchContext(normalizeBranch(this.env.BRANCH_ACCOUNT_IDENTITY));
		if (!this.acceptsBranch(branch)) return;
		const shouldDrain = await this.state.storage.transaction(reserveProjectionRetry);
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
		await this.state.storage.transaction(scheduleIdleProjection);
	}

	private activeProjection?: Promise<void>;

	private drainProjection(branch: ReturnType<typeof branchContext>) {
		// Alarm, cron and owner finalization must not project the same event concurrently.
		return (this.activeProjection ??= this.runProjection(branch).finally(() => {
			this.activeProjection = undefined;
		}));
	}

	private async runProjection(branch: ReturnType<typeof branchContext>) {
		if (this.acceptsBranch(branch)) {
			try {
				await refreshKioskCatalogIfDue(this.state.storage, branch, Date.now(), () =>
					buildKioskCatalog({ env: this.env }, branch)
				);
			} catch {
				// Keep the last valid snapshot and continue draining independently.
				console.warn('[kiosk-catalog] Penyegaran tertunda', branch);
			}
		}
		await drainKioskProjection(
			this.state.storage,
			{
				env: this.env,
				context: { waitUntil: (task) => this.state.waitUntil?.(task) }
			},
			branch
		);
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
		const switchPath = /^\/projection\/(activate|rollback)-production$/.exec(url.pathname);
		if (switchPath) {
			const branch = branchContext(normalizeBranch(body.branch));
			if (!this.acceptsBranch(branch)) return Response.json({ ok: false }, { status: 404 });
			const result =
				switchPath[1] === 'rollback'
					? await rollbackKioskPilot(this.env, this.state.storage, branch)
					: await initializeKioskPilot(this.env, this.state.storage, branch, Date.now());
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
		if (url.pathname === '/production')
			return productionRequest(this.state.storage, this.env, body);
		if (url.pathname === '/projection/status') {
			const branch = branchContext(normalizeBranch(body.branch));
			if (!this.acceptsBranch(branch)) return Response.json({ ok: false }, { status: 404 });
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
			if (!this.acceptsBranch(branch)) return new Response(null, { status: 404 });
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
			if (!this.acceptsBranch(branch)) return Response.json({ ok: false }, { status: 404 });
			const catalog = await buildKioskCatalog({ env: this.env }, branch);
			const result = await publishKioskCatalog(this.state.storage, branch, catalog, Date.now());
			return Response.json(result, {
				status: result.ok ? 200 : 409,
				headers: { 'cache-control': 'no-store' }
			});
		}
		if (url.pathname === '/device/catalog') {
			const branch = normalizeBranch(body.branch);
			if (this.env.BRANCH_ACCOUNT_MODE === 'backend')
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
		if (isKioskBranchCommand(url)) {
			const branch = branchContext(normalizeBranch(body.branch));
			if (!this.acceptsBranch(branch)) return new Response(null, { status: 404 });
			return handleKioskBranchCommand(url, body, branch, {
				storage: this.state.storage,
				env: this.env,
				projectionAlarmAt: (now) => this.projectionAlarmAt(now),
				drainProjection: () => this.drainProjection(branch)
			});
		}
		const ownerShift = /^\/owner\/shift-(status|open|close|pin-reset)$/.exec(url.pathname);
		if (ownerShift) {
			const branch = branchContext(normalizeBranch(body.branch));
			if (!this.acceptsBranch(branch)) return new Response(null, { status: 404 });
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
				result = await handleDeviceSale(
					this.state.storage,
					{ env: this.env },
					branch,
					identity.userId,
					body,
					now,
					this.projectionAlarmAt(now)
				);
				break;
			}
			case '/device/review': {
				const identity = await auth.session(body.token, body.sid);
				if (!identity.ok || !('userId' in identity) || body.expectedUserId !== identity.userId) {
					result = { ok: false };
					break;
				}
				const branch = branchContext(normalizeBranch(body.branch));
				const db = () => getD1Database(this.env, branch);
				result = {
					ok: true,
					...(await lookupKioskReview(this.state.storage, db, branch, identity.userId, body))
				};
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
			case '/device/bind-web':
				result = await auth.bindWeb(body.token, body.sid, body.userId, body.expiresAt);
				break;
			case '/device/web-status':
				result = await auth.webStatus(body.sid);
				break;
			case '/device/session': {
				const identity = await auth.session(body.token, body.sid);
				result = identity;
				if (identity.ok) {
					const now = Date.now();
					const shiftStatus = await this.state.storage.transaction(readCoordinatedShift);
					const branch = body.branch ? normalizeBranch(body.branch) : null;
					const snapshot =
						body.statusOnly !== true &&
						branch &&
						(shiftStatus.state === 'open' || shiftStatus.state === 'closed')
							? await this.state.storage.get(KIOSK_CATALOG_KEY)
							: null;
					const products = snapshot && branch ? readKioskCatalog(snapshot, branch, now) : null;
					const catalogExpiresAt =
						products?.length && isPosCatalogSnapshot(snapshot)
							? Date.parse(snapshot.expires_at)
							: null;
					const offlineHours = resolveOfflineCashShiftHours(
						this.env.ANDROID_OFFLINE_CASH_SHIFT_HOURS
					);
					const offlineCashGrant =
						body.statusOnly === true
							? undefined
							: offlineHours <= 0
								? null
								: branch &&
									  shiftStatus.state === 'open' &&
									  catalogExpiresAt &&
									  catalogExpiresAt > now
									? {
											branch,
											userId: identity.userId,
											shiftId: shiftStatus.id,
											issuedAt: now,
											expiresAt: Math.min(now + offlineHours * MS_PER_HOUR, catalogExpiresAt),
											catalogExpiresAt
										}
									: undefined;
					result = {
						...identity,
						shiftStatus,
						pinRequired: Boolean(await this.state.storage.get(KIOSK_SHIFT_PIN)),
						catalogExpiresAt,
						products: products?.map(publicKioskProduct) ?? [],
						...(offlineCashGrant !== undefined ? { offlineCashGrant } : {})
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
