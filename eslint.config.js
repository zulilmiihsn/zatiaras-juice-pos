import prettier from 'eslint-config-prettier';
import { includeIgnoreFile } from '@eslint/compat';
import js from '@eslint/js';
import svelte from 'eslint-plugin-svelte';
import globals from 'globals';
import { fileURLToPath } from 'node:url';
import ts from 'typescript-eslint';
import svelteConfig from './svelte.config.js';

const gitignorePath = fileURLToPath(new URL('./.gitignore', import.meta.url));

export default ts.config(
	includeIgnoreFile(gitignorePath),
	js.configs.recommended,
	...ts.configs.recommended,
	...svelte.configs.recommended,
	prettier,
	...svelte.configs.prettier,
	{
		languageOptions: {
			globals: { ...globals.browser, ...globals.node }
		},
		rules: {
			'no-restricted-imports': [
				'error',
				{
					paths: [
						{
							name: '@lucide/svelte',
							message:
								'Import ikon dari @lucide/svelte/icons/<nama> agar hydration tidak memuat barrel.'
						}
					]
				}
			],
			// typescript-eslint strongly recommend that you do not use the no-undef lint rule on TypeScript projects.
			// see: https://typescript-eslint.io/troubleshooting/faqs/eslint/#i-get-errors-from-the-no-undef-rule-about-global-variables-not-being-defined-even-though-there-are-no-typescript-errors
			'no-undef': 'off',
			// Svelte templates need separate handling; unused-vars is enforced explicitly below.
			'@typescript-eslint/no-unused-vars': 'off',
			// Svelte each-key is best practice but not critical
			'svelte/require-each-key': 'off',
			// Empty interfaces extend parent — common in type augmentation
			'@typescript-eslint/no-empty-object-type': 'off',
			// Pre-existing: lexical declarations in switch case blocks
			'no-case-declarations': 'off',
			// Pre-existing: $state + $effect pattern still acceptable during migration
			'svelte/prefer-writable-derived': 'off',
			// New ESLint 10 recommendations conflict with established error-wrapping and assignment patterns.
			'preserve-caught-error': 'off',
			'no-useless-assignment': 'off',
			// Pre-existing: {@html} used intentionally for markdown rendering
			'svelte/no-at-html-tags': 'off',
			// Keep current Svelte 5 state and navigation patterns until migrated deliberately.
			'svelte/prefer-svelte-reactivity': 'off',
			'svelte/no-unused-props': 'off',
			'svelte/no-navigation-without-resolve': 'off'
		}
	},
	{
		files: ['**/*.svelte', '**/*.svelte.ts', '**/*.svelte.js'],
		languageOptions: {
			parserOptions: {
				projectService: true,
				extraFileExtensions: ['.svelte'],
				parser: ts.parser,
				svelteConfig
			}
		}
	},
	{
		files: ['**/*.ts', '**/*.svelte', '**/*.js', '**/*.mjs'],
		rules: {
			'@typescript-eslint/no-unused-vars': [
				'error',
				{
					argsIgnorePattern: '^_',
					caughtErrors: 'none',
					destructuredArrayIgnorePattern: '^_',
					ignoreRestSiblings: true,
					varsIgnorePattern: '^_'
				}
			]
		}
	}
);
