import {
	verifyInternalEndpoints,
	verifyCashierLogin,
	verifyClosedShiftGuards,
	verifyOwnerAccess
} from './access.mjs';
import { openCoordinatedShift, verifyCashierSale, verifyCustomSale } from './sales.mjs';
import { verifyRollingRelease } from './rolling.mjs';
import { verifyShiftProjection, verifyLegacyRollback, verifyArchive } from './projection.mjs';
import {
	verifyIgnoredStockPolicy,
	verifyStockReconciliation,
	verifyIngredientPurchase
} from './inventory.mjs';
import assert from 'node:assert/strict';
import { backendOrigin } from './topology.mjs';

export async function verifyBranchAccount({
	initialDb,
	source,
	rolling,
	branch,
	password,
	readyOrigin,
	passwordHash,
	assetDirectory,
	updateFixture,
	common,
	scriptPath,
	stockToken,
	runtime,
	browserCaller,
	unavailableBackend,
	relayKeys,
	setCorruptArchiveReadback
}) {
	let db = initialDb;
	const legacySource = source !== db;
	const key = `produk/${branch}/1234.webp`;
	let bucket = await runtime.getR2Bucket('STORAGE', 'storage');
	await bucket.put(key, branch, { httpMetadata: { contentType: 'image/webp' } });
	const image = await browserCaller().fetch(`/api/upload?${new URLSearchParams({ key })}`);
	assert.equal(image.status, 200);
	assert.equal(image.headers.get('content-type'), 'image/webp');
	assert.equal(await image.text(), branch);
	assert.equal((await runtime.dispatchFetch(backendOrigin(branch) + '/login')).status, 401);
	const { browser } = await verifyCashierLogin({
		password,
		branch,
		rolling,
		db,
		browserCaller,
		unavailableBackend
	});
	await verifyClosedShiftGuards({ browser, rolling, branch });
	const { owner, other, ownerPayload, assertRetiredRoute } = await verifyOwnerAccess({
		branch,
		password,
		rolling,
		browser,
		browserCaller
	});
	const { shiftId, shiftHeaders, controlStatus, ownerShift, control } = await openCoordinatedShift({
		owner,
		branch,
		password,
		other,
		readyOrigin,
		relayKeys,
		runtime
	});
	if (!rolling) await verifyInternalEndpoints({ branch, stockToken, runtime, browser });
	const { ownerScope, userId, requestBody, cashierPost, kioskApi, recorded, cashierToken } =
		await verifyCashierSale({ owner, rolling, browser, shiftId, branch, other, ownerPayload });
	let saleCount = 1;
	if (!rolling) {
		assert.equal(ownerScope.branch, branch);
		assert.equal(ownerScope.shiftStatus.id, shiftId);
		assert.notEqual(ownerScope.userId, userId);
		assert.equal(ownerScope.userId, ownerPayload.user.id);
		const ownerSale = {
			...requestBody,
			expectedUserId: ownerScope.userId,
			sale: { ...requestBody.sale, id: 'owner-sale-fixture' }
		};
		assert.equal((await cashierPost(ownerSale)).status, 401);
		const submitOwnerSale = () =>
			owner.fetch(kioskApi, {
				method: 'POST',
				headers: shiftHeaders,
				body: JSON.stringify(ownerSale)
			});
		const performed = await submitOwnerSale();
		assert.equal(performed.status, 200, await performed.clone().text());
		const receipt = await performed.json();
		assert.equal(receipt.receiptId, ownerSale.sale.id);
		assert.equal(receipt.receipt.total_amount, 10000);
		assert.deepEqual(await (await submitOwnerSale()).json(), receipt);
		saleCount++;
	}
	const {
		customTotal,
		nonCashSales,
		customLine,
		saleCount: nextSaleCount
	} = await verifyCustomSale({ branch, requestBody, cashierPost, saleCount });
	saleCount = nextSaleCount;
	if (rolling && branch === 'samarinda') {
		({ db, saleCount, bucket } = await verifyRollingRelease({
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
		}));
	}
	await verifyShiftProjection({
		saleCount,
		customTotal,
		controlStatus,
		nonCashSales,
		ownerShift,
		shiftId,
		db,
		branch,
		customLine,
		owner,
		other
	});
	if (legacySource) {
		await verifyLegacyRollback({ branch, source, db, owner, shiftId, saleCount, runtime });
	}
	const { csrfOwner } = await verifyArchive({
		db,
		branch,
		owner,
		bucket,
		setCorruptArchiveReadback
	});
	if (!rolling && branch === 'balikpapan') {
		const { finalize, stockApi, stockBalance, job, pendingSale, reconRequest, item } =
			await verifyIgnoredStockPolicy({
				branch,
				db,
				ownerShift,
				requestBody,
				cashierPost,
				owner,
				csrfOwner,
				browser,
				cashierToken,
				other
			});
		const { saleAfterRecount, trackedShift } = await verifyStockReconciliation({
			owner,
			db,
			finalize,
			stockApi,
			stockBalance,
			control,
			shiftHeaders,
			branch,
			job,
			ownerShift,
			pendingSale,
			cashierPost
		});
		await verifyIngredientPurchase({
			owner,
			csrfOwner,
			branch,
			reconRequest,
			saleAfterRecount,
			item,
			cashierPost,
			browser,
			cashierToken,
			other,
			db,
			ownerShift,
			trackedShift
		});
	}
	console.log(`branch-account-compiled: ${branch} login, struk, shift, D1 dan arsip R2 cocok`);
}
