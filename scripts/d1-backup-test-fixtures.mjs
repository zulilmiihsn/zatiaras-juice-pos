import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { EXPECTED_BINDINGS } from './d1-backup.mjs';

export const CONFIG = JSON.stringify({
	d1_databases: EXPECTED_BINDINGS.map((binding, index) => ({
		binding,
		database_name: `db-${index + 1}`,
		database_id: `${index + 1}0000000-0000-4000-8000-00000000000${index + 1}`
	}))
});

export async function sandbox() {
	const root = await mkdtemp(join(tmpdir(), 'zatiaras-backup-test-'));
	const repo = join(root, 'workspace', 'repo');
	const external = join(root, 'external');
	await mkdir(repo, { recursive: true });
	await mkdir(external, { recursive: true });
	return {
		root,
		repo,
		workspace: dirname(repo),
		external,
		async cleanup() {
			await rm(root, { recursive: true, force: true });
		}
	};
}

export function fakeRunner({ mismatch = false, zeroByte = false, secrets = [] } = {}) {
	const calls = [];
	const runner = async (args, options) => {
		calls.push({ args, options });
		for (const secret of secrets) {
			assert.equal(JSON.stringify(args).includes(secret), false);
		}
		const operation = args[4];
		const name = args[5];
		if (operation === 'info') {
			const index = Number(name.slice(-1));
			return {
				status: 0,
				stderr: '',
				stdout: JSON.stringify({
					name: mismatch ? 'wrong-target' : name,
					uuid: `${index}0000000-0000-4000-8000-00000000000${index}`,
					version: 'production'
				})
			};
		}
		if (operation === 'export') {
			const output = args[args.indexOf('--output') + 1];
			await writeFile(output, zeroByte ? '' : `PRAGMA foreign_keys=OFF;\n-- ${name}\n`, 'utf8');
			return { status: 0, stderr: '', stdout: '' };
		}
		throw new Error('unexpected fake operation');
	};
	return { runner, calls };
}

export async function activeFixture(box) {
	const branches = ['samarinda', 'balikpapan', 'berau'];
	const inventory = { schema: 'zatiaraspos-d1-active-inventory-v1', branches: {} };
	const tokens = [];
	for (const [i, branch] of branches.entries()) {
		const token = `fixture-credential-${branch}`;
		tokens.push(token);
		const account = String(i + 1).repeat(32);
		const id = `${i + 4}0000000-0000-4000-8000-00000000000${i + 1}`;
		const key = `BRANCH_CF_TOKEN_${branch.toUpperCase()}`;
		const file = join(box.external, `${branch}.env`);
		await writeFile(file, `${key}=${token}\nCLOUDFLARE_ACCOUNT_ID=${account}\n`);
		inventory.branches[branch] = {
			account_id: account,
			database_id: id,
			token_env_file: file,
			token_env_key: key
		};
	}
	const activeInventory = join(box.external, 'active.json');
	const save = () => writeFile(activeInventory, JSON.stringify(inventory));
	await save();
	return {
		branches,
		inventory,
		tokens,
		save,
		options: { activeInventory, repoRoot: box.repo, workspaceRoot: box.workspace },
		outputDir: join(box.external, 'backups')
	};
}

export function activeRunner(fixture, mismatch) {
	const operations = [];
	const runner = async (args, { env }) => {
		const [operation, name] = args.slice(4, 6);
		operations.push(operation);
		const branch = fixture.branches.find((b) => name === `zatiaraspos-${b}`);
		assert.ok(branch);
		const i = fixture.branches.indexOf(branch);
		assert.equal(JSON.stringify(args).includes(fixture.tokens[i]), false);
		const expected = fixture.inventory.branches[branch];
		assert.deepEqual(env, {
			CLOUDFLARE_ACCOUNT_ID: expected.account_id,
			CLOUDFLARE_API_TOKEN: fixture.tokens[i]
		});
		const config = JSON.parse(await readFile(args[args.indexOf('--config') + 1], 'utf8'));
		assert.deepEqual(config, {
			account_id: expected.account_id,
			d1_databases: [
				{ binding: EXPECTED_BINDINGS[i], database_name: name, database_id: expected.database_id }
			]
		});
		if (operation === 'info')
			return {
				stdout: JSON.stringify({
					name,
					uuid:
						branch === mismatch
							? fixture.inventory.branches.samarinda.database_id
							: expected.database_id
				})
			};
		assert.equal(operation, 'export');
		await writeFile(args[args.indexOf('--output') + 1], 'PRAGMA foreign_keys=OFF;\n');
		return { stdout: '' };
	};
	return { operations, runner };
}
