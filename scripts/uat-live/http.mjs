export function rows(value) {
	if (Array.isArray(value)) return value;
	if (Array.isArray(value?.data)) return value.data;
	if (Array.isArray(value?.results)) return value.results;
	if (Array.isArray(value?.result)) return value.result;
	if (Array.isArray(value?.result?.[0]?.results)) return value.result[0].results;
	return [];
}

export function getSetCookies(headers) {
	if (typeof headers?.getSetCookie === 'function') return headers.getSetCookie();
	const cookie = headers?.get?.('set-cookie');
	return cookie ? [cookie] : [];
}

export function cookiePair(cookies, name) {
	const cookie = cookies.find((item) => item.startsWith(`${name}=`));
	return cookie ? cookie.split(';')[0] : '';
}

export async function responseJson(response) {
	return response.json().catch(() => null);
}

export async function login(fetchImpl, baseUrl, branch, username, password) {
	const csrfResponse = await fetchImpl(`${baseUrl}/api/csrf`);
	if (!csrfResponse.ok) throw new Error(`CSRF ${username} gagal: HTTP ${csrfResponse.status}`);
	const csrfJson = await responseJson(csrfResponse);
	const csrfCookie = cookiePair(getSetCookies(csrfResponse.headers), 'zatiaras_csrf');
	if (!csrfJson?.token || !csrfCookie) throw new Error(`CSRF ${username} tidak lengkap`);
	const loginResponse = await fetchImpl(`${baseUrl}/api/veriflogin`, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			'x-csrf-token': csrfJson.token,
			Cookie: csrfCookie
		},
		body: JSON.stringify({ username, password, branch })
	});
	const payload = await responseJson(loginResponse);
	if (!loginResponse.ok || !payload?.success) {
		throw new Error(`Login ${username} gagal: HTTP ${loginResponse.status}`);
	}
	const sidCookie = cookiePair(getSetCookies(loginResponse.headers), 'zatiaras_sid');
	if (!sidCookie) throw new Error(`Session cookie ${username} tidak tersedia`);
	return {
		csrfToken: csrfJson.token,
		cookie: `${csrfCookie}; ${sidCookie}`,
		user: {
			username: String(payload?.user?.username ?? username),
			role: String(payload?.user?.role ?? '')
		}
	};
}

export async function logout(fetchImpl, baseUrl, auth) {
	if (!auth?.cookie) return;
	const response = await fetchImpl(`${baseUrl}/api/logout`, {
		method: 'POST',
		headers: {
			Cookie: auth.cookie,
			'X-CSRF-Token': auth.csrfToken
		}
	});
	if (!response.ok) throw new Error(`Logout ${auth.user?.username ?? 'UAT'} gagal`);
}

export async function requestJson(fetchImpl, baseUrl, path, { auth, method = 'GET', body } = {}) {
	const headers = {};
	if (auth?.cookie) headers.Cookie = auth.cookie;
	if (body !== undefined) headers['Content-Type'] = 'application/json';
	if (method !== 'GET' && auth?.csrfToken) headers['X-CSRF-Token'] = auth.csrfToken;
	const response = await fetchImpl(`${baseUrl}${path}`, {
		method,
		headers,
		body: body === undefined ? undefined : JSON.stringify(body)
	});
	return { ok: response.ok, status: response.status, body: await responseJson(response) };
}
