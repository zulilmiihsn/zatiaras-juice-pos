export function socketMessage(socket, expected) {
	return new Promise((resolveMessage, reject) => {
		const timer = setTimeout(
			() => finish(new Error(`WebSocket message deadline: ${expected}`)),
			5000
		);
		const listener = (event) => {
			if (String(event.data) === expected) finish(undefined, String(event.data));
		};
		const finish = (error, value) => {
			clearTimeout(timer);
			socket.removeEventListener('message', listener);
			if (error) reject(error);
			else resolveMessage(value);
		};
		socket.addEventListener('message', listener);
	});
}

export function closeSocket(socket, reason) {
	if (socket.readyState === 3) return Promise.resolve();
	return new Promise((resolveClose, reject) => {
		const finish = (error) => {
			clearTimeout(timer);
			socket.removeEventListener('close', closed);
			socket.removeEventListener('error', errored);
			if (error) reject(error);
			else resolveClose();
		};
		const closed = () => finish();
		const errored = () => finish(new Error('Owned WebSocket close failed'));
		const timer = setTimeout(
			() => finish(new Error('Owned WebSocket close acknowledgement deadline')),
			5000
		);
		socket.addEventListener('close', closed);
		socket.addEventListener('error', errored);
		if (socket.readyState === 1) socket.close(1000, reason);
	});
}
