import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

/**
 * Default Node menutup socket keep-alive yang diam 5 detik. Tes yang menahan respons
 * lebih lama membuat klien Playwright memakai ulang socket yang sedang ditutup (ECONNRESET),
 * sedangkan Linux dapat mengirim EPIPE saat klien memutus stream unduhan di tengah penulisan.
 */
export function attachE2eSocketGuard(httpServer) {
	httpServer.keepAliveTimeout = 120_000;
	httpServer.headersTimeout = 121_000;
	httpServer.on('connection', (socket) => {
		// WebKit can reset an upgraded dev connection when its context closes on Windows,
		// and Linux emits EPIPE when a test aborts an active response stream mid-write.
		// The connection owns these expected disconnects; other socket failures still fail the run.
		socket.on('error', (error) => {
			if (error.code !== 'ECONNRESET' && error.code !== 'EPIPE') throw error;
		});
	});
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
	// Separate process: the adapter owns its workerd proxy until process exit.
	// Parent waits for this process before deleting ONLY its temporary persistence.
	let server;
	let stopping = false;
	async function stop() {
		if (stopping) return;
		stopping = true;
		const timer = setTimeout(() => process.exit(1), 15000);
		try {
			await server?.close();
			clearTimeout(timer);
			process.exit(0);
		} catch {
			process.exit(1);
		}
	}
	process.on('message', (message) => {
		if (message === 'shutdown') void stop();
	});
	process.on('disconnect', () => void stop());
	process.on('SIGTERM', () => void stop());
	process.on('SIGINT', () => void stop());

	try {
		server = await createServer({
			mode: 'e2e',
			logLevel: 'warn',
			// Tests never edit watched files. Avoid sending Vite HMR frames to browsers that
			// deliberately disconnect; real application realtime uses its own endpoint.
			server: { host: '127.0.0.1', port: 0, hmr: false }
		});
		if (server.httpServer) {
			attachE2eSocketGuard(server.httpServer);
		}
		await server.listen();
		const address = server.httpServer?.address();
		if (!address || typeof address === 'string') throw new Error('E2E server address unavailable');
		process.send?.({ port: address.port });
	} catch (error) {
		console.error('[e2e-server]', error instanceof Error ? error.message : String(error));
		process.exit(1);
	}
}
