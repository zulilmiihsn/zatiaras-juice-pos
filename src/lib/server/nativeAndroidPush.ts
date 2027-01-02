import type { DurableObjectState } from '@cloudflare/workers-types';
import { normalizeBranch } from './branchResolver';

const TTL = 8 * 60 * 60 * 1000;
const EVENT_TTL = 3 * 60 * 1000;
const PREFIX = 'device:';
const SEEN = 'event:seen';
const MAX_DEVICES = 48;
const MAX_EVENTS = 192;
const AUTH_URL = 'https://oauth2.googleapis.com/token';
const PROXY = 'https://native-push.internal';
export const NATIVE_PUSH_HOST = 'zatiaraspos-staging.pages.dev';
const PILOT_PROJECT = 'zatiaraspos-staging';
const PILOT_BRANCH = 'samarinda';
const tokenPattern = /^[A-Za-z0-9:_-]{20,4096}$/;
const idPattern = /^[A-Za-z0-9:_-]{1,160}$/;
const bindingPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const stringField = (value: unknown) => (typeof value === 'string' ? value : '');

type RegistryBinding = {
	idFromName(name: string): unknown;
	get(id: unknown): { fetch(req: Request): Promise<Response> };
};
type Env = Record<string, unknown> | undefined;

type Provider = { projectId: string; email: string; privateKey: string };
type Registration = {
	binding: string;
	token: string;
	actor: string;
	session: string;
	expires: number;
};
type Identity = Pick<Registration, 'actor' | 'session'>;

function enabled(env: Env): boolean {
	return (
		env?.NATIVE_ANDROID_PUSH_MODE === 'staging' &&
		env.NATIVE_ANDROID_PUSH_HOST === NATIVE_PUSH_HOST &&
		env.BRANCH_PUBLIC_ORIGIN === `https://${NATIVE_PUSH_HOST}` &&
		env.BRANCH_ACCOUNT_MODE === 'backend' &&
		env.BRANCH_ACCOUNT_IDENTITY === PILOT_BRANCH &&
		env.NATIVE_ANDROID_FCM_PROJECT_ID === PILOT_PROJECT
	);
}

function provider(env: Env): Provider | null {
	if (!enabled(env)) return null;
	const raw = env?.NATIVE_ANDROID_FCM_CREDENTIALS;
	if (typeof raw !== 'string' || raw.length > 12_000) return null;
	try {
		const configured = JSON.parse(raw);
		const projectId = stringField(configured.project_id);
		const email = stringField(configured.client_email);
		const privateKey = stringField(configured.private_key);
		const fixedProject = env?.NATIVE_ANDROID_FCM_PROJECT_ID;
		if (
			configured.type !== 'service_account' ||
			configured.token_uri !== AUTH_URL ||
			projectId !== fixedProject ||
			!/^[a-z][a-z0-9-]{4,29}$/.test(projectId) ||
			!email.endsWith(`@${projectId}.iam.gserviceaccount.com`) ||
			!/^[a-z][a-z0-9-]{0,63}@/.test(email) ||
			!/^-----BEGIN PRIVATE KEY-----\s+[A-Za-z0-9+/=\s]+-----END PRIVATE KEY-----\s*$/.test(
				privateKey
			)
		)
			return null;
		return { projectId, email, privateKey };
	} catch {
		return null;
	}
}

function registry(env: Env): RegistryBinding | null {
	const binding = env?.NATIVE_ANDROID_PUSH as RegistryBinding | undefined;
	return binding && typeof binding.idFromName === 'function' && typeof binding.get === 'function'
		? binding
		: null;
}

export function stageNativePushConfigured(env: Env): boolean {
	return registry(env) !== null && provider(env) !== null;
}

const json = (body: unknown, status = 200) =>
	Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

async function invoke(
	env: Env,
	branch: string,
	action: string,
	body: unknown
): Promise<Response | null> {
	const key = normalizeBranch(branch);
	const ns = registry(env);
	if (key !== PILOT_BRANCH || !ns || !stageNativePushConfigured(env)) return null;
	try {
		return await ns.get(ns.idFromName(`staging-native-push:${key}`)).fetch(
			new Request(`${PROXY}/${action}`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(2500)
			})
		);
	} catch {
		return null;
	}
}

export async function applyStagePushRegistration(
	env: Env,
	branch: string,
	input: unknown,
	identity: Identity & { expiresAt: number }
): Promise<Response> {
	if (!input || typeof input !== 'object' || Array.isArray(input)) return json({ ok: false }, 400);
	const candidate = input as Record<string, unknown>;
	const binding = stringField(candidate.binding);
	const token = stringField(candidate.token);
	const action = candidate.action;
	if (!bindingPattern.test(binding) || (action !== 'register' && action !== 'remove'))
		return json({ ok: false }, 400);
	if ((action === 'register' && !tokenPattern.test(token)) || (action === 'remove' && token !== ''))
		return json({ ok: false }, 400);
	const now = Date.now();
	if (
		!idPattern.test(identity.actor) ||
		!idPattern.test(identity.session) ||
		identity.expiresAt <= now
	)
		return json({ ok: false }, 401);
	const until = candidate.until;
	if (
		action === 'register' &&
		(typeof until !== 'number' || !Number.isSafeInteger(until) || until <= now)
	)
		return json({ ok: false }, 400);
	const result = await invoke(env, branch, action, {
		binding,
		...(action === 'register' ? { token } : {}),
		actor: identity.actor,
		session: identity.session,
		expires: Math.min(identity.expiresAt, now + TTL, typeof until === 'number' ? until : now + TTL)
	});
	return result ?? json({ ok: false }, 503);
}

export function kickStageNativePush(
	platform: { env?: Env; context?: { waitUntil(task: Promise<unknown>): void } } | undefined,
	branch: string,
	id: string
) {
	if (!platform?.context || !stageNativePushConfigured(platform.env) || !idPattern.test(id)) return;
	try {
		platform.context.waitUntil(
			invoke(platform.env, branch, 'event', { id }).then(
				() => undefined,
				() => undefined
			)
		);
	} catch {
		/* Best-effort notice cannot affect checkout. */
	}
}

export async function revokeStageNativePushSession(env: Env, branch: string, session: string) {
	if (idPattern.test(session) && stageNativePushConfigured(env))
		await invoke(env, branch, 'revoke-session', { session });
}

const utf8 = (str: string) => new TextEncoder().encode(str);
function base64url(data: ArrayBuffer | Uint8Array): string {
	return btoa(String.fromCharCode(...(data instanceof Uint8Array ? data : new Uint8Array(data))))
		.replace(/\+/g, '-')
		.replace(/\//g, '_')
		.replace(/=+$/, '');
}
async function hashed(value: string): Promise<string> {
	return base64url(await crypto.subtle.digest('SHA-256', utf8(value)));
}

class FcmSender {
	private auth: { access: string; expires: number } | null = null;
	private pending: Promise<string> | null = null;

	constructor(private readonly config: Provider) {}

	private async authenticate(): Promise<string> {
		const now = Math.floor(Date.now() / 1000);
		if (this.auth && now + 30 < this.auth.expires) return this.auth.access;
		const body = base64url(
			utf8(
				JSON.stringify({
					iss: this.config.email,
					scope: 'https://www.googleapis.com/auth/firebase.messaging',
					aud: AUTH_URL,
					iat: now,
					exp: now + 1800
				})
			)
		);
		const pem = this.config.privateKey.replace(/-----[^-]+-----|\s+/g, '');
		const privateKey = await crypto.subtle.importKey(
			'pkcs8',
			Uint8Array.from(atob(pem), (character) => character.charCodeAt(0)),
			{ name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
			false,
			['sign']
		);
		const content = `${base64url(utf8('{"alg":"RS256","typ":"JWT"}'))}.${body}`;
		const signature = base64url(
			await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, utf8(content))
		);
		// Workers require manual mode to keep credentials from following redirects.
		const response = await fetch(AUTH_URL, {
			method: 'POST',
			redirect: 'manual',
			signal: AbortSignal.timeout(5000),
			body: new URLSearchParams({
				grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
				assertion: `${content}.${signature}`
			})
		});
		if (!response.ok) throw Error('Native push provider authentication failed');
		const data = (await response.json()) as { access_token?: unknown; expires_in?: unknown };
		if (
			typeof data.access_token !== 'string' ||
			data.access_token.length > 4096 ||
			typeof data.expires_in !== 'number' ||
			!Number.isFinite(data.expires_in) ||
			data.expires_in < 60
		)
			throw Error('Native push provider response invalid');
		this.auth = { access: data.access_token, expires: now + Math.min(data.expires_in, 3600) };
		return data.access_token;
	}

	async send(row: Registration, id: string, now: number): Promise<'remove' | 'keep'> {
		const access = await (this.pending ??= this.authenticate().finally(() => {
			this.pending = null;
		}));
		const response = await fetch(
			`https://fcm.googleapis.com/v1/projects/${this.config.projectId}/messages:send`,
			{
				method: 'POST',
				redirect: 'manual',
				signal: AbortSignal.timeout(6500),
				headers: { Authorization: `Bearer ${access}`, 'Content-Type': 'application/json' },
				body: JSON.stringify({
					message: {
						token: row.token,
						android: { priority: 'high', ttl: '180s' },
						data: { kind: 'zpos_order', binding: row.binding, id, issued_at: String(now) }
					}
				})
			}
		);
		if (response.status >= 300 && response.status < 400)
			throw Error('Native push provider redirected');
		if (response.status === 401) this.auth = null;
		if (response.status !== 404) return 'keep';
		const data = (await response.json().catch(() => null)) as {
			error?: { details?: { errorCode?: string }[] };
		} | null;
		return data?.error?.details?.some((error) => error.errorCode === 'UNREGISTERED')
			? 'remove'
			: 'keep';
	}
}

/** Bound only to a prospective staging Worker. No public fetch proxy forwards this private binding. */
export class StageAndroidPushRegistry {
	private sender: FcmSender | null = null;
	constructor(
		private readonly state: DurableObjectState,
		private readonly env: Record<string, unknown>
	) {}

	private async prune(now: number) {
		const storage = this.state.storage;
		const rows = await storage.list<Registration>({ prefix: PREFIX, limit: MAX_DEVICES });
		const expired: string[] = [];
		const active = new Map<string, Registration>();
		let nearest = now + TTL;
		for (const [key, row] of rows) {
			if (row.expires <= now) expired.push(key);
			else {
				active.set(key, row);
				nearest = Math.min(nearest, row.expires);
			}
		}
		if (expired.length > 0) await storage.delete(expired);
		if (active.size > 0) {
			const alarm = await storage.getAlarm();
			if (alarm == null || alarm > nearest) await storage.setAlarm(nearest);
		}
		return active;
	}

	async alarm(): Promise<void> {
		await this.prune(Date.now());
		await this.state.storage.delete(SEEN);
	}

	async fetch(req: Request): Promise<Response> {
		const settings = provider(this.env);
		const url = new URL(req.url);
		if (!settings || url.origin !== PROXY || req.method !== 'POST') return json({ ok: false }, 404);
		const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
		if (!body || typeof body !== 'object') return json({ ok: false }, 400);
		const now = Date.now();
		const rows = await this.prune(now);
		if (url.pathname === '/revoke-session') {
			const session = stringField(body.session);
			if (!idPattern.test(session)) return json({ ok: false }, 400);
			const keys = [...rows].filter(([, row]) => row.session === session).map(([key]) => key);
			if (keys.length) await this.state.storage.delete(keys);
			return json({ ok: true });
		}
		if (url.pathname === '/event') {
			const event = stringField(body.id);
			if (!idPattern.test(event) || rows.size === 0) return json({ ok: true });
			const id = await hashed(event);
			const claimed = await this.state.storage.transaction(async (tx) => {
				const old = (await tx.get<Record<string, number>>(SEEN)) ?? {};
				if ((old[id] ?? 0) > now - EVENT_TTL) return false;
				const recent = Object.entries(old)
					.filter(([, at]) => at > now - EVENT_TTL)
					.slice(-(MAX_EVENTS - 1));
				await tx.put(SEEN, Object.fromEntries([...recent, [id, now]]));
				return true;
			});
			if (claimed) this.state.waitUntil(this.deliver(settings, rows, id, now));
			return json({ ok: true }, 202);
		}
		const actor = stringField(body.actor),
			session = stringField(body.session),
			binding = stringField(body.binding);
		if (!idPattern.test(actor) || !idPattern.test(session) || !bindingPattern.test(binding))
			return json({ ok: false }, 400);
		if (url.pathname === '/remove') {
			const keys = [...rows]
				.filter(
					([, row]) => row.binding === binding && row.actor === actor && row.session === session
				)
				.map(([key]) => key);
			if (keys.length) await this.state.storage.delete(keys);
			return json({ ok: true });
		}
		if (url.pathname !== '/register') return json({ ok: false }, 404);
		const expires = body.expires;
		const token = stringField(body.token);
		if (
			!tokenPattern.test(token) ||
			typeof expires !== 'number' ||
			!Number.isSafeInteger(expires) ||
			expires <= now ||
			expires > now + TTL
		)
			return json({ ok: false }, 400);
		const key = PREFIX + (await hashed(token));
		const saved = await this.state.storage.transaction(async (tx) => {
			const devices = await tx.list<Registration>({ prefix: PREFIX, limit: MAX_DEVICES });
			if (!devices.has(key) && devices.size >= MAX_DEVICES) return false;
			await tx.put<Registration>(key, { actor, session, binding, token, expires });
			return true;
		});
		if (!saved) return json({ ok: false }, 409);
		const alarm = await this.state.storage.getAlarm();
		if (alarm == null || alarm > expires) await this.state.storage.setAlarm(expires);
		return json({ ok: true, data: { expires_at: expires } });
	}

	private async deliver(
		settings: Provider,
		rows: Map<string, Registration>,
		id: string,
		now: number
	) {
		const sender = (this.sender ??= new FcmSender(settings));
		const entries = [...rows.entries()];
		// Keep provider concurrency and worker subrequests bounded; failures never alter a POS commit.
		for (let i = 0; i < entries.length && Date.now() - now < 25_000; i += 6) {
			await Promise.allSettled(
				entries.slice(i, i + 6).map(async ([key, prior]) => {
					const row = await this.state.storage.get<Registration>(key);
					if (!row || row.binding !== prior.binding || row.expires <= Date.now()) return;
					if ((await sender.send(row, id, now)) === 'remove') {
						await this.state.storage.transaction(async (tx) => {
							if ((await tx.get<Registration>(key))?.binding === row.binding) await tx.delete(key);
						});
					}
				})
			);
		}
	}
}
