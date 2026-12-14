import { createHash, randomUUID } from 'node:crypto';

import type { IExecuteFunctions } from 'n8n-workflow';
import { NodeApiError, NodeOperationError, sleep } from 'n8n-workflow';

import type { HiApiTaskData } from './types';

export const DEFAULT_BASE_URL = 'https://api.hiapi.sh';
export const DEFAULT_POLL_INTERVAL_SECONDS = 5;
const MAX_RETRIES = 4;

const RETRYABLE_NETWORK_CODES = new Set([
	'ECONNRESET',
	'ECONNREFUSED',
	'ETIMEDOUT',
	'EPIPE',
	'EAI_AGAIN',
	'ENOTFOUND',
	'ENETUNREACH',
	'EHOSTUNREACH',
	'UND_ERR_CONNECT_TIMEOUT',
	'UND_ERR_SOCKET',
]);

/** n8n sometimes stores HTTP status as a string ("500") or a network code. */
function toHttpCodeNumber(value: unknown): number | undefined {
	if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
	if (typeof value === 'string' && /^\d{3}$/.test(value.trim())) return Number(value);
	return undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
}

function parseBody(body: unknown): unknown {
	if (typeof body !== 'string') return body;
	const trimmed = body.trim();
	if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return body;
	try {
		return JSON.parse(trimmed);
	} catch {
		return body;
	}
}

export function getHttpCode(error: unknown): number | undefined {
	const record = asRecord(error);
	if (!record) return undefined;
	const direct = record.httpCode ?? record.statusCode ?? record.status;
	const numericDirect = toHttpCodeNumber(direct);
	if (numericDirect !== undefined) return numericDirect;
	const response = asRecord(record.response);
	return toHttpCodeNumber(response?.status ?? response?.statusCode);
}

function getErrorBody(error: unknown): unknown {
	const record = asRecord(error);
	if (!record) return undefined;
	const response = asRecord(record.response);
	const body = response?.body ?? record.body ?? response?.data;
	return parseBody(body);
}

/**
 * Pulls the human readable message out of a HiAPI error payload:
 * `{ code, error_code, message }`, task errors `{ error: { code, message } }`,
 * plain `{ message }` bodies and finally n8n's own error message.
 */
export function extractHiApiError(error: unknown): { message: string; code?: string; httpCode?: number } {
	const httpCode = getHttpCode(error);
	const body = asRecord(getErrorBody(error));
	const record = asRecord(error);

	const nested = asRecord(body?.error);
	const code =
		(body?.error_code as string | undefined) ??
		(nested?.code as string | undefined) ??
		(record?.code as string | undefined);

	const message =
		(nested?.message as string | undefined) ??
		(body?.message as string | undefined) ??
		(body?.error_description as string | undefined) ??
		(typeof body === 'string' && body ? body : undefined) ??
		(record?.message as string | undefined) ??
		'Unknown HiAPI error';

	const withCode = code && !message.includes(code) && !/^\d+$/.test(String(code)) ? `${message} (${code})` : message;
	return { message: withCode, code: code === undefined ? undefined : String(code), httpCode };
}

export function isRetryableError(error: unknown): boolean {
	const httpCode = getHttpCode(error);
	if (httpCode !== undefined) {
		return httpCode === 408 || httpCode === 425 || httpCode === 429 || httpCode >= 500;
	}

	const record = asRecord(error);
	// n8n stores network error codes in `httpCode` as a string (e.g. "ECONNRESET").
	const rawCode = String(record?.httpCode ?? record?.code ?? '').toUpperCase();
	if (RETRYABLE_NETWORK_CODES.has(rawCode)) return true;

	const message = String(record?.message ?? '').toLowerCase();
	return (
		message.includes('socket hang up') ||
		message.includes('econnreset') ||
		message.includes('etimedout') ||
		message.includes('network error') ||
		message.includes('connection to the server was closed') ||
		message.includes('timeout')
	);
}

function retryDelayMs(error: unknown, attempt: number): number {
	const record = asRecord(error);
	const response = asRecord(record?.response);
	const headers = asRecord(response?.headers);
	const retryAfterEntry = headers
		? Object.entries(headers).find(([name]) => name.toLowerCase() === 'retry-after')
		: undefined;
	const seconds = typeof retryAfterEntry?.[1] === 'string' ? Number(retryAfterEntry[1]) : NaN;
	if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 30000);
	return Math.min(500 * 2 ** attempt, 8000);
}

export interface HiApiRequestOptions {
	method: 'GET' | 'POST';
	baseUrl: string;
	path: string;
	body?: unknown;
	headers?: Record<string, string>;
	timeoutMs?: number;
	retries?: number;
	/** Return `{ body, headers, statusCode }` instead of only the parsed body. */
	returnFullResponse?: boolean;
	/**
	 * Total time to keep retrying a 409 (same Idempotency-Key still being
	 * processed upstream), honouring Retry-After. 0 disables conflict retries.
	 */
	conflictWaitMs?: number;
}

/** Safety cap so a misbehaving Retry-After cannot spin forever. */
const MAX_CONFLICT_ATTEMPTS = 50;

/**
 * Single entry point for every HiAPI call. Network errors, 408/425/429 and 5xx
 * are retried with the very same request headers, so a retried `POST /v1/tasks`
 * keeps its `Idempotency-Key` and can never double-charge.
 */
export async function hiApiRequest<T>(
	context: IExecuteFunctions,
	options: HiApiRequestOptions,
): Promise<T> {
	const { method, baseUrl, path, body, headers = {}, timeoutMs = 60000 } = options;
	const retries = options.retries ?? MAX_RETRIES;
	const conflictWaitMs = options.conflictWaitMs ?? 0;
	const url = `${baseUrl.replace(/\/+$/, '')}${path}`;
	let lastError: unknown;
	let attempt = 0;
	let conflictAttempts = 0;
	let conflictDeadline: number | undefined;

	for (;;) {
		try {
			return (await context.helpers.httpRequestWithAuthentication.call(
				context,
				'hiApiApi',
				{
					method,
					url,
					json: true,
					timeout: timeoutMs,
					headers: { accept: 'application/json', ...headers },
					...(body === undefined ? {} : { body }),
					...(options.returnFullResponse ? { returnFullResponse: true } : {}),
				},
			)) as T;
		} catch (error) {
			lastError = error;

			// 409 = the earlier request with this Idempotency-Key is still being
			// processed. Keep the same key and wait for the replayed 200.
			if (conflictWaitMs > 0 && getHttpCode(error) === 409) {
				conflictDeadline ??= Date.now() + conflictWaitMs;
				conflictAttempts += 1;
				const remaining = conflictDeadline - Date.now();
				if (conflictAttempts <= MAX_CONFLICT_ATTEMPTS && remaining > 0) {
					const delay = Math.min(retryDelayMs(error, attempt), remaining);
					await sleep(Math.max(delay, 0), context.getExecutionCancelSignal?.());
					attempt += 1;
					continue;
				}
				break;
			}

			if (attempt >= retries || !isRetryableError(error)) break;
			await sleep(retryDelayMs(error, attempt), context.getExecutionCancelSignal?.());
			attempt += 1;
		}
	}

	throw lastError;
}

/** Converts any error into a NodeApiError carrying HiAPI's own message. */
export function toNodeApiError(context: IExecuteFunctions, error: unknown, fallback: string): NodeApiError {
	if (error instanceof NodeApiError || error instanceof NodeOperationError) return error as NodeApiError;
	const { message, httpCode } = extractHiApiError(error);
	const apiMessage = message && message !== 'Unknown HiAPI error' ? message : fallback;
	return new NodeApiError(context.getNode(), error as never, {
		message: apiMessage,
		description: httpCode ? `HiAPI responded with HTTP ${httpCode}` : 'HiAPI request failed',
	});
}

export interface TaskPollingOptions {
	pollIntervalSeconds?: number;
	timeoutMinutes?: number;
}

export interface TaskPollingResult {
	data: HiApiTaskData;
	timedOut: boolean;
	elapsedSeconds: number;
	polls: number;
	/** Last transient polling error, when the wait budget ran out while polling was failing. */
	lastError?: string;
}

/** Grace period after creation in which a 404 just means "not visible yet". */
const CREATE_READ_GRACE_MS = 30_000;

/** Polls until the task is finished (success/fail) or the wait budget runs out. */
export async function waitForTask(
	context: IExecuteFunctions,
	baseUrl: string,
	taskId: string,
	options: TaskPollingOptions & { timeoutMinutes: number },
): Promise<TaskPollingResult> {
	const pollIntervalMs = Math.max(
		200,
		(options.pollIntervalSeconds ?? DEFAULT_POLL_INTERVAL_SECONDS) * 1000,
	);
	const deadline = Date.now() + Math.max(0.001, options.timeoutMinutes) * 60_000;
	const startedAt = Date.now();
	let polls = 0;
	let consecutiveErrors = 0;
	let lastData: HiApiTaskData | undefined;

	for (;;) {
		let data: HiApiTaskData;
		try {
			data = await getTask(context, baseUrl, taskId);
			consecutiveErrors = 0;
		} catch (error) {
			consecutiveErrors++;
			const elapsedMs = Date.now() - startedAt;
			// A freshly created task can briefly 404 on a read-after-write lag,
			// and long polls should survive a short network wobble.
			const transient =
				isRetryableError(error) ||
				(getHttpCode(error) === 404 && elapsedMs < CREATE_READ_GRACE_MS);

			if (consecutiveErrors <= 4 && transient) {
				if (Date.now() + pollIntervalMs <= deadline) {
					await sleep(pollIntervalMs, context.getExecutionCancelSignal?.());
					continue;
				}
				// Budget is gone: report a timeout instead of a failure, the task
				// still exists on HiAPI.
				return {
					data: lastData ?? { taskId, status: 'unknown' },
					timedOut: true,
					elapsedSeconds: elapsedMs / 1000,
					polls,
					lastError: extractHiApiError(error).message,
				};
			}

			throw toNodeApiError(context, error, `Could not read the status of task ${taskId}`);
		}

		polls++;
		lastData = data;

		if (data.status === 'success' || data.status === 'fail') {
			return { data, timedOut: false, elapsedSeconds: (Date.now() - startedAt) / 1000, polls };
		}

		if (Date.now() + pollIntervalMs > deadline) {
			return {
				data: lastData,
				timedOut: true,
				elapsedSeconds: (Date.now() - startedAt) / 1000,
				polls,
			};
		}

		await sleep(pollIntervalMs, context.getExecutionCancelSignal?.());
	}
}

export async function getTask(
	context: IExecuteFunctions,
	baseUrl: string,
	taskId: string,
): Promise<HiApiTaskData> {
	const response = await hiApiRequest<{ data?: HiApiTaskData }>(context, {
		method: 'GET',
		baseUrl,
		path: `/v1/tasks/${encodeURIComponent(taskId)}`,
		timeoutMs: 30000,
	});
	return (response?.data ?? response) as HiApiTaskData;
}

export async function getBaseUrl(context: IExecuteFunctions): Promise<string> {
	// getCredentials() is async in n8n; awaiting it keeps a custom gateway/base
	// URL in effect instead of silently falling back to api.hiapi.sh.
	const credentials = (await context.getCredentials('hiApiApi')) as
		| { baseUrl?: string }
		| undefined;
	const baseUrl = credentials?.baseUrl?.trim();
	return baseUrl && baseUrl.length > 0 ? baseUrl : DEFAULT_BASE_URL;
}

function guessExtension(mimeType: string | undefined, url: string): string | undefined {
	const fromMime: Record<string, string> = {
		'image/png': 'png',
		'image/jpeg': 'jpg',
		'image/webp': 'webp',
		'image/gif': 'gif',
		'video/mp4': 'mp4',
		'video/webm': 'webm',
		'video/quicktime': 'mov',
		'audio/mpeg': 'mp3',
		'audio/wav': 'wav',
		'audio/x-wav': 'wav',
		'audio/ogg': 'ogg',
		'audio/flac': 'flac',
		'model/glb': 'glb',
		'application/octet-stream': 'bin',
	};
	if (mimeType && fromMime[mimeType]) return fromMime[mimeType];
	try {
		const pathname = new URL(url).pathname;
		const match = /\.([a-z0-9]{2,5})$/i.exec(pathname);
		if (match) return match[1].toLowerCase();
	} catch {
		// ignore malformed URL
	}
	return undefined;
}

export class DownloadTooLargeError extends Error {
	constructor(
		public readonly sizeBytes: number,
		public readonly limitBytes: number,
	) {
		super(`File is ${(sizeBytes / 1024 / 1024).toFixed(1)} MB, above the ${(limitBytes / 1024 / 1024).toFixed(1)} MB download limit`);
		this.name = 'DownloadTooLargeError';
	}
}

export interface UploadFileInput {
	buffer: Buffer;
	fileName: string;
	mimeType: string;
}

/**
 * Builds a single-part multipart body. Done by hand because community nodes
 * cannot depend on `form-data` at runtime (the host keeps it in its own tree).
 */
function buildMultipartBody(file: UploadFileInput): { body: Buffer; contentType: string } {
	const boundary = `----hiapi${randomUUID().replace(/-/g, '')}`;
	const safeName = (file.fileName || 'upload.bin').replace(/[\r\n"\\]/g, '_');
	const mimeType = file.mimeType || 'application/octet-stream';
	const head = Buffer.from(
		`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${safeName}"\r\nContent-Type: ${mimeType}\r\n\r\n`,
		'utf8',
	);
	const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
	return { body: Buffer.concat([head, file.buffer, tail]), contentType: `multipart/form-data; boundary=${boundary}` };
}

const UPLOAD_URL_CACHE_TTL_MS = 60 * 60 * 1000;
const uploadUrlCache = new Map<string, { url: string; expiresAt: number }>();

/**
 * HiAPI returns a fresh random URL for every upload, but the task request body
 * must stay byte-identical for an idempotent replay. n8n re-runs the whole
 * execute() for Retry On Fail, so the uploaded URL is cached per
 * Idempotency-Key + file bytes and reused inside the same process.
 */
export function clearUploadUrlCache(): void {
	uploadUrlCache.clear();
}

export function getUploadUrlCacheSize(): number {
	return uploadUrlCache.size;
}

export async function uploadFileCached(
	context: IExecuteFunctions,
	baseUrl: string,
	idempotencyKey: string,
	file: UploadFileInput,
): Promise<string> {
	const digest = createHash('sha256').update(file.buffer).digest('hex');
	const cacheKey = `${idempotencyKey}|${digest}`;
	const now = Date.now();

	for (const [cachedKey, entry] of uploadUrlCache) {
		if (entry.expiresAt <= now) uploadUrlCache.delete(cachedKey);
	}
	const cached = uploadUrlCache.get(cacheKey);
	if (cached) return cached.url;

	const url = await uploadFile(context, baseUrl, file);
	uploadUrlCache.set(cacheKey, { url, expiresAt: now + UPLOAD_URL_CACHE_TTL_MS });
	return url;
}

/**
 * Uploads one file to `POST /v1/uploads` (free) and returns its public URL.
 * Uploads are authenticated; result downloads are not.
 */
export async function uploadFile(
	context: IExecuteFunctions,
	baseUrl: string,
	file: UploadFileInput,
): Promise<string> {
	const { body, contentType } = buildMultipartBody(file);
	const url = `${baseUrl.replace(/\/+$/, '')}/v1/uploads`;
	let lastError: unknown;
	let response: { url?: string; data?: { url?: string } } | undefined;

	for (let attempt = 0; attempt <= 2; attempt++) {
		try {
			response = (await context.helpers.httpRequestWithAuthentication.call(
				context,
				'hiApiApi',
				{
					method: 'POST',
					url,
					headers: { accept: 'application/json', 'content-type': contentType },
					body,
					json: true,
					timeout: 120000,
				},
			)) as { url?: string; data?: { url?: string } };
			break;
		} catch (error) {
			lastError = error;
			if (attempt === 2 || !isRetryableError(error)) break;
			await sleep(1000 * (attempt + 1), context.getExecutionCancelSignal?.());
		}
	}

	if (!response) {
		throw toNodeApiError(context, lastError, 'Could not upload the file to HiAPI');
	}

	const publicUrl = response.url ?? response.data?.url;
	if (typeof publicUrl !== 'string' || !/^https?:\/\//.test(publicUrl)) {
		throw new NodeOperationError(context.getNode(), 'HiAPI upload returned no file URL', {
			description: `Response: ${JSON.stringify(response).slice(0, 300)}`,
		});
	}

	return publicUrl;
}

/** Best-effort size probe (HEAD) so huge videos never land in memory. */
async function probeContentLength(
	context: IExecuteFunctions,
	url: string,
): Promise<number | undefined> {
	try {
		const response = (await context.helpers.httpRequest({
			method: 'HEAD',
			url,
			returnFullResponse: true,
			ignoreHttpStatusErrors: true,
			timeout: 30000,
		})) as { statusCode?: number; headers?: Record<string, string> };

		const status = Number(response?.statusCode ?? 0);
		if (status >= 400) return undefined;
		const length = Number(response?.headers?.['content-length']);
		return Number.isFinite(length) && length > 0 ? length : undefined;
	} catch {
		return undefined;
	}
}

export interface DownloadedFile {
	buffer: Buffer;
	mimeType: string;
	fileName: string;
	fileExtension?: string;
}

/** Downloads one generated asset from its (temporary) HiAPI URL. */
export async function downloadFile(
	context: IExecuteFunctions,
	url: string,
	index: number,
	namePrefix = 'hiapi',
	maxBytes = 0,
): Promise<DownloadedFile> {
	if (maxBytes > 0) {
		const size = await probeContentLength(context, url);
		if (size !== undefined && size > maxBytes) {
			throw new DownloadTooLargeError(size, maxBytes);
		}
	}

	const slug = namePrefix
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 60);
	let lastError: unknown;

	// Freshly archived assets can briefly reset the connection at the CDN edge,
	// so downloads are retried a couple of times (downloads are never billed).
	for (let attempt = 0; attempt <= 2; attempt++) {
		try {
			const response = (await context.helpers.httpRequest({
				method: 'GET',
				url,
				encoding: 'arraybuffer',
				returnFullResponse: true,
				timeout: 120000,
			})) as { body: Buffer; headers?: Record<string, string> };

			const buffer = Buffer.isBuffer(response.body)
				? response.body
				: Buffer.from(response.body ?? '');
			const mimeType = String(response.headers?.['content-type'] ?? 'application/octet-stream').split(
				';',
			)[0];
			const extension = guessExtension(mimeType, url);
			const baseName = extension
				? `${slug || 'hiapi'}-${Date.now()}-${index}.${extension}`
				: `${slug || 'hiapi'}-${Date.now()}-${index}`;
			return { buffer, mimeType, fileName: baseName, fileExtension: extension };
		} catch (error) {
			lastError = error;
			if (attempt === 2 || !isRetryableError(error)) break;
			await sleep(1000 * (attempt + 1), context.getExecutionCancelSignal?.());
		}
	}

	throw toNodeApiError(context, lastError, `Could not download ${url}`);
}
