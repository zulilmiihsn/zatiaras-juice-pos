import assert from 'node:assert/strict';
import { writeStockPolicy } from '../../lib/server/stock/stockPolicy';
import { isCsrfProtectedRequest } from '../../lib/server/csrfPolicy';
import { POST as CREATE } from '../../routes/api/pengaturan/stok/reconciliation/+server';
import { GET as ACTIVE } from '../../routes/api/pengaturan/stok/reconciliation/active/+server';
import { DELETE as CANCEL } from '../../routes/api/pengaturan/stok/reconciliation/[id]/+server';
import { PUT as UPDATE_ITEMS } from '../../routes/api/pengaturan/stok/reconciliation/[id]/items/+server';
import { POST as FINALIZE } from '../../routes/api/pengaturan/stok/reconciliation/[id]/finalize/+server';
import {
	db,
	balikpapan,
	owner,
	expectHttpStatus,
	session,
	routeEvent
} from './stockReconciliationFixture';

export async function checkStockReconciliationRoutes() {
	for (const [path, method] of [
		['/api/pengaturan/stok/reconciliation', 'POST'],
		['/api/pengaturan/stok/reconciliation/job/items', 'PUT'],
		['/api/pengaturan/stok/reconciliation/job/finalize', 'POST'],
		['/api/pengaturan/stok/reconciliation/job', 'DELETE']
	] as const) {
		assert.equal(isCsrfProtectedRequest(path, method), true);
	}

	await expectHttpStatus(
		() =>
			CREATE(
				routeEvent('POST', 'kasir', { branch: 'balikpapan' }, { branch: 'balikpapan' }) as never
			),
		403
	);
	await expectHttpStatus(
		() =>
			CREATE(
				routeEvent('POST', 'kasir', { branch: 'balikpapan' }, { branch: 'balikpapan' }) as never
			),
		403
	);
	await expectHttpStatus(
		() => CREATE(routeEvent('POST', 'pemilik', { branch: 'balikpapan' }) as never),
		403
	);
	const createResponse = await CREATE(
		routeEvent('POST', 'pemilik', { branch: 'balikpapan' }, { branch: 'balikpapan' }) as never
	);
	const routeJob = (await createResponse.json()) as { data: { id: string; status: string } };
	assert.equal(routeJob.data.status, 'draft');
	await expectHttpStatus(
		() =>
			UPDATE_ITEMS(
				routeEvent(
					'PUT',
					'pemilik',
					{
						branch: 'balikpapan',
						job_id: routeJob.data.id,
						items: [{ entity_type: 'produk', entity_id: 'p-route', counted_quantity: 3 }]
					},
					{ branch: 'balikpapan', id: routeJob.data.id }
				) as never
			),
		400
	);
	const itemsResponse = await UPDATE_ITEMS(
		routeEvent(
			'PUT',
			'pemilik',
			{
				branch: 'balikpapan',
				items: [{ entity_type: 'produk', entity_id: 'p-route', counted_quantity: 3 }]
			},
			{ branch: 'balikpapan', id: routeJob.data.id }
		) as never
	);
	assert.equal(itemsResponse.status, 200);
	await expectHttpStatus(
		() =>
			FINALIZE(
				routeEvent(
					'POST',
					'kasir',
					{ branch: 'balikpapan', expected_policy_revision: 1 },
					{ branch: 'balikpapan', id: routeJob.data.id }
				) as never
			),
		403
	);
	const finalizeResponse = await FINALIZE(
		routeEvent(
			'POST',
			'pemilik',
			{ branch: 'balikpapan', expected_policy_revision: 1 },
			{ branch: 'balikpapan', id: routeJob.data.id }
		) as never
	);
	assert.equal(finalizeResponse.status, 200);
	assert.equal(
		await db.prepare("SELECT stok FROM produk WHERE id = 'p-route'").first<number>('stok'),
		3
	);

	await writeStockPolicy(db, balikpapan, {
		expectedRevision: 2,
		mode: 'ignored',
		actor: owner,
		now: '2026-09-24T06:00:00.000Z'
	});
	const cancelCreateResponse = await CREATE(
		routeEvent('POST', 'pemilik', { branch: 'balikpapan' }, { branch: 'balikpapan' }) as never
	);
	const cancelJob = (await cancelCreateResponse.json()) as { data: { id: string } };
	for (let attempt = 0; attempt < 2; attempt++) {
		const response = await CANCEL(
			routeEvent(
				'DELETE',
				'pemilik',
				{ branch: 'balikpapan' },
				{ branch: 'balikpapan', id: cancelJob.data.id }
			) as never
		);
		assert.equal(response.status, 200);
		assert.equal(
			((await response.json()) as { data: { status: string } }).data.status,
			'cancelled'
		);
	}

	function activeEvent(role: string, branch = 'balikpapan') {
		return {
			url: new URL('https://test.invalid/api/pengaturan/stok/reconciliation/active'),
			params: {},
			locals: { authSession: session(role, branch) },
			platform: {
				env: {
					DB_SAMARINDA_GROUP: db,
					DB_BALIKPAPAN_GROUP: db
				}
			}
		};
	}

	const emptyActive = (await ACTIVE(activeEvent('pemilik') as never)) as Response;
	assert.equal(emptyActive.status, 200);
	assert.equal(((await emptyActive.json()) as { data: { job: null } }).data.job, null);
	await expectHttpStatus(() => ACTIVE(activeEvent('kasir') as never), 403);

	const activeCreate = await CREATE(
		routeEvent('POST', 'pemilik', { branch: 'balikpapan' }, { branch: 'balikpapan' }) as never
	);
	const activeJob = (await activeCreate.json()) as { data: { id: string } };
	const foundActive = (await ACTIVE(activeEvent('pemilik') as never)) as Response;
	assert.equal(
		((await foundActive.json()) as { data: { job: { id: string } } }).data.job.id,
		activeJob.data.id
	);
	await CANCEL(
		routeEvent(
			'DELETE',
			'pemilik',
			{ branch: 'balikpapan' },
			{ branch: 'balikpapan', id: activeJob.data.id }
		) as never
	);
	const goneActive = (await ACTIVE(activeEvent('pemilik') as never)) as Response;
	assert.equal(((await goneActive.json()) as { data: { job: null } }).data.job, null);
}
