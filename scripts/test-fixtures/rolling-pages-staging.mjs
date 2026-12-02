import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { wranglerPages } from '../deploy-branch-worker-cli.mjs';
import { immutableAssetHash } from '../pages-release-assets.mjs';

const versions = new Map(
	['old', 'next'].map((key) => [
		`/_app/immutable/entry/app.${key}.js`,
		Buffer.from(`export const build = '${key}';\n`)
	])
);
const oldEntry = '/_app/immutable/entry/app.old.js';
const nextEntry = '/_app/immutable/entry/app.next.js';
const deployBranch = 'main'; // Pages calls an isolated project's canonical hostname its production environment.
const delays = [0, 1000, 2000, 4000, 8000, 16_000, 20_000];
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

/** Real Cloudflare Pages propagation and rollback, confined to a temporary staging-only project. */
export async function exerciseRollingPages({ name, account, token, dir }, exerciseWorkers) {
	assert.match(name, /^zpos-route-pages-\d{1,16}-\d{1,4}-[a-f0-9]{8}$/);
	assert.match(account, /^[a-f0-9]{32}$/);
	assert.ok(token);
	const projectPath = `/${name}`;
	const origin = `https://${name}.pages.dev`;
	const base = `https://api.cloudflare.com/client/v4/accounts/${account}/pages/projects`;
	const api = async (path, method = 'GET', body) => {
		const response = await fetch(base + path, {
			method,
			headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
			body: body ? JSON.stringify(body) : undefined,
			redirect: 'error',
			signal: AbortSignal.timeout(12_000)
		});
		if (response.status === 404 && ['GET', 'DELETE'].includes(method)) {
			await response.body?.cancel();
			return null;
		}
		if (response.status === 204 && method === 'DELETE') return null;
		const payload = await response.json();
		assert.ok(
			response.ok && payload.success,
			`${name}: Pages API ${method} HTTP ${response.status}`
		);
		return payload.result;
	};
	const project = async () => {
		const state = await api(projectPath);
		assert.equal(state?.name, name);
		assert.equal(state.subdomain, new URL(origin).hostname);
		assert.equal(state.production_branch, deployBranch);
		assert.ok(!state.source);
		return state.canonical_deployment;
	};
	const immutableFiles = (dual) => (dual ? [...versions] : [[oldEntry, versions.get(oldEntry)]]);
	const marker = (shell) =>
		`<html><title>Rolling fixture ${shell}</title><script type="module" src="${shell === 'old' ? oldEntry : nextEntry}"></script></html>\n`;
	async function waitFor({ expectedId, sha, shell, dual }) {
		let lastError;
		for (const delay of delays) {
			if (delay) await sleep(delay);
			try {
				const current = await project();
				assert.match(current?.id ?? '', uuid);
				assert.equal(current.environment, 'production');
				assert.equal(current.deployment_trigger.metadata.commit_hash, sha);
				if (expectedId) assert.equal(current.id, expectedId);
				const read = (path) =>
					fetch(origin + path, { redirect: 'manual', signal: AbortSignal.timeout(8_000) });
				const html = await read('/');
				const content = await html.text();
				assert.equal(html.status, 200);
				assert.equal(content, marker(shell));
				for (const [path, bytes] of immutableFiles(dual)) {
					const asset = await read(path);
					const body = await asset.arrayBuffer();
					assert.equal(asset.status, 200, path);
					assert.equal(immutableAssetHash(body), immutableAssetHash(bytes), path);
				}
				assert.equal((await project()).id, current.id);
				return current.id;
			} catch (cause) {
				lastError = cause;
			}
		}
		throw Error(`${name}: Pages fixture belum terverifikasi (${shell})`, { cause: lastError });
	}
	async function publish({ from, sha, shell, dual }) {
		const workdir = join(dir, `pages-${sha.slice(0, 3)}`);
		const publicDir = join(workdir, 'public');
		await mkdir(publicDir, { recursive: true });
		await writeFile(join(publicDir, 'index.html'), marker(shell), { flag: 'wx' });
		for (const [path, bytes] of immutableFiles(dual)) {
			const file = join(publicDir, path.slice(1));
			await mkdir(dirname(file), { recursive: true });
			await writeFile(file, bytes, { flag: 'wx' });
		}
		for (const delay of delays) {
			if (delay) await sleep(delay);
			assert.equal((await project())?.id, from, `${name}: Pages fixture berubah sebelum upload`);
			try {
				wranglerPages(name, workdir, token, account, [
					'deploy',
					'public',
					'--project-name',
					name,
					'--branch',
					deployBranch,
					'--commit-hash',
					sha
				]);
				break;
			} catch (cause) {
				// Only a definite missing-project response after creation is safe to repeat.
				if (
					from ||
					delay === delays.at(-1) ||
					!(cause instanceof Error) ||
					!cause.message.includes(`The Pages project "${name}" does not exist.`)
				)
					throw cause;
			}
		}
		const id = await waitFor({ sha, shell, dual });
		assert.notEqual(id, from);
		return id;
	}
	assert.equal(await api(projectPath), null, `${name}: nama fixture sudah digunakan`);
	const failures = [];
	try {
		await api('', 'POST', { name, production_branch: deployBranch });
		const initial = await publish({ sha: '1'.repeat(40), shell: 'old', dual: false });
		const prepared = { sha: '2'.repeat(40), shell: 'old', dual: true };
		const preparedId = await publish({ ...prepared, from: initial });
		const assertPrepared = () => waitFor({ ...prepared, expectedId: preparedId });
		await exerciseWorkers(assertPrepared);
		await assertPrepared();
		console.log('Fixture Pages: shell lama dan kedua aset tetap tersedia selama rollback Worker.');
		const next = await publish({
			from: preparedId,
			sha: '3'.repeat(40),
			shell: 'next',
			dual: true
		});
		assert.equal((await project()).id, next, 'Fixture Pages berubah sebelum rollback');
		await api(`${projectPath}/deployments/${preparedId}/rollback`, 'POST');
		await assertPrepared();
		console.log('Fixture Pages: rollback shell terverifikasi; aset kedua versi tetap tersedia.');
	} catch (cause) {
		failures.push(cause);
	} finally {
		try {
			await api(projectPath, 'DELETE');
			assert.equal(await api(projectPath), null, `${name}: cleanup Pages belum terverifikasi`);
			console.log(`${name}: fixture Pages dibersihkan`);
		} catch (cause) {
			failures.push(cause);
		}
	}
	if (failures.length)
		throw new AggregateError(failures, 'Latihan rolling Pages belum terverifikasi');
}
