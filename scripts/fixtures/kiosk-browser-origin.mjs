import { resolve, sep } from 'node:path';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { getRequest, setResponse } from '@sveltejs/kit/node';
import { once } from 'node:events';
import { expect } from '@playwright/test';

export async function startBrowserOrigin(resolveBackend) {
	const { Server } = await import('../../.svelte-kit/output/server/index.js');
	const { manifest } = await import('../../.svelte-kit/cloudflare-tmp/manifest.js');
	const assets = resolve('.svelte-kit/cloudflare');
	const createApp = async () => {
		const app = new Server(manifest);
		await app.init({ env: {}, read: (path) => readFile(resolve(assets, path)) });
		return app;
	};
	const respond = await resolveBackend(createApp);
	const errors = [];
	const server = createServer(async (incoming, outgoing) => {
		try {
			const base = `http://localhost:${server.address().port}`;
			const request = await getRequest({ base, request: incoming });
			const path = new URL(request.url).pathname;
			if (path === '/pos' || path === '/pos/bayar' || path === '/antrean') {
				// Pages serves these prerendered shells; the SvelteKit server manifest omits them.
				return await setResponse(
					outgoing,
					new Response(await readFile(resolve(assets, '.' + path + '.html')), {
						headers: { 'content-type': 'text/html; charset=utf-8' }
					})
				);
			}
			const asset = resolve(assets, '.' + path);
			if (path.startsWith('/_app/') && asset.startsWith(assets + sep)) {
				const mime = path.endsWith('.js')
					? 'text/javascript'
					: path.endsWith('.css')
						? 'text/css'
						: 'application/octet-stream';
				return await setResponse(
					outgoing,
					new Response(await readFile(asset), { headers: { 'content-type': mime } })
				);
			}
			await setResponse(outgoing, await respond(request));
		} catch (error) {
			errors.push(error);
			outgoing.writeHead(500).end();
		}
	});
	server.listen(0, 'localhost');
	await once(server, 'listening');
	return {
		origin: `http://localhost:${server.address().port}`,
		errors,
		stop: () =>
			new Promise((resolveClose) => {
				server.close(resolveClose);
				server.closeAllConnections();
			})
	};
}

export function backendOptions(branch, db, bridge, quota) {
	return {
		getClientAddress: () => '127.0.0.1',
		platform: {
			env: {
				REALTIME_HUB: {
					idFromName: (name) => name,
					get: (name) => ({
						fetch: async (req) => {
							const path = new URL(req.url).pathname;
							if (path === '/rate-limit') return Response.json({ allowed: true });
							if (path === '/connect')
								return new Response('Expected WebSocket upgrade', { status: 426 });
							if (name !== `cashier:${branch}`) return new Response(null, { status: 404 });
							return bridge(path, await req.json());
						}
					})
				},
				[`DB_${branch.toUpperCase()}_GROUP`]: !quota
					? db
					: {
							prepare: (sql) => {
								if (quota === 'read' || quota === 'both' || !/^\s*SELECT\b/i.test(sql))
									throw new Error(
										`D1_ERROR: daily ${quota === 'both' ? 'read' : quota} limit exceeded`
									);
								return db.prepare(sql);
							}
						}
			}
		}
	};
}

export async function loginFromBrowser(page, origin, { branch, username, password }) {
	await page.goto(origin + '/login');
	await expect(page.locator('form[data-hydrated="true"]')).toBeVisible();
	await page.getByLabel('Pilih Cabang').selectOption(branch);
	await page.getByPlaceholder('Masukkan username').fill(username);
	await page.getByPlaceholder('Masukkan password').fill(password);
	const loginResponse = page.waitForResponse(
		(response) =>
			new URL(response.url()).pathname === '/api/veriflogin' &&
			response.request().method() === 'POST'
	);
	await page.getByRole('button', { name: 'Masuk', exact: true }).click();
	const response = await loginResponse;
	expect(response.ok(), `${branch}: login HTTP ${response.status()}`).toBe(true);
}
