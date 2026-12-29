import { open, writeFile, rename, readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

export async function fsyncPath(path) {
	const handle = await open(path, 'r+');
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
}

export async function atomicWriteJournal(path, value) {
	const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
	await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, {
		mode: 0o600,
		flag: 'wx'
	});
	await fsyncPath(temporary);
	await rename(temporary, path);
	await fsyncPath(path);
	const readback = JSON.parse(await readFile(path, 'utf8'));
	if (JSON.stringify(readback) !== JSON.stringify(value)) {
		throw new Error('Journal readback tidak cocok');
	}
	return readback;
}

export async function readJournal(path) {
	try {
		return JSON.parse(await readFile(path, 'utf8'));
	} catch (error) {
		if (error?.code === 'ENOENT') return null;
		throw error;
	}
}
