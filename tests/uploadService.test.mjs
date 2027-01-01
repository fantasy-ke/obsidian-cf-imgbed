import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test, { after } from 'node:test';
import { build } from 'esbuild';

const obsidianStub = `
export class TFile { constructor(p) { this.path = p; } }
export class TFolder { constructor(p) { this.path = p; } }
export class Notice { constructor(message) { (globalThis.__notices ??= []).push(String(message)); } }
export function getLanguage() { return 'zh'; }
export function moment() { return { format: () => '2026-01-01' }; }
export function normalizePath(p) { return String(p); }
export async function requestUrl(req) {
	globalThis.__capturedRequests.push(req);
	return { status: 200, json: [{ src: '/file/demo.png' }] };
}
`;

const stubObsidian = {
	name: 'stub-obsidian',
	setup(builder) {
		builder.onResolve({ filter: /^obsidian$/ }, () => ({ path: 'obsidian', namespace: 'stub' }));
		builder.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: obsidianStub, loader: 'js' }));
	}
};

const buildDir = await mkdtemp(path.join(tmpdir(), 'cf-imgbed-upload-test-'));
const bundlePath = path.join(buildDir, 'uploadService.mjs');
after(() => rm(buildDir, { recursive: true, force: true }));

await build({
	stdin: {
		contents: "export * from './src/upload/uploadService.ts'; export { DEFAULT_SETTINGS } from './src/types/index.ts';",
		resolveDir: process.cwd(),
		loader: 'js'
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'node18',
	outfile: bundlePath,
	plugins: [stubObsidian]
});

const { UploadService, DEFAULT_SETTINGS } = await import(pathToFileURL(bundlePath).href);

function createApp() {
	return {
		workspace: {
			getActiveFile: () => null
		},
		vault: {
			getAbstractFileByPath: () => null,
			createFolder: async () => {},
			createBinary: async () => {},
			modifyBinary: async () => {}
		}
	};
}

function createSampleFile() {
	return new File([new Uint8Array([137, 80, 78, 71])], 'demo.png', { type: 'image/png' });
}

test('uploadImage strips trailing slash from apiUrl to avoid //upload 405 and //file return URL', async () => {
	globalThis.__capturedRequests = [];
	const service = new UploadService(createApp(), {
		...DEFAULT_SETTINGS,
		apiUrl: 'https://img.example.com/',
		authCode: 'secret',
		returnFormat: 'default',
		showSuccessNotification: false,
		showErrorNotification: false
	});

	const returnedUrl = await service.uploadImage(createSampleFile());
	assert.equal(globalThis.__capturedRequests.length, 1);
	const requestUrl = new URL(globalThis.__capturedRequests[0].url);
	assert.equal(requestUrl.origin, 'https://img.example.com');
	assert.equal(requestUrl.pathname, '/upload');
	assert.equal(returnedUrl, 'https://img.example.com/file/demo.png');
});

test('uploadImage handles apiUrl ending with /upload/ without duplicating /upload', async () => {
	globalThis.__capturedRequests = [];
	const service = new UploadService(createApp(), {
		...DEFAULT_SETTINGS,
		apiUrl: 'https://img.example.com/upload/',
		authCode: 'secret',
		returnFormat: 'default',
		showSuccessNotification: false,
		showErrorNotification: false
	});

	const returnedUrl = await service.uploadImage(createSampleFile());
	assert.equal(globalThis.__capturedRequests.length, 1);
	const requestUrl = new URL(globalThis.__capturedRequests[0].url);
	assert.equal(requestUrl.pathname, '/upload');
	assert.equal(returnedUrl, 'https://img.example.com/file/demo.png');
});

test('uploadImage trims whitespace and trailing slashes for subpath apiUrl and customReturnBaseUrl', async () => {
	globalThis.__capturedRequests = [];
	const service = new UploadService(createApp(), {
		...DEFAULT_SETTINGS,
		apiUrl: '  https://img.example.com/api///  ',
		customReturnBaseUrl: '  https://cdn.example.com/images/  ',
		authCode: 'secret',
		returnFormat: 'default',
		showSuccessNotification: false,
		showErrorNotification: false
	});

	const returnedUrl = await service.uploadImage(createSampleFile());
	assert.equal(globalThis.__capturedRequests.length, 1);
	const requestUrl = new URL(globalThis.__capturedRequests[0].url);
	assert.equal(requestUrl.pathname, '/api/upload');
	assert.equal(returnedUrl, 'https://cdn.example.com/images/file/demo.png');
});
