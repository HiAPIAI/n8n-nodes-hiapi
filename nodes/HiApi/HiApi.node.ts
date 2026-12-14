import { randomUUID } from 'node:crypto';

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
	downloadFile,
	getBaseUrl,
	getTask,
	hiApiRequest,
	toNodeApiError,
	waitForTask,
} from './generic/api';
import { getDefaultTimeoutMinutes, getPromptFieldName } from './generic/catalog';
import { loadOptions } from './methods/loadOptions';
import type { HiApiTaskData } from './generic/types';

interface CreateTaskResponse {
	code?: number;
	data?: { taskId?: string; status?: string };
	taskId?: string;
}

const TASK_ID_DESCRIPTION =
	'HiAPI task ID returned by Create Task. Tasks are kept by HiAPI, so you can always fetch the result later.';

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
					'What to generate. Sent as the "prompt" input (or "text" for speech models). Leave empty to pass everything through Input Parameters.',
				displayOptions: {
					show: {
						operation: ['createTask'],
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
							minValue: 0.5,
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

		for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
			try {
				const operation = this.getNodeParameter('operation', itemIndex) as string;

				if (operation === 'getBalance') {
					returnData.push(await getBalance(this));
					continue;
				}

				if (operation === 'getTask') {
					returnData.push(await fetchAndFormatTask(this, itemIndex));
					continue;
				}

				returnData.push(await createTask(this, itemIndex));
			} catch (error) {
				const nodeError =
					error instanceof NodeApiError || error instanceof NodeOperationError
						? error
						: toNodeApiError(this, error, 'HiAPI request failed');

				if (this.continueOnFail()) {
					returnData.push({
						json: { error: nodeError.message },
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

async function getBalance(context: IExecuteFunctions): Promise<INodeExecutionData> {
	const response = await hiApiRequest<{ data?: IDataObject }>(context, {
		method: 'GET',
		baseUrl: getBaseUrl(context),
		path: '/v1/account/balance',
		timeoutMs: 30000,
	});

	const data = (response?.data ?? response) as IDataObject;
	return { json: data };
}

async function createTask(context: IExecuteFunctions, itemIndex: number): Promise<INodeExecutionData> {
	const model = String(context.getNodeParameter('model', itemIndex) ?? '').trim();
	if (!model) {
		throw new NodeOperationError(context.getNode(), 'Please select a HiAPI model', { itemIndex });
	}

	const prompt = String(context.getNodeParameter('prompt', itemIndex, '') ?? '');
	const waitForCompletion = Boolean(context.getNodeParameter('waitForCompletion', itemIndex, true));
	const downloadBinary = Boolean(context.getNodeParameter('downloadBinary', itemIndex, false));
	const additional = (context.getNodeParameter('additionalFields', itemIndex, {}) ?? {}) as IDataObject;

	const input = buildTaskInput(context, itemIndex, model, prompt, additional.inputJson);
	const body: IDataObject = { model, input };

	const callbackUrl = String(additional.callbackUrl ?? '').trim();
	if (callbackUrl) {
		body.callback = { url: callbackUrl };
	}

	const response = await hiApiRequest<CreateTaskResponse>(context, {
		method: 'POST',
		baseUrl: getBaseUrl(context),
		path: '/v1/tasks',
		body,
		// One key per generation; retries inside this request reuse it, so a
		// flaky connection can never create (and charge) two tasks.
		headers: { 'idempotency-key': randomUUID() },
		timeoutMs: 60000,
	});

	const taskId = response?.data?.taskId ?? response?.taskId;
	if (!taskId) {
		throw new NodeOperationError(context.getNode(), 'HiAPI did not return a task ID', {
			itemIndex,
			description: `Response: ${JSON.stringify(response).slice(0, 300)}`,
		});
	}

	if (!waitForCompletion) {
		return {
			json: {
				taskId,
				status: response?.data?.status ?? 'queued',
				model,
			},
		};
	}

	const timeoutMinutes =
		Number(additional.timeoutMinutes) > 0
			? Number(additional.timeoutMinutes)
			: getDefaultTimeoutMinutes(model);
	const pollIntervalSeconds =
		Number(additional.pollIntervalSeconds) > 0
			? Number(additional.pollIntervalSeconds)
			: DEFAULT_POLL_INTERVAL_SECONDS;

	const result = await waitForTask(context, getBaseUrl(context), taskId, {
		timeoutMinutes,
		pollIntervalSeconds,
	});

	throwIfTaskFailed(context, taskId, result.data);

	const item = await buildTaskItem(context, result.data, taskId, downloadBinary);
	item.json.elapsedSeconds = Math.round(result.elapsedSeconds * 10) / 10;

	if (result.timedOut) {
		item.json.timedOut = true;
		item.json.hint = `Task ${taskId} is still "${result.data.status}" after ${timeoutMinutes} minutes. It keeps running on HiAPI; use Get Task with this task ID to fetch the result later.`;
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
	const data = await getTask(context, getBaseUrl(context), taskId);
	throwIfTaskFailed(context, taskId, data);

	return buildTaskItem(context, data, taskId, downloadBinary);
}

function buildTaskInput(
	context: IExecuteFunctions,
	itemIndex: number,
	model: string,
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

	const promptField = getPromptFieldName(model);
	const trimmedPrompt = prompt.trim();
	if (trimmedPrompt) {
		input[promptField] = prompt;
	}

	return input;
}

function throwIfTaskFailed(
	context: IExecuteFunctions,
	taskId: string,
	data: HiApiTaskData,
): void {
	if (data.status !== 'fail') return;

	const message = data.error?.message ?? 'HiAPI task failed';
	const code = data.error?.code;
	throw new NodeApiError(context.getNode(), data as never, {
		message,
		description: `HiAPI task ${taskId} failed${code ? ` (${code})` : ''}`,
	});
}

async function buildTaskItem(
	context: IExecuteFunctions,
	data: HiApiTaskData,
	taskId: string,
	downloadBinary: boolean,
): Promise<INodeExecutionData> {
	const outputs = Array.isArray(data.output) ? data.output : [];
	const json: IDataObject = {
		...data,
		taskId: data.taskId ?? taskId,
		output: outputs as unknown as IDataObject[],
	};

	const item: INodeExecutionData = { json };
	if (!downloadBinary) return item;

	const binary: IBinaryKeyData = {};
	for (let index = 0; index < outputs.length; index++) {
		const url = outputs[index]?.url;
		if (typeof url !== 'string' || url.length === 0) continue;

		let file;
		try {
			file = await downloadFile(context, url, index, data.model ?? taskId);
		} catch (error) {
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

	return item;
}
