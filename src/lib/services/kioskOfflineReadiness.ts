export async function verifyKioskOfflineShell(): Promise<boolean> {
	try {
		const worker = (await navigator.serviceWorker?.getRegistration('/pos'))?.active;
		if (!worker || worker.state !== 'activated') return false;
		return await new Promise<boolean>((resolve) => {
			const channel = new MessageChannel();
			const finish = (value: boolean) => {
				clearTimeout(timeout);
				channel.port1.close();
				channel.port2.close();
				resolve(value);
			};
			const timeout = setTimeout(() => finish(false), 2_000);
			channel.port1.onmessage = (event: MessageEvent<unknown>) => finish(event.data === true);
			try {
				worker.postMessage({ type: 'POS_OFFLINE_SHELL' }, [channel.port2]);
			} catch {
				finish(false);
			}
		});
	} catch {
		return false;
	}
}
