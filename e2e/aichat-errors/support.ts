import { expect, type Page } from '@playwright/test';
import { backgroundScrollProbe } from '../helpers';

export async function expectBackgroundUnmoved(page: Page) {
	const probe = await backgroundScrollProbe(page);
	expect(probe.actual).toBeCloseTo(probe.expected, 0);
}

export async function installReportStreamFixture(page: Page, initialText = '') {
	await page.addInitScript((text) => {
		type Entry = { controller: ReadableStreamDefaultController<Uint8Array>; cancelled: boolean };
		const streams: Entry[] = [];
		const fixture = window as Window & { reportStreams?: Entry[]; aiStream?: Entry['controller'] };
		fixture.reportStreams = streams;
		const originalFetch = window.fetch.bind(window);
		window.fetch = (input, init) => {
			const url = new URL(input instanceof Request ? input.url : String(input), location.href);
			if (url.pathname !== '/api/aichat' || url.search || init?.method !== 'POST')
				return originalFetch(input, init);
			let entry: Entry;
			const body = new ReadableStream<Uint8Array>({
				start(controller) {
					entry = { controller, cancelled: false };
					streams.push(entry);
					fixture.aiStream = controller;
					if (text)
						controller.enqueue(
							new TextEncoder().encode('data: ' + JSON.stringify({ type: 'token', text }) + '\n\n')
						);
				},
				cancel() {
					entry.cancelled = true;
				}
			});
			return Promise.resolve(
				new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
			);
		};
	}, initialText);
}
