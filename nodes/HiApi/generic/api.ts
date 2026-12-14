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
	if (typeof direct === 'number') return direct;
	const response = asRecord(record.response);
	const fromResponse = response?.status ?? response?.statusCode;
	return typeof fromResponse === 'number' ? fromResponse : undefined;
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
	const retryAfter = asRecord(response?.headers)?.['retry-after'];
	const seconds = typeof retryAfter === 'string' ? Number(retryAfter) : NaN;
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
}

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
	const url = `${baseUrl.replace(/\/+$/, '')}${path}`;
	let lastError: unknown;

	for (let attempt = 0; attempt <= retries; attempt++) {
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
				},
			)) as T;
		} catch (error) {
			lastError = error;
			if (attempt === retries || !isRetryableError(error)) break;
			await sleep(retryDelayMs(error, attempt), context.getExecutionCancelSignal?.());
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
}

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
			// Long video polls should survive a short network wobble; give up
			// only after repeated failures or when the error is not transient.
			if (consecutiveErrors > 3 || !isRetryableError(error)) {
				throw toNodeApiError(context, error, `Could not read the status of task ${taskId}`);
			}
			if (Date.now() + pollIntervalMs > deadline) {
				throw toNodeApiError(context, error, `Could not read the status of task ${taskId}`);
			}
			await sleep(pollIntervalMs, context.getExecutionCancelSignal?.());
			continue;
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

export function getBaseUrl(context: IExecuteFunctions): string {
	const credentials = context.getCredentials('hiApiApi') as { baseUrl?: string } | undefined;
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
): Promise<DownloadedFile> {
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

	throw lastError;
}
