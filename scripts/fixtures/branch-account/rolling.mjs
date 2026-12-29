import { immutablePageAssets, immutableAssetHash } from '../../pages-release-assets.mjs';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { dbBinding } from './topology.mjs';

export async function verifyRollingRelease({
	db,
	branch,
	passwordHash,
	browser,
	rolling,
	assetDirectory,
	updateFixture,
	common,
	scriptPath,
	controlStatus,
	shiftId,
	cashierPost,
	requestBody,
	recorded,
	assertRetiredRoute,
	password,
	kioskApi,
	saleCount,
	bucket,
	browserCaller,
	runtime
}) {
	await db
		.prepare(
			"INSERT INTO profil (id,cabang_id,username,password,role) VALUES ('rolling-cashier',?,'kasir-baru',?,'kasir')"
		)
		.bind(branch, passwordHash)
		.run();
	const oldEntrypoints = immutablePageAssets(await (await browser.fetch('/pos')).text());
	assert.ok(oldEntrypoints.every((path) => rolling.retained.has(path)));
	const [candidateApp] = (
		await readdir(resolve('.svelte-kit/cloudflare/_app/immutable/entry'))
	).filter((file) => /^app\..+\.js$/.test(file));
	assert.ok(candidateApp);
	const candidatePath = `/_app/immutable/entry/${candidateApp}`;
	assert.ok(!rolling.retained.has(candidatePath), 'Rehearsal requires distinct client builds');
	const candidateHash = immutableAssetHash(
		await readFile(join(assetDirectory, candidatePath.slice(1)))
	);
	assert.equal((await browser.fetch(candidatePath)).status, 404);
	const verifyAssets = async (paths) => {
		for (const [path, hash] of paths) {
			const res = await browser.fetch(path);
			assert.equal(res.status, 200, path);
			assert.equal(immutableAssetHash(await res.arrayBuffer()), hash, path);
		}
	};
	const criticalAssets = [
		[candidatePath, candidateHash],
		...oldEntrypoints.map((path) => [path, rolling.retained.get(path)])
	];
	await updateFixture('gateway', { assets: { ...common.assets, directory: assetDirectory } });
	await verifyAssets(criticalAssets);
	await updateFixture(branch, { scriptPath, assets: common.assets });
	assert.equal((await controlStatus()).shift.id, shiftId);
	assert.deepEqual(await (await cashierPost(requestBody)).json(), recorded);
	await updateFixture('gateway', { scriptPath });
	await assertRetiredRoute();
	const newcomer = browserCaller();
	const nextToken = (await (await newcomer.fetch('/api/csrf')).json()).token;
	const nextLogin = await newcomer.fetch('/api/veriflogin', {
		method: 'POST',
		headers: { 'content-type': 'application/json', 'x-csrf-token': nextToken },
		body: JSON.stringify({ branch, username: 'kasir-baru', password })
	});
	assert.equal(nextLogin.status, 200);
	const previousSession = browser.cookies.get('zatiaras_sid');
	const newSession = newcomer.cookies.get('zatiaras_sid');
	assert.ok(previousSession && newSession);
	assert.notEqual(newSession, previousSession);
	await nextLogin.body?.cancel();
	const newEntrypoints = immutablePageAssets(await (await newcomer.fetch('/pos')).text());
	assert.ok(newEntrypoints.includes(candidatePath));
	const nextUser = await (await newcomer.fetch(kioskApi)).json();
	const nextCsrf = (await (await newcomer.fetch('/api/csrf')).json()).token;
	const nextSale = {
		...requestBody,
		expectedUserId: nextUser.userId,
		sale: { ...requestBody.sale, id: 'sale-new-release' }
	};
	const submitNext = () =>
		newcomer.fetch(kioskApi, {
			method: 'POST',
			headers: { 'content-type': 'application/json', 'x-csrf-token': nextCsrf },
			body: JSON.stringify(nextSale)
		});
	const response = await submitNext();
	assert.equal(response.status, 200);
	const nextReceipt = await response.json();
	assert.equal(nextReceipt.receiptId, 'sale-new-release');
	saleCount++;
	await updateFixture(branch, { scriptPath: rolling.script });
	await updateFixture('gateway', { scriptPath: rolling.script });
	assert.equal((await controlStatus()).shift.id, shiftId);
	assert.deepEqual(await (await submitNext()).json(), nextReceipt);
	await verifyAssets(criticalAssets);
	db = await runtime.getD1Database(dbBinding(branch), branch);
	bucket = await runtime.getR2Bucket('STORAGE', 'storage');
	console.log(
		'rolling-refresh: aset dua versi, dua sesi, retry struk dan rollback kode lolos pada satu shift aktif'
	);
	return { db, saleCount, bucket };
}
