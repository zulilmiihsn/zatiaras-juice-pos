import { expect, type Page, type WebSocketRoute } from '@playwright/test';
import { loginAsOwner } from '../helpers';

export async function socketHealth(page: Page) {
	return page.evaluate(async () => {
		const client = await import(/* @vite-ignore */ '/src/lib/realtime/durableObjectClient.ts');
		return { ...client.getRealtimeHealth(), online: navigator.onLine };
	});
}

export async function refreshBadge(page: Page) {
	return page.evaluate(async () => {
		const { orderQueueBadge } = await import(
			/* @vite-ignore */ '/src/lib/stores/orderQueueBadgeState.svelte.ts'
		);
		await orderQueueBadge.refresh();
		return { count: orderQueueBadge.count, source: orderQueueBadge.countSource };
	});
}

export async function openBadgeSession(page: Page) {
	const sockets: WebSocketRoute[] = [];
	// Keep HTTP and the isolated D1 fixture live. Offline emulation alone does not drop an open WS.
	await page.routeWebSocket('**/api/realtime?*', (socket) => {
		sockets.push(socket);
		socket.onMessage((message) => {
			if (message === 'ping') socket.send('pong');
		});
	});
	await loginAsOwner(page);
	await expect
		.poll(() => socketHealth(page))
		.toMatchObject({ connected: true, branch: 'samarinda', online: true });
	const initial = await refreshBadge(page);
	expect(initial.source).toBe('server');
	await page.clock.install();
	await page.clock.pauseAt(new Date((await page.evaluate(() => Date.now())) + 5000));
	return { sockets, initial: initial.count };
}
