import assert from 'node:assert/strict';

export const workerVersionId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export function soleWorkerVersion({ deployments }) {
	const versions = deployments?.[0]?.versions;
	assert.equal(versions?.length, 1, 'Worker harus melayani satu versi saja');
	assert.equal(versions[0].percentage, 100, 'Worker harus melayani satu versi saja');
	assert.match(versions[0].version_id, workerVersionId);
	return versions[0].version_id;
}

/** Promote prepared versions only. A deployment or rollback never rewrites data bindings. */
export async function rolloutWorkerVersions(plan, { active, promote, verify, finalize }) {
	assert.ok(plan.length && new Set(plan.map(({ branch }) => branch)).size === plan.length);
	for (const target of plan) {
		assert.match(target.before, workerVersionId);
		assert.match(target.next, workerVersionId);
		assert.notEqual(target.before, target.next);
		assert.equal(await active(target), target.before, `${target.branch}: versi aktif berubah`);
	}
	const attempted = [];
	try {
		for (const target of plan) {
			assert.equal(await active(target), target.before, `${target.branch}: versi aktif berubah`);
			const change = { target, observedNext: false };
			attempted.push(change);
			await promote(target, target.next);
			assert.equal(
				await active(target),
				target.next,
				`${target.branch}: versi baru belum terkonfirmasi`
			);
			change.observedNext = true;
			await verify(target, target.next);
			assert.equal(await active(target), target.next, `${target.branch}: versi aktif berubah`);
		}
		for (const target of plan)
			assert.equal(await active(target), target.next, `${target.branch}: versi aktif berubah`);
		if (finalize) await finalize();
	} catch (cause) {
		const failures = [];
		for (const { target, observedNext } of attempted.reverse()) {
			try {
				const current = await active(target);
				if (current === target.next) await promote(target, target.before);
				else {
					assert.equal(
						current,
						target.before,
						`${target.branch}: rollback tidak boleh menimpa versi lain`
					);
					// A promotion with a lost response may still take effect after this read.
					assert.ok(observedNext, `${target.branch}: hasil perpindahan belum diketahui`);
				}
				assert.equal(await active(target), target.before, `${target.branch}: rollback belum aktif`);
				await verify(target, target.before);
				assert.equal(
					await active(target),
					target.before,
					`${target.branch}: versi aktif berubah setelah rollback`
				);
			} catch (error) {
				failures.push(error);
			}
		}
		if (failures.length)
			throw new AggregateError([cause, ...failures], 'Rollback Worker belum terverifikasi', {
				cause
			});
		throw cause;
	}
}
