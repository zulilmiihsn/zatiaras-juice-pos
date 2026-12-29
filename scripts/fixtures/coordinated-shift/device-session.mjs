import assert from 'node:assert/strict';

export async function verifyDeviceSessions({ post, profile, password }) {
	const enroll = () => post('berau', 'device/enroll', profile);
	const [device1, device2] = await Promise.all([enroll(), enroll()]);
	assert.ok(device1.token && device2.token && device1.token !== device2.token);
	const login = (token, pass = password, branch = 'berau') =>
		post(branch, 'device/login', { token, username: profile.username, password: pass });
	assert.equal((await login(device1.token, 'invalid')).ok, false);
	assert.equal((await login(device1.token, password, 'samarinda')).ok, false);
	const [s1, s2] = await Promise.all([login(device1.token), login(device2.token)]);
	assert.ok(s1.ok && s2.ok && s1.sid !== s2.sid);
	const open = (device, session, id, cash = 100000) =>
		post('berau', 'device/shift-open', {
			token: device.token,
			sid: session.sid,
			id,
			openingCash: cash,
			userId: 'spoofed'
		});
	const check = (token, sid) => post('berau', 'device/session', { token, sid });
	const webDevice = await enroll();
	const web = {
		token: webDevice.token,
		sid: 'web:berau.' + crypto.randomUUID(),
		userId: profile.userId,
		expiresAt: Date.now() + 3600000
	};
	const bind = (fields) => post('berau', 'device/bind-web', fields);
	assert.equal((await bind({ ...web, userId: 'other' })).ok, false);
	assert.equal((await bind(web)).ok, true);
	const later = { ...web, expiresAt: Date.now() + 6 * 3600000 };
	assert.equal((await bind(later)).ok, true);
	assert.equal((await check(web.token, web.sid)).expiresAt, later.expiresAt);
	assert.equal((await bind({ ...web, sid: 'web:berau.' + crypto.randomUUID() })).ok, false);
	await post('berau', 'device/logout', web);
	assert.equal((await bind(later)).ok, false);
	assert.equal((await check(web.token, web.sid)).ok, false);
	assert.equal((await post('berau', 'device/web-status', { sid: web.sid })).revoked, true);
	const delayed = {
		...web,
		token: (await enroll()).token,
		sid: 'web:berau.' + crypto.randomUUID()
	};
	await post('berau', 'device/logout', delayed);
	assert.equal((await bind(delayed)).ok, false);
	assert.deepEqual(await check(device2.token, s1.sid), { ok: false });
	assert.equal((await check(device2.token, s2.sid)).shiftStatus.state, 'uninitialized');
	assert.equal((await open(device2, s1, 'a')).ok, false);
	assert.equal((await open(device1, s1, 'a')).status, 'uninitialized');
	await post('berau', 'seed-closed', null);
	assert.equal((await open(device1, s1, 'a')).status, 'policy-blocked');
	assert.equal((await check(device2.token, s2.sid)).shiftStatus.state, 'policy-blocked');
	await post('berau', 'seed-unlocked', null);
	assert.equal((await check(device2.token, s2.sid)).shiftStatus.state, 'closed');
	const opened = await Promise.all([open(device1, s1, 'a'), open(device2, s2, 'b')]);
	assert.deepEqual(opened.map((r) => r.status).sort(), ['already-open', 'opened']);
	assert.equal(opened[0].shift.userId, profile.userId);
	assert.deepEqual(opened[0].shift, opened[1].shift);
	assert.equal((await open(device1, s1, 'a')).status, 'replayed');
	assert.equal((await open(device2, s2, 'c', 123)).status, 'conflict');
	assert.deepEqual((await check(device2.token, s2.sid)).shiftStatus, {
		state: 'open',
		id: opened[0].shift.id,
		openingCash: 100000,
		salesSummary: { cashSales: 0, nonCashSales: 0, saleCount: 0, expectedCash: 100000 }
	});
	assert.equal((await check(device2.token, s1.sid)).ok, false);
	await post('berau', 'device/logout', { token: device1.token, sid: s1.sid });
	assert.equal((await check(device1.token, s1.sid)).ok, false);
	assert.equal((await check(device2.token, s2.sid)).ok, true);
	return { device1, s1, opened, device2, s2, check, open, login };
}

export async function verifyOwnerDevice({ post, profile, password, device1, check }) {
	const ownerDevice = await post('berau', 'device/enroll', {
		...profile,
		username: 'pemilik',
		userId: 'owner-1',
		role: 'pemilik'
	});
	assert.ok(ownerDevice.token);
	const ownerLogin = { username: 'pemilik', password, token: ownerDevice.token };
	assert.equal(
		(await post('berau', 'device/login', { ...ownerLogin, token: device1.token })).ok,
		false
	);
	const ownerSession = await post('berau', 'device/login', ownerLogin);
	assert.equal(ownerSession.ok, true);
	const identity = await check(ownerDevice.token, ownerSession.sid);
	assert.equal(identity.userId, 'owner-1');
	assert.equal(identity.scope, 'operasional');
	const ownerProfile = { ...profile, username: 'pemilik', userId: 'owner-1', role: 'pemilik' };
	const otherOwnerDevice = await post('berau', 'device/enroll', ownerProfile);
	assert.equal(identity.role, undefined, 'never issue general owner authority');
	const revoke = () =>
		post('berau', 'device/revoke-credential', {
			userId: ownerProfile.userId,
			credentialVersion: ownerProfile.credentialVersion
		});
	assert.equal((await revoke()).ok, true);
	assert.equal((await check(ownerDevice.token, ownerSession.sid)).ok, false);
	assert.equal(
		(await post('berau', 'device/login', { ...ownerLogin, token: otherOwnerDevice.token })).ok,
		false
	);
	assert.equal((await post('berau', 'device/enroll', ownerProfile)).ok, false);
	const newOwner = await post('berau', 'device/enroll', {
		...ownerProfile,
		credentialVersion: '2026-01-02T00:00:00.000Z'
	});
	assert.ok(newOwner.token);
	assert.equal((await revoke()).ok, true);
	assert.equal(
		(await post('berau', 'device/login', { ...ownerLogin, token: newOwner.token })).ok,
		true
	);
	assert.equal((await post('samarinda', 'device/enroll', ownerProfile)).ok, true);
	const input = { id: 'hp1', userId: 'kasir', openingCash: 100000, openedAt: 1000 };
	assert.equal((await post('balikpapan', 'open', input)).status, 'uninitialized');
	await post('berau', 'seed-closed', null);
	const [a, b] = await Promise.all([
		post('berau', 'open', input),
		post('berau', 'open', { ...input, id: 'hp2' })
	]);
	assert.deepEqual([a.status, b.status].sort(), ['already-open', 'opened']);
	assert.deepEqual(a.shift, b.shift);
	assert.equal(
		(await post('berau', 'open', { ...input, id: 'hp3', openingCash: 20000 })).status,
		'conflict'
	);
	assert.equal((await post('berau', 'open', input)).status, 'replayed');
	assert.equal((await post('samarinda', 'open', input)).status, 'uninitialized');
}
