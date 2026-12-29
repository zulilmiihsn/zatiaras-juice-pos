import { DatabaseSync } from 'node:sqlite';

export const NOW = Date.UTC(2026, 6, 1, 12);

export const ADAPTER =
	'const renamed_adapter={async fetch(){return new Response("delegated")}}; export {renamed_adapter as default};';

export function authFixture() {
	const sqlite = new DatabaseSync(':memory:');
	sqlite.exec(`CREATE TABLE profil (id TEXT,cabang_id TEXT,username TEXT,role TEXT);
	CREATE TABLE auth_sessions (id TEXT PRIMARY KEY,cabang_id TEXT,user_id TEXT,username TEXT,role TEXT,created_at INTEGER,expires_at INTEGER,unlocked_pages TEXT,unlock_expires_at INTEGER);`);
	const sid = 'samarinda.synthetic-session';
	sqlite
		.prepare('INSERT INTO profil VALUES (?,?,?,?)')
		.run('live-profile', 'samarinda', 'live-name', 'pemilik');
	sqlite
		.prepare('INSERT INTO auth_sessions VALUES (?,?,?,?,?,?,?,?,?)')
		.run(sid, 'samarinda', 'live-profile', 'stale-name', 'kasir', NOW - 1000, NOW + 60000, '[]', 0);
	const db = {
		prepare(sql) {
			return {
				bind(...values) {
					return {
						async first() {
							return sqlite.prepare(sql).get(...values) || null;
						}
					};
				}
			};
		}
	};
	const visits = [];
	const env = {
		DB_SAMARINDA_GROUP: db,
		DB_BALIKPAPAN_GROUP: db,
		DB_BERAU_GROUP: db,
		REALTIME_HUB: {
			idFromName(branch) {
				visits.push(branch);
				return branch;
			},
			get(branch) {
				return {
					async fetch(request) {
						return request.headers.get('Upgrade') === 'websocket'
							? new Response(JSON.stringify({ branch }), { status: 200 })
							: new Response('Expected WebSocket upgrade', { status: 426 });
					}
				};
			}
		}
	};
	return {
		sqlite,
		env,
		visits,
		sid,
		request(branch = 'samarinda', cookie = sid, method = 'GET') {
			return new Request(`https://local.invalid/api/realtime?branch=${branch}`, {
				method,
				headers: { Cookie: `zatiaras_sid=${cookie}`, Upgrade: 'websocket' }
			});
		}
	};
}
