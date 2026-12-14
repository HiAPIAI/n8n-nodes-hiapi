import { createHash, randomUUID } from 'node:crypto';

import type {
	IBinaryKeyData,
	IDataObject,
	IExecuteFunctions,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
} from 'n8n-workflow';
import { NodeApiError, NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';

import {
	DEFAULT_POLL_INTERVAL_SECONDS,
	DownloadTooLargeError,
	downloadFile,
	extractHiApiError,
	getBaseUrl,
	getTask,
	hiApiRequest,
	toNodeApiError,
	uploadFileCached,
	waitForTask,
} from './generic/api';
import {
	applyImageUrls,
	getDefaultTimeoutMinutes,
	getPromptFieldName,
	resolveModel,
} from './generic/catalog';
import { loadOptions } from './methods/loadOptions';
import type { HiApiTaskData } from './generic/types';

interface CreateTaskResponse {
	code?: number;
	data?: { taskId?: string; status?: string };
	taskId?: string;
}

interface CreateTaskHttpResponse {
	body?: CreateTaskResponse;
	headers?: Record<string, string>;
	statusCode?: number;
}

function isReplay(headers: Record<string, string> | undefined): boolean {
	if (!headers) return false;
	const key = Object.keys(headers).find((name) => name.toLowerCase() === 'idempotent-replay');
	return key !== undefined && String(headers[key] ?? '').length > 0;
}

const TASK_ID_DESCRIPTION =
	'HiAPI task ID returned by Create Task. Tasks are kept by HiAPI, so you can always fetch the result later.';

const DEFAULT_MAX_DOWNLOAD_MB = 200;

/**
 * How long a create request keeps retrying 409 (the same Idempotency-Key is
 * still being processed upstream) before giving up. Exposed for tests.
 */
export const createTaskRetryWindow = { conflictMs: 60_000 };

export class HiApi implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'HiAPI',
		name: 'hiApi',
		icon: { light: 'file:hiapi.svg', dark: 'file:hiapi.dark.svg' },
		group: ['output'],
		version: [1],
		subtitle: '={{$parameter["operation"] === "createTask" ? $parameter["model"] : $parameter["operation"]}}',
		description:
			'Generate images, videos, audio and 3D assets with one unified asynchronous API (HiAPI)',
		defaults: {
			name: 'HiAPI',
		},
		usableAsTool: true,
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		credentials: [
			{
				name: 'hiApiApi',
				required: true,
			},
		],
		properties: [
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				options: [
					{
						name: 'Create Task',
						value: 'createTask',
						action: 'Create a generation task',
						description: 'Submit an image, video, audio or 3D generation task',
					},
					{
						name: 'Get Balance',
						value: 'getBalance',
						action: 'Get the account balance',
						description: 'Read the remaining HiAPI balance of the connected account',
					},
					{
						name: 'Get Task',
						value: 'getTask',
						action: 'Get a generation task',
						description: 'Fetch the status and the results of an existing task',
					},
				],
				default: 'createTask',
			},
			{
				displayName: 'Model Name or ID',
				name: 'model',
				type: 'options',
				typeOptions: {
					loadOptionsMethod: 'getModels',
				},
				default: '',
				required: true,
				description:
					'Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>',
				displayOptions: {
					show: {
						operation: ['createTask'],
					},
				},
			},
			{
				displayName: 'Prompt',
				name: 'prompt',
				type: 'string',
				typeOptions: {
					rows: 4,
				},
				default: '',
				description:
					'What to generate. Sent as the "prompt" input, or as "text" for speech models. Models without a prompt/text input (background removal, try-on, upscale, …) simply ignore it. Leave empty to pass everything through Input Parameters.',
				displayOptions: {
					show: {
						operation: ['createTask'],
					},
				},
			},
			{
				displayName: 'Input Image Binary Property',
				name: 'imageBinaryProperties',
				type: 'string',
				default: '',
				placeholder: 'data',
				description:
					'Comma-separated binary properties of the input item (for example "data" or "image1,image2"). Every file is uploaded to HiAPI (free) and filled into the image input fields of the selected model; values in Input Parameters are kept. Only models that declare an image field accept images.',
				displayOptions: {
					show: {
						operation: ['createTask'],
					},
				},
			},
			{
				displayName: 'Max Download Size (MB)',
				name: 'maxDownloadSizeMb',
				type: 'number',
				default: DEFAULT_MAX_DOWNLOAD_MB,
				typeOptions: {
					minValue: 0,
				},
				description:
					'Skip downloading result files larger than this (0 = no limit). Skipped files stay available as URLs in the output. Videos can be hundreds of MB, so the default keeps n8n workers safe.',
				displayOptions: {
					show: {
						operation: ['createTask', 'getTask'],
					},
				},
			},
			{
				displayName: 'Wait for Completion',
				name: 'waitForCompletion',
				type: 'boolean',
				default: true,
				description:
					'Whether to poll the task until it finishes and return its output list. Turn off to return the task ID immediately and collect the result later with Get Task.',
				displayOptions: {
					show: {
						operation: ['createTask'],
					},
				},
			},
			{
				displayName: 'Download Result Files',
				name: 'downloadBinary',
				type: 'boolean',
				default: false,
				description:
					'Whether to download the generated files into n8n binary data (file URLs from HiAPI expire)',
				displayOptions: {
					show: {
						operation: ['createTask', 'getTask'],
					},
				},
			},
			{
				displayName: 'Task ID',
				name: 'taskId',
				type: 'string',
				default: '',
				required: true,
				description: TASK_ID_DESCRIPTION,
				displayOptions: {
					show: {
						operation: ['getTask'],
					},
				},
			},
			{
				displayName: 'Additional Fields',
				name: 'additionalFields',
				type: 'collection',
				placeholder: 'Add Field',
				default: {},
				displayOptions: {
					show: {
						operation: ['createTask'],
					},
				},
				options: [
					{
						displayName: 'Callback URL',
						name: 'callbackUrl',
						type: 'string',
						default: '',
						placeholder: 'https://example.com/hiapi-webhook',
						description: 'HiAPI will POST the finished task to this URL as well',
					},
					{
						displayName: 'Idempotency Key',
						name: 'idempotencyKey',
						type: 'string',
						default: '',
						description:
							'Optional override for the generated Idempotency-Key. By default the key is derived from the execution ID, node name, item index and run index, so n8n retries and Retry On Fail reuse the same key (HiAPI replays the original task instead of charging twice).',
					},
					{
						displayName: 'Input Parameters (JSON)',
						name: 'inputJson',
						type: 'json',
						default: '{}',
						description:
							'All other model inputs as a JSON object, for example {"resolution": "1K", "aspect_ratio": "16:9"}. See the model documentation on hiapi.ai for supported fields.',
					},
					{
						displayName: 'Poll Interval (Seconds)',
						name: 'pollIntervalSeconds',
						type: 'number',
						default: DEFAULT_POLL_INTERVAL_SECONDS,
						typeOptions: {
							minValue: 0.2,
						},
						description: 'How often to check the task status while waiting',
					},
					{
						displayName: 'Timeout (Minutes)',
						name: 'timeoutMinutes',
						type: 'number',
						default: 0,
						description:
							'Maximum time to wait for the task. 0 uses 10 minutes for images/audio and 30 minutes for video/3D. On timeout the task ID is still returned instead of an error.',
					},
				],
			},
		],
	};

	methods = {
		loadOptions,
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const returnData: INodeExecutionData[] = [];
		const executionId = getExecutionIdSafe(this);

		for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
			const progress: TaskProgress = {};
			try {
				const operation = this.getNodeParameter('operation', itemIndex) as string;

				if (operation === 'getBalance') {
					const item = await getBalance(this);
					returnData.push({ ...item, pairedItem: { item: itemIndex } });
					continue;
				}

				if (operation === 'getTask') {
					const item = await fetchAndFormatTask(this, itemIndex);
					returnData.push({ ...item, pairedItem: { item: itemIndex } });
					continue;
				}

				const item = await createTask(this, itemIndex, executionId, progress);
				returnData.push({ ...item, pairedItem: { item: itemIndex } });
			} catch (error) {
				const nodeError =
					error instanceof NodeApiError || error instanceof NodeOperationError
						? error
						: toNodeApiError(this, error, 'HiAPI request failed');

				if (this.continueOnFail()) {
					returnData.push({
						// Keep the task ID and key when the task was already created
						// and paid for, so downstream nodes can still fetch it.
						json: {
							error: nodeError.message,
							...(progress.taskId ? { taskId: progress.taskId } : {}),
							...(progress.idempotencyKey
								? { idempotencyKey: progress.idempotencyKey }
								: {}),
						},
						pairedItem: { item: itemIndex },
					});
					continue;
				}

				throw nodeError;
			}
		}

		return [returnData];
	}
}

/**
 * Stable Idempotency-Key for one generation: the same execution, node, item and
 * run always maps to the same key, so n8n's Retry On Fail (and our own HTTP
 * retries) replay the original task instead of paying twice. A new execution
 * (manual re-run, retry of the whole workflow) means a new generation.
 * Falls back to a random UUID when n8n exposes no execution ID (single-step
 * manual tests).
 */
export function resolveIdempotencyKey(
	context: IExecuteFunctions,
	itemIndex: number,
	override?: unknown,
): string {
	const explicit = typeof override === 'string' ? override.trim() : '';
	if (explicit) return explicit;

	const executionId = getExecutionIdSafe(context);
	if (!executionId) return randomUUID();

	const seed = [
		executionId,
		context.getNode().name,
		String(itemIndex),
		String(getRunIndexSafe(context)),
	].join('|');
	return createHash('sha256').update(seed).digest('hex').slice(0, 32);
}

function getExecutionIdSafe(context: IExecuteFunctions): string | undefined {
	try {
		const executionId = context.getExecutionId();
		return typeof executionId === 'string' && executionId.length > 0 ? executionId : undefined;
	} catch {
		return undefined;
	}
}

/** n8n keeps the run index on the execute context but does not type it. */
function getRunIndexSafe(context: IExecuteFunctions): number {
	const value = (context as unknown as { runIndex?: unknown }).runIndex;
	return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

async function getBalance(context: IExecuteFunctions): Promise<INodeExecutionData> {
	const response = await hiApiRequest<{ data?: IDataObject }>(context, {
		method: 'GET',
		baseUrl: await getBaseUrl(context),
		path: '/v1/account/balance',
		timeoutMs: 30000,
	});

	const data = (response?.data ?? response) as IDataObject;
	return { json: data };
}

interface TaskProgress {
	taskId?: string;
	idempotencyKey?: string;
}

async function createTask(
	context: IExecuteFunctions,
	itemIndex: number,
	executionId: string | undefined,
	progress: TaskProgress,
): Promise<INodeExecutionData> {
	const model = String(context.getNodeParameter('model', itemIndex) ?? '').trim();
	if (!model) {
		throw new NodeOperationError(context.getNode(), 'Please select a HiAPI model', { itemIndex });
	}

	const prompt = String(context.getNodeParameter('prompt', itemIndex, '') ?? '');
	const waitForCompletion = Boolean(context.getNodeParameter('waitForCompletion', itemIndex, true));
	const downloadBinary = Boolean(context.getNodeParameter('downloadBinary', itemIndex, false));
	const maxDownloadMb = Number(context.getNodeParameter('maxDownloadSizeMb', itemIndex, DEFAULT_MAX_DOWNLOAD_MB));
	const imageProperties = String(
		context.getNodeParameter('imageBinaryProperties', itemIndex, '') ?? '',
	);
	const additional = (context.getNodeParameter('additionalFields', itemIndex, {}) ?? {}) as IDataObject;
	const baseUrl = await getBaseUrl(context);
	const idempotencyKey = resolveIdempotencyKey(context, itemIndex, additional.idempotencyKey);
	progress.idempotencyKey = idempotencyKey;

	// Live catalog first: new models must map prompt/text/image fields correctly
	// even before the bundled snapshot is refreshed.
	const catalogModel = await resolveModel(context, model);
	const input = buildTaskInput(
		context,
		itemIndex,
		getPromptFieldName(catalogModel),
		prompt,
		additional.inputJson,
	);

	let uploadedImages: string[] = [];
	if (imageProperties.trim()) {
		uploadedImages = await uploadBinaryImages(
			context,
			itemIndex,
			imageProperties,
			baseUrl,
			idempotencyKey,
		);

		if (!catalogModel) {
			throw new NodeOperationError(
				context.getNode(),
				`Model "${model}" was not found in the HiAPI catalog, so binary images cannot be mapped`,
				{ itemIndex, description: 'Pass image URLs through Input Parameters instead.' },
			);
		}

		const { filledFields } = applyImageUrls(input, catalogModel, uploadedImages);
		if (filledFields.length === 0) {
			throw new NodeOperationError(
				context.getNode(),
				`${model} has no free image input field for the uploaded files`,
				{
					itemIndex,
					description:
						'Image fields already set through Input Parameters are never overwritten. Remove them or upload images only for models with an image input.',
				},
			);
		}
	}

	const body: IDataObject = { model, input };

	const callbackUrl = String(additional.callbackUrl ?? '').trim();
	if (callbackUrl) {
		body.callback = { url: callbackUrl };
	}

	let httpResponse: CreateTaskHttpResponse;
	try {
		httpResponse = await hiApiRequest<CreateTaskHttpResponse>(context, {
			method: 'POST',
			baseUrl,
			path: '/v1/tasks',
			body,
			// Retries inside this request and n8n's Retry On Fail reuse this key,
			// so a flaky connection can never create (and charge) two tasks.
			headers: { 'idempotency-key': idempotencyKey },
			timeoutMs: 60000,
			returnFullResponse: true,
			conflictWaitMs: createTaskRetryWindow.conflictMs,
		});
	} catch (error) {
		throw describeCreateError(context, itemIndex, error, idempotencyKey);
	}
	const response = httpResponse?.body ?? (httpResponse as unknown as CreateTaskResponse);
	const replayed = isReplay(httpResponse?.headers);

	if (response?.code !== undefined && Number(response.code) !== 200) {
		throw new NodeOperationError(context.getNode(), 'HiAPI rejected the task request', {
			itemIndex,
			description: `Response: ${JSON.stringify(response).slice(0, 300)}`,
		});
	}

	const taskId = response?.data?.taskId ?? response?.taskId;
	if (!taskId) {
		throw new NodeOperationError(context.getNode(), 'HiAPI did not return a task ID', {
			itemIndex,
			description: `Response: ${JSON.stringify(response).slice(0, 300)}`,
		});
	}
	progress.taskId = taskId;

	if (!waitForCompletion) {
		return {
			json: {
				taskId,
				status: response?.data?.status ?? 'queued',
				model,
				idempotencyKey,
				replayed,
				...(uploadedImages.length > 0 ? { uploadedImages } : {}),
			},
		};
	}

	const timeoutMinutes =
		Number(additional.timeoutMinutes) > 0
			? Number(additional.timeoutMinutes)
			: getDefaultTimeoutMinutes(catalogModel);
	const pollIntervalSeconds =
		Number(additional.pollIntervalSeconds) > 0
			? Number(additional.pollIntervalSeconds)
			: DEFAULT_POLL_INTERVAL_SECONDS;

	const result = await waitForTask(context, baseUrl, taskId, {
		timeoutMinutes,
		pollIntervalSeconds,
	});

	throwIfTaskFailed(context, taskId, result.data, replayed);

	const item = await buildTaskItem(
		context,
		result.data,
		taskId,
		downloadBinary,
		maxDownloadMb,
	);
	item.json.idempotencyKey = idempotencyKey;
	if (replayed) item.json.replayed = true;
	if (uploadedImages.length > 0) item.json.uploadedImages = uploadedImages;
	item.json.elapsedSeconds = Math.round(result.elapsedSeconds * 10) / 10;

	if (result.timedOut) {
		item.json.timedOut = true;
		const cause = result.lastError ? ` (last polling error: ${result.lastError})` : '';
		item.json.hint = `Task ${taskId} is still "${result.data.status}" after ${timeoutMinutes} minutes${cause}. It keeps running on HiAPI; use Get Task with this task ID to fetch the result later.`;
	}

	return item;
}

async function fetchAndFormatTask(
	context: IExecuteFunctions,
	itemIndex: number,
): Promise<INodeExecutionData> {
	const taskId = String(context.getNodeParameter('taskId', itemIndex) ?? '').trim();
	if (!taskId) {
		throw new NodeOperationError(context.getNode(), 'Please provide a HiAPI task ID', { itemIndex });
	}

	const downloadBinary = Boolean(context.getNodeParameter('downloadBinary', itemIndex, false));
	const maxDownloadMb = Number(
		context.getNodeParameter('maxDownloadSizeMb', itemIndex, DEFAULT_MAX_DOWNLOAD_MB),
	);
	const data = await getTask(context, await getBaseUrl(context), taskId);
	throwIfTaskFailed(context, taskId, data);

	return buildTaskItem(context, data, taskId, downloadBinary, maxDownloadMb);
}

function describeCreateError(
	context: IExecuteFunctions,
	itemIndex: number,
	error: unknown,
	idempotencyKey: string,
): Error {
	const { message, code, httpCode } = extractHiApiError(error);
	const text = `${message} ${code ?? ''}`.toLowerCase();
	const idempotencyMismatch =
		httpCode === 422 &&
		(text.includes('idempot') || text.includes('hash') || text.includes('different body'));

	if (idempotencyMismatch) {
		return new NodeOperationError(
			context.getNode(),
			'This run already created a task (no double charge)',
			{
				itemIndex,
				description: `Idempotency-Key: ${idempotencyKey}. HiAPI rejected the retried request because its body changed (for example the images were uploaded again and got new URLs). A task was already created for this run and you were NOT charged twice — look it up in the HiAPI console by time.`,
			},
		);
	}

	const suffix = httpCode === 409 ? ' · HiAPI is still processing the earlier request with this key' : '';
	return new NodeApiError(context.getNode(), error as never, {
		message: message && message !== 'Unknown HiAPI error' ? message : 'HiAPI request failed',
		description: `Idempotency-Key: ${idempotencyKey}${suffix}${httpCode && httpCode !== 409 ? ` · HTTP ${httpCode}` : ''}`,
	});
}

async function uploadBinaryImages(
	context: IExecuteFunctions,
	itemIndex: number,
	propertyList: string,
	baseUrl: string,
	idempotencyKey: string,
): Promise<string[]> {
	const properties = propertyList
		.split(',')
		.map((property) => property.trim())
		.filter((property) => property.length > 0);
	if (properties.length === 0) return [];

	const item = context.getInputData()[itemIndex];
	const binary = item?.binary ?? {};
	const available = Object.keys(binary);
	const urls: string[] = [];

	for (const property of properties) {
		const descriptor = binary[property];
		if (!descriptor) {
			throw new NodeOperationError(
				context.getNode(),
				`Binary property "${property}" was not found on item ${itemIndex + 1}`,
				{
					itemIndex,
					description: available.length
						? `Available binary properties: ${available.join(', ')}`
						: 'The input item has no binary data at all.',
				},
			);
		}

		let buffer: Buffer;
		try {
			buffer = await context.helpers.getBinaryDataBuffer(itemIndex, property);
		} catch (error) {
			throw toNodeApiError(context, error, `Could not read binary property "${property}"`);
		}

		urls.push(
			// Cached per Idempotency-Key + bytes: Retry On Fail re-runs execute()
			// and must submit the exact same body, not a freshly uploaded URL.
			await uploadFileCached(context, baseUrl, idempotencyKey, {
				buffer,
				fileName: descriptor.fileName ?? `${property}.bin`,
				mimeType: descriptor.mimeType ?? 'application/octet-stream',
			}),
		);
	}

	return urls;
}

function buildTaskInput(
	context: IExecuteFunctions,
	itemIndex: number,
	promptField: string | undefined,
	prompt: string,
	rawInput: unknown,
): IDataObject {
	let input: IDataObject = {};

	if (rawInput !== undefined && rawInput !== null && rawInput !== '') {
		let parsed: unknown = rawInput;
		if (typeof rawInput === 'string' && rawInput.trim().length > 0) {
			try {
				parsed = JSON.parse(rawInput);
			} catch (error) {
				throw new NodeOperationError(
					context.getNode(),
					'Input Parameters must be valid JSON',
					{ itemIndex, description: (error as Error).message },
				);
			}
		}

		if (parsed !== null && parsed !== undefined && typeof parsed === 'object' && !Array.isArray(parsed)) {
			input = parsed as IDataObject;
		} else if (parsed !== undefined && parsed !== null && parsed !== '') {
			throw new NodeOperationError(context.getNode(), 'Input Parameters must be a JSON object', {
				itemIndex,
			});
		}
	}

	const trimmedPrompt = prompt.trim();
	if (promptField && trimmedPrompt) {
		input[promptField] = prompt;
	}

	return input;
}

function throwIfTaskFailed(
	context: IExecuteFunctions,
	taskId: string,
	data: HiApiTaskData,
	replayed = false,
): void {
	if (data.status !== 'fail') return;

	const message = data.error?.message ?? 'HiAPI task failed';
	const code = data.error?.code;
	throw new NodeApiError(context.getNode(), data as never, {
		message,
		description: `HiAPI task ${taskId} failed${code ? ` (${code})` : ''}${
			replayed ? ' · replayed from an earlier request with the same Idempotency-Key' : ''
		}`,
	});
}

async function buildTaskItem(
	context: IExecuteFunctions,
	data: HiApiTaskData,
	taskId: string,
	downloadBinary: boolean,
	maxDownloadMb = 0,
): Promise<INodeExecutionData> {
	const outputs = Array.isArray(data.output) ? data.output : [];
	const json: IDataObject = {
		...data,
		taskId: data.taskId ?? taskId,
		output: outputs as unknown as IDataObject[],
	};

	const item: INodeExecutionData = { json };
	if (!downloadBinary) return item;

	const maxBytes = maxDownloadMb > 0 ? maxDownloadMb * 1024 * 1024 : 0;
	const binary: IBinaryKeyData = {};
	const skipped: IDataObject[] = [];
	for (let index = 0; index < outputs.length; index++) {
		const url = outputs[index]?.url;
		if (typeof url !== 'string' || url.length === 0) continue;

		let file;
		try {
			file = await downloadFile(context, url, index, data.model ?? taskId, maxBytes);
		} catch (error) {
			if (error instanceof DownloadTooLargeError) {
				skipped.push({
					url,
					sizeBytes: error.sizeBytes,
					limitBytes: error.limitBytes,
					reason: 'larger than Max Download Size',
				});
				continue;
			}
			throw toNodeApiError(context, error, `Could not download ${url}`);
		}

		const key = index === 0 ? 'data' : `data${index + 1}`;
		binary[key] = await context.helpers.prepareBinaryData(
			file.buffer,
			file.fileName,
			file.mimeType,
		);
	}

	if (Object.keys(binary).length > 0) {
		item.binary = binary;
	}
	if (skipped.length > 0) {
		json.skippedDownloads = skipped;
	}

	return item;
}
