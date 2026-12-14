import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { HiApi, createTaskRetryWindow } from '../nodes/HiApi/HiApi.node';
import { clearUploadUrlCache } from '../nodes/HiApi/generic/api';
import { createExecuteContext, httpError } from './helpers/context';

const MODEL = 'flux-2-klein-4b/text-to-image';

beforeEach(() => {
	clearUploadUrlCache();
});

afterEach(() => {
	createTaskRetryWindow.conflictMs = 60_000;
});

function createParams(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		operation: 'createTask',
		model: MODEL,
		prompt: 'a cat astronaut',
		waitForCompletion: true,
		downloadBinary: false,
		additionalFields: { pollIntervalSeconds: 0.2 },
		...overrides,
	};
}

function createdTask(taskId = 'task_1'): unknown {
	return { code: 200, data: { taskId } };
}

describe('HiAPI node - Create Task', () => {
	it('creates a task, polls it and returns the output list', async () => {
		let polls = 0;
		const { context, calls } = createExecuteContext({
			parameters: createParams(),
			http: (call) => {
				if (call.method === 'POST') return createdTask('task_1');
				polls += 1;
				if (polls === 1) return { data: { taskId: 'task_1', status: 'handling' } };
				return {
					data: {
						taskId: 'task_1',
						status: 'success',
						model: MODEL,
						output: [
							{
								artifactId: 'art_1',
								url: 'https://cdn.hiapi.test/art_1.png',
								type: 'image',
								expireAt: '2026-12-15T00:00:00Z',
							},
						],
					},
				};
			},
		});

		const result = await new HiApi().execute.call(context);
		const item = result[0][0];

		expect(item.json.taskId).toBe('task_1');
		expect(item.json.status).toBe('success');
		expect(item.json.output).toEqual([
			expect.objectContaining({ url: 'https://cdn.hiapi.test/art_1.png', type: 'image' }),
		]);
		expect(item.binary).toBeUndefined();
		expect(polls).toBe(2);

		expect(calls[0]).toMatchObject({
			credentialType: 'hiApiApi',
			method: 'POST',
			url: 'https://api.hiapi.test/v1/tasks',
			body: { model: MODEL, input: { prompt: 'a cat astronaut' } },
		});
		expect(calls[0].headers?.['idempotency-key']).toMatch(/^[0-9a-f]{32}$/);
	});

	it('retries a download once the CDN edge recovers and names the file after the model', async () => {
		let downloads = 0;
		const { context } = createExecuteContext({
			parameters: createParams({ downloadBinary: true }),
			http: (call) => {
				if (call.method === 'POST') return createdTask('task_dl');
				if (call.url === 'https://cdn.hiapi.test/flux.png') {
					downloads += 1;
					if (downloads === 1) {
						throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
					}
					return { body: Buffer.from('png-bytes'), headers: { 'content-type': 'image/png' } };
				}
				return {
					data: {
						taskId: 'task_dl',
						status: 'success',
						model: MODEL,
						output: [{ url: 'https://cdn.hiapi.test/flux.png', type: 'image' }],
					},
				};
			},
		});

		const result = await new HiApi().execute.call(context);
		const binary = result[0][0].binary?.data;

		expect(downloads).toBe(2);
		expect(binary?.fileName).toMatch(/^flux-2-klein-4b-text-to-image-\d+-0\.png$/);
	});

	it('derives a stable Idempotency-Key per execution, node, item and run', async () => {
		const postKeyFor = async (
			executionId: string | null,
			runIndex = 0,
			override?: string,
		): Promise<string | undefined> => {
			const { context, calls } = createExecuteContext({
				parameters: createParams({
					waitForCompletion: false,
					additionalFields: { ...(override ? { idempotencyKey: override } : {}) },
				}),
				executionId,
				runIndex,
				http: () => createdTask('task_key'),
			});
			await new HiApi().execute.call(context);
			return calls.find((call) => call.method === 'POST')?.headers?.['idempotency-key'];
		};

		const first = await postKeyFor('execution-a');
		// Retry On Fail replays execute() with the same execution/run index: same key.
		expect(await postKeyFor('execution-a')).toBe(first);
		// A new execution (manual re-run) is a new generation: new key.
		expect(await postKeyFor('execution-b')).not.toBe(first);
		expect(await postKeyFor('execution-a', 1)).not.toBe(first);
		// Manual single-step tests have no execution ID: random UUID.
		const randomKey = await postKeyFor(null);
		expect(randomKey).toMatch(
			/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
		);
		expect(await postKeyFor(null)).not.toBe(randomKey);
		// Explicit override wins.
		expect(await postKeyFor('execution-a', 0, 'my-own-key')).toBe('my-own-key');
	});

	it('reuses the uploaded URL across Retry On Fail so the task body stays identical', async () => {
		let uploads = 0;
		const submitBody = async (): Promise<unknown> => {
			const { context, calls } = createExecuteContext({
				parameters: createParams({
					model: 'flux-2-klein-4b/image-to-image',
					prompt: 'recolor',
					waitForCompletion: false,
					imageBinaryProperties: 'data',
					additionalFields: { pollIntervalSeconds: 0.2 },
				}),
				items: [
					{ json: {}, binary: { data: { fileName: 'a.png', mimeType: 'image/png' } } } as never,
				],
				http: (call) => {
					if (call.url.endsWith('/v1/uploads')) {
						uploads += 1;
						return { code: 200, data: { url: `https://cdn.hiapi.test/random-${uploads}.png` } };
					}
					return createdTask('task_retry_upload');
				},
			});
			await new HiApi().execute.call(context);
			return calls.find((call) => call.url.endsWith('/v1/tasks'))?.body;
		};

		const first = await submitBody();
		// Retry On Fail re-runs execute() for the same execution/node/item/run.
		const second = await submitBody();

		expect(second).toEqual(first);
		expect(uploads).toBe(1);
		expect(JSON.stringify(first)).toContain('https://cdn.hiapi.test/random-1.png');
	});

	it('explains a 422 idempotency mismatch and says no double charge', async () => {
		const { context } = createExecuteContext({
			parameters: createParams(),
			http: () => {
				throw httpError(422, {
					code: 422,
					error_code: 'IDEMPOTENCY_KEY_REUSED',
					message: 'idempotency key reused with a different request body',
				});
			},
		});

		let caught: Error & { description?: string } = new Error('not thrown');
		try {
			await new HiApi().execute.call(context);
		} catch (error) {
			caught = error as Error & { description?: string };
		}

		expect(caught.message).toContain('no double charge');
		expect(String(caught.description)).toMatch(/Idempotency-Key: [0-9a-f]{32}/);
		expect(String(caught.description)).toContain('NOT charged twice');
	});

	it('marks a replayed request when HiAPI reuses the task behind the Idempotency-Key', async () => {
		const { context } = createExecuteContext({
			parameters: createParams({ waitForCompletion: false }),
			http: () => ({
				body: { code: 200, data: { taskId: 'task_replay' } },
				headers: { 'Idempotent-Replay': 'true' },
				statusCode: 200,
			}),
		});

		const result = await new HiApi().execute.call(context);

		expect(result[0][0].json.taskId).toBe('task_replay');
		expect(result[0][0].json.replayed).toBe(true);
	});

	it('uploads binary images and fills an array image field with every file', async () => {
		let uploads = 0;
		const { context, calls } = createExecuteContext({
			parameters: createParams({
				model: 'nano-banana-2',
				prompt: 'turn these into a postcard',
				waitForCompletion: false,
				imageBinaryProperties: 'data, second',
				additionalFields: { pollIntervalSeconds: 0.2 },
			}),
			items: [
				{
					json: {},
					binary: {
						data: { fileName: 'first.png', mimeType: 'image/png' },
						second: { fileName: 'second.jpg', mimeType: 'image/jpeg' },
					},
				} as never,
			],
			binaryBuffers: { data: Buffer.from('first-file-bytes'), second: Buffer.from('second-file-bytes') },
			http: (call) => {
				if (call.url.endsWith('/v1/uploads')) {
					uploads += 1;
					return { code: 200, data: { url: `https://cdn.hiapi.test/upload-${uploads}.png` } };
				}
				return createdTask('task_images');
			},
		});

		const result = await new HiApi().execute.call(context);
		const taskCall = calls.find((call) => call.url.endsWith('/v1/tasks'));

		expect(uploads).toBe(2);
		expect(taskCall?.credentialType).toBe('hiApiApi');
		expect(taskCall?.body).toEqual({
			model: 'nano-banana-2',
			input: {
				image_input: [
					'https://cdn.hiapi.test/upload-1.png',
					'https://cdn.hiapi.test/upload-2.png',
				],
				prompt: 'turn these into a postcard',
			},
		});
		expect(result[0][0].json.uploadedImages).toHaveLength(2);
	});

	it('fills a single-image field with the first file and skips prompt for models without one', async () => {
		let uploads = 0;
		const { context, calls } = createExecuteContext({
			parameters: createParams({
				model: '851-labs/background-remover',
				prompt: 'this model has no prompt field',
				waitForCompletion: false,
				imageBinaryProperties: 'data,second',
				additionalFields: { pollIntervalSeconds: 0.2 },
			}),
			items: [
				{
					json: {},
					binary: {
						data: { fileName: 'cutout.png', mimeType: 'image/png' },
						second: { fileName: 'spare.png', mimeType: 'image/png' },
					},
				} as never,
			],
			http: (call) => {
				if (call.url.endsWith('/v1/uploads')) {
					uploads += 1;
					return { data: { url: `https://cdn.hiapi.test/${uploads}.png` } };
				}
				return createdTask('task_single');
			},
		});

		await new HiApi().execute.call(context);
		const taskCall = calls.find((call) => call.url.endsWith('/v1/tasks'));

		expect(taskCall?.body).toEqual({
			model: '851-labs/background-remover',
			input: { image_url: 'https://cdn.hiapi.test/1.png' },
		});
	});

	it('refuses to upload images when the model has no free image field', async () => {
		const { context } = createExecuteContext({
			parameters: createParams({
				model: 'nano-banana-2',
				waitForCompletion: false,
				imageBinaryProperties: 'data',
				additionalFields: { inputJson: '{"image_input":["https://user.example/x.png"]}' },
			}),
			items: [
				{ json: {}, binary: { data: { fileName: 'a.png', mimeType: 'image/png' } } } as never,
			],
			http: (call) =>
				call.url.endsWith('/v1/uploads')
					? { data: { url: 'https://cdn.hiapi.test/up.png' } }
					: createdTask('task_conflict'),
		});

		await expect(new HiApi().execute.call(context)).rejects.toThrow(
			'has no free image input field',
		);
	});

	it('tolerates a short 404 right after creating the task', async () => {
		let polls = 0;
		const { context } = createExecuteContext({
			parameters: createParams({ additionalFields: { pollIntervalSeconds: 0.2 } }),
			http: (call) => {
				if (call.method === 'POST') return createdTask('task_lag');
				polls += 1;
				if (polls === 1) throw httpError(404, { message: 'task not found yet' });
				return { data: { taskId: 'task_lag', status: 'success', output: [] } };
			},
		});

		const result = await new HiApi().execute.call(context);

		expect(result[0][0].json.status).toBe('success');
		expect(polls).toBe(2);
	});

	it('returns a timeout instead of failing when polling errors run past the deadline', async () => {
		const { context } = createExecuteContext({
			parameters: createParams({
				additionalFields: { pollIntervalSeconds: 0.2, timeoutMinutes: 0.002 },
			}),
			http: (call) => {
				if (call.method === 'POST') return createdTask('task_late');
				throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
			},
		});

		const result = await new HiApi().execute.call(context);
		const json = result[0][0].json;

		expect(json.timedOut).toBe(true);
		expect(json.taskId).toBe('task_late');
		expect(String(json.hint)).toContain('Get Task');
	});

	it('skips result downloads above the size limit but keeps the URL', async () => {
		const { context } = createExecuteContext({
			parameters: createParams({ downloadBinary: true, maxDownloadSizeMb: 0.001 }),
			http: (call) => {
				if (call.method === 'HEAD') {
					return { statusCode: 200, headers: { 'content-length': '10485760' } };
				}
				if (call.method === 'POST') return createdTask('task_big');
				return {
					data: {
						taskId: 'task_big',
						status: 'success',
						output: [{ url: 'https://cdn.hiapi.test/big.mp4', type: 'video' }],
					},
				};
			},
		});

		const result = await new HiApi().execute.call(context);
		const json = result[0][0].json;

		expect(result[0][0].binary).toBeUndefined();
		expect(json.output).toEqual([
			expect.objectContaining({ url: 'https://cdn.hiapi.test/big.mp4' }),
		]);
		expect(json.skippedDownloads).toEqual([
			expect.objectContaining({ url: 'https://cdn.hiapi.test/big.mp4', sizeBytes: 10485760 }),
		]);
	});

	it('merges Input Parameters JSON and the callback URL into the task body', async () => {
		const { context, calls } = createExecuteContext({
			parameters: createParams({
				model: 'flux-2-klein-4b/text-to-image',
				waitForCompletion: false,
				additionalFields: {
					inputJson: { resolution: '0.25 MP', aspect_ratio: '16:9' },
					callbackUrl: 'https://example.com/hook',
				},
			}),
			http: () => createdTask('task_2'),
		});

		await new HiApi().execute.call(context);

		expect(calls[0].body).toEqual({
			model: MODEL,
			input: { resolution: '0.25 MP', aspect_ratio: '16:9', prompt: 'a cat astronaut' },
			callback: { url: 'https://example.com/hook' },
		});
	});

	it('accepts Input Parameters JSON as a string', async () => {
		const { context, calls } = createExecuteContext({
			parameters: createParams({
				prompt: '',
				waitForCompletion: false,
				additionalFields: { inputJson: '{"prompt":"from json","seed":7}' },
			}),
			http: () => createdTask('task_3'),
		});

		await new HiApi().execute.call(context);

		expect(calls[0].body).toEqual({ model: MODEL, input: { prompt: 'from json', seed: 7 } });
	});

	it('sends the prompt as "text" for speech models', async () => {
		const { context, calls } = createExecuteContext({
			parameters: createParams({
				model: 'qwen-audio-3.1-tts-flash',
				prompt: 'Hello from HiAPI',
				waitForCompletion: false,
				additionalFields: { inputJson: '{"voice":"longanhuan_v3.1"}' },
			}),
			http: () => createdTask('task_audio'),
		});

		await new HiApi().execute.call(context);

		expect(calls[0].body).toEqual({
			model: 'qwen-audio-3.1-tts-flash',
			input: { voice: 'longanhuan_v3.1', text: 'Hello from HiAPI' },
		});
	});

	it('rejects invalid Input Parameters JSON with a readable error', async () => {
		const { context, calls } = createExecuteContext({
			parameters: createParams({ additionalFields: { inputJson: '{not json' } }),
			http: () => createdTask(),
		});

		await expect(new HiApi().execute.call(context)).rejects.toThrow(
			'Input Parameters must be valid JSON',
		);
		expect(calls).toHaveLength(0);
	});

	it('returns the task ID immediately when Wait for Completion is off', async () => {
		const { context, calls } = createExecuteContext({
			parameters: createParams({ waitForCompletion: false }),
			http: () => createdTask('task_now'),
		});

		const result = await new HiApi().execute.call(context);

		expect(result[0][0].json).toMatchObject({
			taskId: 'task_now',
			status: 'queued',
			model: MODEL,
		});
		expect(calls.filter((call) => call.method === 'GET')).toHaveLength(0);
	});

	it('surfaces the HiAPI error message when the task fails', async () => {
		const { context } = createExecuteContext({
			parameters: createParams({ additionalFields: { pollIntervalSeconds: 0.2 } }),
			http: (call) => {
				if (call.method === 'POST') return createdTask('task_fail');
				return {
					data: {
						taskId: 'task_fail',
						status: 'fail',
						error: { code: 'CONTENT_MODERATION', message: 'prompt rejected by safety filter' },
					},
				};
			},
		});

		await expect(new HiApi().execute.call(context)).rejects.toThrow(
			'prompt rejected by safety filter',
		);
	});

	it('does not fail on timeout but returns the task ID and a hint', async () => {
		const { context } = createExecuteContext({
			parameters: createParams({
				additionalFields: { pollIntervalSeconds: 0.2, timeoutMinutes: 0.002 },
			}),
			http: (call) =>
				call.method === 'POST'
					? createdTask('task_slow')
					: { data: { taskId: 'task_slow', status: 'handling' } },
		});

		const result = await new HiApi().execute.call(context);
		const json = result[0][0].json;

		expect(json.taskId).toBe('task_slow');
		expect(json.status).toBe('handling');
		expect(json.timedOut).toBe(true);
		expect(String(json.hint)).toContain('Get Task');
	});

	it('downloads the generated files as binary data when asked', async () => {
		const { context, calls } = createExecuteContext({
			parameters: createParams({ downloadBinary: true }),
			http: (call) => {
				if (call.method === 'POST') return createdTask('task_bin');
				if (call.url === 'https://cdn.hiapi.test/out.png') {
					return { body: Buffer.from('fake-png'), headers: { 'content-type': 'image/png' } };
				}
				return {
					data: {
						taskId: 'task_bin',
						status: 'success',
						output: [{ url: 'https://cdn.hiapi.test/out.png', type: 'image' }],
					},
				};
			},
		});

		const result = await new HiApi().execute.call(context);
		const binary = result[0][0].binary?.data;

		expect(binary?.mimeType).toBe('image/png');
		expect(binary?.fileExtension).toBe('png');
		expect(Buffer.from(String(binary?.data), 'base64').toString()).toBe('fake-png');
		expect(calls.some((call) => call.url === 'https://cdn.hiapi.test/out.png')).toBe(true);
	});
});

describe('HiAPI node - Get Task and Get Balance', () => {
	it('fetches a finished task and its binary output', async () => {
		const { context } = createExecuteContext({
			parameters: { operation: 'getTask', taskId: 'task_42', downloadBinary: true },
			http: (call) => {
				if (call.url === 'https://cdn.hiapi.test/video.mp4') {
					return { body: Buffer.from('fake-mp4'), headers: { 'content-type': 'video/mp4' } };
				}
				return {
					data: {
						taskId: 'task_42',
						status: 'success',
						output: [{ url: 'https://cdn.hiapi.test/video.mp4', type: 'video' }],
					},
				};
			},
		});

		const result = await new HiApi().execute.call(context);

		expect(result[0][0].json).toMatchObject({ taskId: 'task_42', status: 'success' });
		expect(result[0][0].binary?.data?.mimeType).toBe('video/mp4');
	});

	it('surfaces the task error message on a failed task', async () => {
		const { context } = createExecuteContext({
			parameters: { operation: 'getTask', taskId: 'task_bad', downloadBinary: false },
			http: () => ({
				data: {
					taskId: 'task_bad',
					status: 'fail',
					error: { code: 'GENERATION_FAILED', message: 'upstream model crashed' },
				},
			}),
		});

		await expect(new HiApi().execute.call(context)).rejects.toThrow('upstream model crashed');
	});

	it('returns the account balance', async () => {
		const { context, calls } = createExecuteContext({
			parameters: { operation: 'getBalance' },
			http: () => ({
				object: 'account_balance',
				balance_usd: 42.5,
				used_usd: 7.5,
				currency: 'USD',
			}),
		});

		const result = await new HiApi().execute.call(context);

		expect(result[0][0].json).toMatchObject({
			object: 'account_balance',
			balance_usd: 42.5,
			currency: 'USD',
		});
		expect(calls[0]).toMatchObject({
			credentialType: 'hiApiApi',
			method: 'GET',
			url: 'https://api.hiapi.test/v1/account/balance',
		});
	});
});

describe('HiAPI node - errors, retries and continueOnFail', () => {
	it('exposes the HiAPI error.message on a 400 response', async () => {
		const { context } = createExecuteContext({
			parameters: createParams(),
			http: () => {
				throw httpError(400, {
					code: 400,
					data: null,
					error_code: 'INVALID_REQUEST',
					message: 'invalid input: prompt: missing required field "prompt"',
				});
			},
		});

		await expect(new HiApi().execute.call(context)).rejects.toThrow(
			'invalid input: prompt: missing required field "prompt"',
		);
	});

	it('retries 409 with the same key until HiAPI replays the created task', async () => {
		let posts = 0;
		const { context, calls } = createExecuteContext({
			parameters: createParams({ waitForCompletion: false }),
			http: () => {
				posts += 1;
				if (posts <= 2) {
					const conflict = httpError(409, {
						code: 409,
						error_code: 'IDEMPOTENT_REQUEST_IN_PROGRESS',
						message: 'the request with this Idempotency-Key is still being processed',
					});
					Object.assign((conflict as { response: { headers: Record<string, string> } }).response, {
						headers: { 'retry-after': '0' },
					});
					throw conflict;
				}
				return {
					body: { code: 200, data: { taskId: 'task_after_409' } },
					headers: { 'Idempotent-Replay': 'true' },
					statusCode: 200,
				};
			},
		});

		const result = await new HiApi().execute.call(context);
		const postCalls = calls.filter((call) => call.method === 'POST');

		expect(result[0][0].json.taskId).toBe('task_after_409');
		expect(result[0][0].json.replayed).toBe(true);
		expect(postCalls).toHaveLength(3);
		const keys = postCalls.map((call) => call.headers?.['idempotency-key']);
		expect(new Set(keys).size).toBe(1);
	});

	it('gives up on 409 after the conflict window and keeps the key in the error', async () => {
		createTaskRetryWindow.conflictMs = 150;
		const { context } = createExecuteContext({
			parameters: createParams(),
			http: () => {
				throw httpError(409, {
					code: 409,
					error_code: 'IDEMPOTENT_REQUEST_IN_PROGRESS',
					message: 'the request with this Idempotency-Key is still being processed',
				});
			},
		});

		let caught: Error & { description?: string } = new Error('not thrown');
		try {
			await new HiApi().execute.call(context);
		} catch (error) {
			caught = error as Error & { description?: string };
		}

		expect(caught.message).toContain('still being processed');
		expect(String(caught.description)).toMatch(/Idempotency-Key: [0-9a-f]{32}/);
		expect(String(caught.description)).toContain('still processing');
	});

	it('keeps the Idempotency-Key in continueOnFail items when 409 never resolves', async () => {
		createTaskRetryWindow.conflictMs = 150;
		const { context } = createExecuteContext({
			parameters: createParams(),
			continueOnFail: true,
			http: () => {
				throw httpError(409, { message: 'still being processed' });
			},
		});

		const result = await new HiApi().execute.call(context);
		const json = result[0][0].json;

		expect(String(json.error)).toContain('still being processed');
		expect(String(json.idempotencyKey)).toMatch(/^[0-9a-f]{32}$/);
	});

	it('retries transient network errors flagged with a string error code', async () => {
		let posts = 0;
		const { context, calls } = createExecuteContext({
			parameters: createParams({ waitForCompletion: false }),
			http: () => {
				posts += 1;
				if (posts === 1) {
					const error = new Error(
						'The connection to the server was closed unexpectedly, perhaps it is offline',
					) as Error & { httpCode: string };
					error.httpCode = 'ECONNRESET';
					throw error;
				}
				return createdTask('task_net');
			},
		});

		const result = await new HiApi().execute.call(context);

		expect(result[0][0].json.taskId).toBe('task_net');
		expect(calls.filter((call) => call.method === 'POST')).toHaveLength(2);
	});

	it('reuses the same Idempotency-Key when a network error is retried', async () => {
		let posts = 0;
		const { context, calls } = createExecuteContext({
			parameters: createParams({ waitForCompletion: false }),
			http: () => {
				posts += 1;
				if (posts <= 2) {
					throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
				}
				return createdTask('task_retry');
			},
		});

		const result = await new HiApi().execute.call(context);
		const postCalls = calls.filter((call) => call.method === 'POST');

		expect(result[0][0].json.taskId).toBe('task_retry');
		expect(postCalls).toHaveLength(3);
		const keys = postCalls.map((call) => call.headers?.['idempotency-key']);
		expect(new Set(keys).size).toBe(1);
	});

	it('keeps the task ID in continueOnFail items when polling fails after creation', async () => {
		const { context } = createExecuteContext({
			parameters: createParams({ additionalFields: { pollIntervalSeconds: 0.2 } }),
			continueOnFail: true,
			http: (call) => {
				if (call.method === 'POST') return createdTask('task_keep');
				return {
					data: {
						taskId: 'task_keep',
						status: 'fail',
						error: { code: 'GENERATION_FAILED', message: 'upstream exploded' },
					},
				};
			},
		});

		const result = await new HiApi().execute.call(context);
		const json = result[0][0].json;

		expect(json.error).toBe('upstream exploded');
		expect(json.taskId).toBe('task_keep');
	});

	it('retries 5xx errors even when the status arrives as a numeric string', async () => {
		let posts = 0;
		const { context, calls } = createExecuteContext({
			parameters: createParams({ waitForCompletion: false }),
			http: () => {
				posts += 1;
				if (posts === 1) {
					throw Object.assign(new Error('server error'), {
						httpCode: '500',
						response: { status: 500, body: { message: 'internal error' } },
					});
				}
				return createdTask('task_5xx');
			},
		});

		const result = await new HiApi().execute.call(context);

		expect(result[0][0].json.taskId).toBe('task_5xx');
		expect(calls.filter((call) => call.method === 'POST')).toHaveLength(2);
	});

	it('awaits the credential and uses a custom base URL for every request', async () => {
		let uploads = 0;
		const { context, calls } = createExecuteContext({
			parameters: createParams({
				model: 'flux-2-klein-4b/image-to-image',
				waitForCompletion: false,
				imageBinaryProperties: 'data',
			}),
			credentials: { apiKey: 'gateway-key', baseUrl: 'https://gateway.example/' },
			items: [
				{ json: {}, binary: { data: { fileName: 'a.png', mimeType: 'image/png' } } } as never,
			],
			http: (call) => {
				if (call.url.endsWith('/v1/uploads')) {
					uploads += 1;
					return { code: 200, data: { url: 'https://cdn.hiapi.test/up.png' } };
				}
				return createdTask('task_gateway');
			},
		});

		await new HiApi().execute.call(context);
		const uploadCall = calls.find((call) => call.url.endsWith('/v1/uploads'));
		const taskCall = calls.find((call) => call.url.endsWith('/v1/tasks'));

		expect(uploads).toBe(1);
		expect(uploadCall?.url).toBe('https://gateway.example/v1/uploads');
		expect(taskCall?.url).toBe('https://gateway.example/v1/tasks');
	});

	it('uses the custom base URL for the account balance too', async () => {
		const { context, calls } = createExecuteContext({
			parameters: { operation: 'getBalance' },
			credentials: { apiKey: 'gateway-key', baseUrl: ' https://gateway.example ' },
			http: () => ({ object: 'account_balance', balance_usd: 1, used_usd: 0, currency: 'USD' }),
		});

		await new HiApi().execute.call(context);

		expect(calls[0].url).toBe('https://gateway.example/v1/account/balance');
	});

	it('returns an error item instead of failing when continueOnFail is on', async () => {
		const { context } = createExecuteContext({
			parameters: createParams(),
			continueOnFail: true,
			http: () => {
				throw httpError(400, { message: 'model not available via /v1/tasks' });
			},
		});

		const result = await new HiApi().execute.call(context);

		expect(result[0][0].json.error).toBe('model not available via /v1/tasks');
	});
});
