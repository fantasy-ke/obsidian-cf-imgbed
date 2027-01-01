import { App, Notice, getLanguage, normalizePath, requestUrl, TFile, TFolder } from 'obsidian';
import { CFImageBedSettings } from '../types';
import { ClientCompressor } from '../utils/clientCompressor';
import { ClientWatermark } from '../utils/clientWatermark';
import { buildCustomUploadFile, resolveTemplatePath } from '../utils/templateResolver';
import { I18n, resolveLanguage } from '../utils/i18n';

interface UploadRuntimeConfig {
	file: File;
	uploadNameType: string;
	uploadFolder: string;
	backupPath: string;
}

export function normalizeBaseUrl(url: string): string {
	return url.trim().replace(/\/+$/, '');
}

export function normalizeApiBaseUrl(apiUrl: string): string {
	return normalizeBaseUrl(apiUrl).replace(/\/upload$/i, '');
}

export function buildUploadUrl(apiUrl: string, params: URLSearchParams): string {
	return `${normalizeApiBaseUrl(apiUrl)}/upload?${params.toString()}`;
}

export function buildReturnUrl(baseUrl: string, src: string): string {
	const trimmedSrc = src.trim();
	if (/^https?:\/\//i.test(trimmedSrc)) {
		return trimmedSrc;
	}
	const normalizedBase = normalizeBaseUrl(baseUrl);
	const normalizedSrc = trimmedSrc.startsWith('/') ? trimmedSrc : `/${trimmedSrc}`;
	return `${normalizedBase}${normalizedSrc}`;
}

export class UploadService {
	private i18n = new I18n(resolveLanguage(getLanguage()));

	constructor(
		private app: App,
		private settings: CFImageBedSettings
	) {}

	private isDevelopmentBuild(): boolean {
		const runtime = globalThis as typeof globalThis & {
			process?: {
				env?: {
					NODE_ENV?: string;
				};
			};
		};

		return runtime.process?.env?.NODE_ENV !== 'production';
	}

	private debugLog(message: string): void {
		if (this.isDevelopmentBuild()) {
			console.debug(message);
		}
	}

	private syncLanguage(): void {
		this.i18n.setLanguage(this.settings.language || resolveLanguage(getLanguage()));
	}

	async uploadImage(
		file: File,
		options: { showErrorNotice?: boolean; noteFile?: TFile | null } = {}
	): Promise<string | null> {
		this.syncLanguage();

		if (!normalizeApiBaseUrl(this.settings.apiUrl) || (!this.settings.authCode && !this.settings.apiToken)) {
			if (options.showErrorNotice !== false) {
				new Notice(this.i18n.t('notices.uploadConfigRequired'));
			}
			return null;
		}

		try {
			const runtimeConfig = this.resolveUploadRuntimeConfig(file, options.noteFile ?? this.app.workspace.getActiveFile());

			// 检查文件类型
			if (!this.isAllowedFileType(runtimeConfig.file)) {
				if (options.showErrorNotice !== false) {
					new Notice(this.i18n.t('notices.unsupportedFileType', { type: runtimeConfig.file.type }));
				}
				return null;
			}

			// 检查文件大小
			if (!this.isFileSizeAllowed(runtimeConfig.file)) {
				if (options.showErrorNotice !== false) {
					new Notice(this.i18n.t('notices.fileSizeExceeded', {
						size: ClientCompressor.formatFileSize(runtimeConfig.file.size)
					}));
				}
				return null;
			}

			// 客户端处理（水印 + 压缩）
			let processedFile = runtimeConfig.file;
			
			// 1. 添加水印
			if (this.settings.enableWatermark && ClientWatermark.isWatermarkable(runtimeConfig.file)) {
				this.debugLog('CF ImageBed: Starting watermark addition');
				processedFile = await ClientWatermark.addWatermark(
					processedFile,
					this.settings.watermarkText,
					this.settings.watermarkPosition,
					this.settings.watermarkSize,
					this.settings.watermarkOpacity
				);
			}
			
			// 2. 客户端压缩
			if (this.settings.enableClientCompress && ClientCompressor.isCompressible(processedFile)) {
				this.debugLog('CF ImageBed: Starting client compression');
				processedFile = await ClientCompressor.compressImage(
					processedFile, 
					this.settings.targetSize, 
					this.settings.compressThreshold
				);
				
				// 显示压缩结果
				const originalSize = ClientCompressor.formatFileSize(runtimeConfig.file.size);
				const processedSize = ClientCompressor.formatFileSize(processedFile.size);
				this.debugLog(`CF ImageBed: Processing complete - Original: ${originalSize}, Processed: ${processedSize}`);
			}

			const result = this.shouldUseChunkedUpload(processedFile)
				? await this.chunkedUpload(processedFile, runtimeConfig)
				: await this.simpleUpload(processedFile, runtimeConfig);

			const src = this.extractSrc(result);
			if (src) {
				// 可选：本地备份
				if (this.settings.enableLocalBackup && runtimeConfig.backupPath.trim()) {
					try {
						await this.saveLocalBackup(processedFile, runtimeConfig.backupPath);
				} catch (e) {
					console.warn('CF ImageBed: Local backup failed:', e);
				}
				}
				// 根据返回格式设置决定是否拼接URL
				if (this.settings.returnFormat === 'full') {
					// 完整链接格式，直接返回
					return src;
				} else {
					// 默认格式，需要拼接基础 URL（优先使用自定义前缀，否则回退到 API URL）
					const baseUrl = this.settings.customReturnBaseUrl?.trim()
						? normalizeBaseUrl(this.settings.customReturnBaseUrl)
						: normalizeApiBaseUrl(this.settings.apiUrl);
					return buildReturnUrl(baseUrl, src);
				}
			} else {
				throw new Error(this.i18n.t('errors.serverResponseInvalid'));
			}
		} catch (error) {
			console.error('CF ImageBed: Image upload failed:', error);
			if (options.showErrorNotice !== false && this.settings.showErrorNotification) {
				const errorMessage = error instanceof Error ? error.message : String(error);
				new Notice(
					this.i18n.t('notices.uploadFailed', { message: errorMessage }),
					(this.settings.notificationDuration ?? 5) * 1000
				);
			}
			return null;
		}
	}

	private shouldUseChunkedUpload(file: File): boolean {
		if (!['telegram', 'discord'].includes(this.settings.uploadChannel)) {
			return false;
		}

		if (this.settings.chunkSizeMB <= 0) {
			return false;
		}

		const chunkSizeBytes = this.settings.chunkSizeMB * 1024 * 1024;
		return file.size > chunkSizeBytes;
	}

	private getUploadQueryParams(
		runtimeConfig: UploadRuntimeConfig,
		extraParams?: Record<string, string>
	): URLSearchParams {
		const params = new URLSearchParams({
			uploadChannel: this.settings.uploadChannel,
			uploadNameType: runtimeConfig.uploadNameType,
			returnFormat: this.settings.returnFormat,
			autoRetry: this.settings.autoRetry.toString()
		});

		if (!this.settings.apiToken && this.settings.authCode) {
			params.append('authCode', this.settings.authCode);
		}

		if (this.settings.channelName?.trim()) {
			params.append('channelName', this.settings.channelName.trim());
		}

		if (runtimeConfig.uploadFolder.trim()) {
			params.append('uploadFolder', runtimeConfig.uploadFolder.trim());
		}

		if (this.settings.uploadChannel === 'telegram') {
			params.append('serverCompress', this.settings.serverCompress.toString());
		}

		if (extraParams) {
			for (const [key, value] of Object.entries(extraParams)) {
				params.append(key, value);
			}
		}

		return params;
	}

	private getHeaders(boundary: string): Record<string, string> {
		const headers: Record<string, string> = {
			'Content-Type': `multipart/form-data; boundary=${boundary}`
		};

		if (this.settings.apiToken?.trim()) {
			headers.Authorization = `Bearer ${this.settings.apiToken.trim()}`;
		}

		return headers;
	}

	private async simpleUpload(file: File, runtimeConfig: UploadRuntimeConfig): Promise<unknown> {
		const params = this.getUploadQueryParams(runtimeConfig);
		return this.sendMultipartRequest(params, { file });
	}

	private async chunkedUpload(file: File, runtimeConfig: UploadRuntimeConfig): Promise<unknown> {
		if (this.settings.chunkSizeMB <= 0) {
			throw new Error(this.i18n.t('errors.chunkSizeMustBePositive'));
		}

		const chunkSizeBytes = this.settings.chunkSizeMB * 1024 * 1024;
		const totalChunks = Math.ceil(file.size / chunkSizeBytes);
		const originalFileType = file.type || 'application/octet-stream';

		const initResult = await this.sendMultipartRequest(
			this.getUploadQueryParams(runtimeConfig, { initChunked: 'true' }),
			{
				totalChunks: String(totalChunks),
				originalFileName: file.name,
				originalFileType
			}
		);

		const uploadId = this.extractUploadId(initResult);
		if (!uploadId) {
			throw new Error(this.i18n.t('errors.chunkInitMissingUploadId'));
		}

		for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex++) {
			const start = chunkIndex * chunkSizeBytes;
			const end = Math.min(file.size, start + chunkSizeBytes);
			const chunkBlob = file.slice(start, end, originalFileType);
			const chunkFile = new File([chunkBlob], file.name, { type: originalFileType });

			await this.sendMultipartRequest(
				this.getUploadQueryParams(runtimeConfig, { chunked: 'true' }),
				{
					uploadId,
					chunkIndex: String(chunkIndex),
					totalChunks: String(totalChunks),
					originalFileName: file.name,
					originalFileType,
					file: chunkFile
				}
			);
		}

		return this.sendMultipartRequest(
			this.getUploadQueryParams(runtimeConfig, { chunked: 'true', merge: 'true' }),
			{
				uploadId,
				totalChunks: String(totalChunks),
				originalFileName: file.name,
				originalFileType
			}
		);
	}

	private async sendMultipartRequest(
		params: URLSearchParams,
		fields: Record<string, string | File>
	): Promise<unknown> {
		const boundary = '----WebKitFormBoundary' + Math.random().toString(36).substring(2);
		const body = await this.buildMultipartBody(boundary, fields);
		const response = await requestUrl({
			url: buildUploadUrl(this.settings.apiUrl, params),
			method: 'POST',
			body: body.buffer,
			headers: this.getHeaders(boundary)
		});

		if (response.status !== 200) {
			throw new Error(this.i18n.t('errors.uploadHttpFailed', { status: response.status }));
		}

		return response.json;
	}

	private async buildMultipartBody(
		boundary: string,
		fields: Record<string, string | File>
	): Promise<Uint8Array> {
		const encoder = new TextEncoder();
		const parts: Uint8Array[] = [];
		let totalLength = 0;

		for (const [name, value] of Object.entries(fields)) {
			if (value instanceof File) {
				const header = encoder.encode(
					`--${boundary}\r\n` +
					`Content-Disposition: form-data; name="${name}"; filename="${value.name}"\r\n` +
					`Content-Type: ${value.type || 'application/octet-stream'}\r\n\r\n`
				);
				const content = new Uint8Array(await value.arrayBuffer());
				const footer = encoder.encode('\r\n');

				parts.push(header, content, footer);
				totalLength += header.length + content.length + footer.length;
			} else {
				const field = encoder.encode(
					`--${boundary}\r\n` +
					`Content-Disposition: form-data; name="${name}"\r\n\r\n` +
					`${value}\r\n`
				);
				parts.push(field);
				totalLength += field.length;
			}
		}

		const ending = encoder.encode(`--${boundary}--\r\n`);
		parts.push(ending);
		totalLength += ending.length;

		const body = new Uint8Array(totalLength);
		let offset = 0;
		for (const part of parts) {
			body.set(part, offset);
			offset += part.length;
		}

		return body;
	}

	private extractSrc(result: unknown): string | null {
		if (Array.isArray(result) && result[0] && this.isRecord(result[0])) {
			const src = this.readString(result[0], 'src');
			if (src) {
				return src;
			}
		}

		if (this.isRecord(result)) {
			const src = this.readString(result, 'src');
			if (src) {
				return src;
			}

			const data = result.data;
			if (Array.isArray(data) && data[0] && this.isRecord(data[0])) {
				return this.readString(data[0], 'src');
			}
		}

		return null;
	}

	private resolveUploadRuntimeConfig(file: File, noteFile: TFile | null): UploadRuntimeConfig {
		const templateContext = {
			noteFile,
			originalFile: file
		};
		const uploadNameType = this.settings.uploadNameType === 'custom'
			? 'origin'
			: this.settings.uploadNameType;
		const renamedFile = this.settings.uploadNameType === 'custom'
			? buildCustomUploadFile(file, this.settings.customUploadNamePattern, templateContext)
			: file;

		return {
			file: renamedFile,
			uploadNameType,
			uploadFolder: resolveTemplatePath(this.settings.uploadFolder, templateContext),
			backupPath: resolveTemplatePath(this.settings.backupPath, templateContext)
		};
	}

	private extractUploadId(result: unknown): string | null {
		if (this.isRecord(result)) {
			return this.readString(result, 'uploadId');
		}

		return null;
	}

	private isRecord(value: unknown): value is Record<string, unknown> {
		return typeof value === 'object' && value !== null;
	}

	private readString(record: Record<string, unknown>, key: string): string | null {
		const value = record[key];
		return typeof value === 'string' ? value : null;
	}

	private async saveLocalBackup(file: File, backupPath: string): Promise<void> {
		const normalized = normalizePath(backupPath);
		const arrayBuffer = await file.arrayBuffer();
		await this.ensureFolderExists(normalized);
		const targetFilePath = normalizePath(`${normalized}/${file.name}`);
		// 如果存在则覆盖
		const existing = this.app.vault.getAbstractFileByPath(targetFilePath);
		if (existing && existing instanceof TFile) {
			await this.app.vault.modifyBinary(existing, arrayBuffer);
		} else {
			await this.app.vault.createBinary(targetFilePath, arrayBuffer);
		}
	}

	private async ensureFolderExists(folderPath: string): Promise<void> {
		const normalizedFolderPath = normalizePath(folderPath).replace(/^\/+|\/+$/g, '');
		if (!normalizedFolderPath) {
			return;
		}

		let currentPath = '';
		for (const segment of normalizedFolderPath.split('/')) {
			currentPath = currentPath ? `${currentPath}/${segment}` : segment;
			const existing = this.app.vault.getAbstractFileByPath(currentPath);

			if (!existing) {
				await this.app.vault.createFolder(currentPath);
				continue;
			}

			if (!(existing instanceof TFolder)) {
				throw new Error(this.i18n.t('errors.backupPathConflict', { path: currentPath }));
			}
		}
	}

	/**
	 * 检查文件类型是否允许
	 */
	private isAllowedFileType(file: File): boolean {
		const extension = file.name.split('.').pop()?.toLowerCase();
		return extension ? this.settings.allowedFileTypes.includes(extension) : false;
	}

	/**
	 * 检查文件大小是否允许
	 */
	private isFileSizeAllowed(file: File): boolean {
		const maxSizeBytes = this.settings.maxFileSize * 1024 * 1024;
		return file.size <= maxSizeBytes;
	}
}
