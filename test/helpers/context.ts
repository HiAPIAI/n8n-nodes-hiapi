import type {
	IDataObject,
	IExecuteFunctions,
	ILoadOptionsFunctions,
	INode,
} from 'n8n-workflow';

import { MODELS_URL } from '../../nodes/HiApi/generic/catalog';

export interface RecordedCall {
	credentialType?: string;
	method: string;
	url: string;
	headers?: Record<string, string>;
	body?: unknown;
	encoding?: string;
}

export type HttpHandler = (call: RecordedCall) => unknown;

const NODE: INode = {
	id: 'test-node',
	name: 'HiAPI',
	type: 'n8n-nodes-hiapi.hiApi',
	typeVersion: 1,
	position: [0, 0],
	parameters: {},
};

/** Mimics the error shape n8n's HTTP helpers throw (httpCode + parsed body). */
export function httpError(
	status: number,
	body: unknown,
	message = `HTTP ${status}`,
): Error & { httpCode: number; response: { status: number; body: unknown } } {
	return Object.assign(new Error(message), {
		httpCode: status,
		response: { status, body },
	});
}

const EXTENSIONS: Record<string, string> = {
	'image/png': 'png',
	'image/jpeg': 'jpg',
	'video/mp4': 'mp4',
	'audio/mpeg': 'mp3',
};

export interface ExecuteContextOptions {
	parameters: Record<string, unknown>;
	http: HttpHandler;
	items?: IDataObject[];
	continueOnFail?: boolean;
	credentials?: { apiKey: string; baseUrl?: string };
	/** `null` simulates a context without an execution ID (single-step manual test). */
	executionId?: string | null;
	runIndex?: number;
	/** Bytes returned by helpers.getBinaryDataBuffer. */
	binaryBuffer?: Buffer;
	/** Per-binary-property bytes (falls back to binaryBuffer). */
	binaryBuffers?: Record<string, Buffer>;
}

export function createExecuteContext(options: ExecuteContextOptions): {
	context: IExecuteFunctions;
	calls: RecordedCall[];
} {
	const calls: RecordedCall[] = [];
	const items = (options.items ?? [{}]) as never[];

	const run = (call: RecordedCall): unknown => {
		calls.push(call);
		return options.http(call);
	};

	const context = {
		getNode: () => NODE,
		getInputData: () => items,
		getNodeParameter: (name: string, _itemIndex: number, fallback?: unknown) =>
			name in options.parameters ? options.parameters[name] : fallback,
		// n8n's getCredentials() is async; await it in the fake to catch missing awaits.
		getCredentials: async () => ({
			apiKey: 'test-api-key',
			baseUrl: 'https://api.hiapi.test',
			...options.credentials,
		}),
		getExecutionId: () => {
			if (options.executionId === null) throw new Error('No execution ID in single step mode');
			return options.executionId ?? 'execution-test-1';
		},
		runIndex: options.runIndex ?? 0,
		continueOnFail: () => options.continueOnFail === true,
		getExecutionCancelSignal: () => undefined,
		helpers: {
			httpRequestWithAuthentication: async (credentialType: string, request: IDataObject) =>
				run({
					credentialType,
					method: String(request.method),
					url: String(request.url),
					headers: request.headers as Record<string, string>,
					body: request.body,
				}),
			httpRequest: async (request: IDataObject) => {
				// The model catalog is fetched at execution time too; keep it out of
				// the recorded calls and answer with an empty payload so tests fall
				// back to the bundled snapshot.
				if (String(request.url) === MODELS_URL) {
					return { schemaVersion: 2, models: [] };
				}
				return run({
					method: String(request.method),
					url: String(request.url),
					encoding: request.encoding as string | undefined,
					headers: request.headers as Record<string, string>,
				});
			},
			getBinaryDataBuffer: async (itemIndex: number, propertyName: string) => {
				void itemIndex;
				return (
					options.binaryBuffers?.[propertyName] ??
					options.binaryBuffer ??
					Buffer.from('fake-binary')
				);
			},
			prepareBinaryData: async (buffer: Buffer, fileName: string, mimeType: string) => ({
				data: buffer.toString('base64'),
				mimeType,
				fileName,
				fileExtension: EXTENSIONS[mimeType],
			}),
		},
	};

	return { context: context as unknown as IExecuteFunctions, calls };
}

export function createLoadOptionsContext(responder: () => unknown): {
	context: ILoadOptionsFunctions;
	calls: RecordedCall[];
} {
	const calls: RecordedCall[] = [];
	const context = {
		getNode: () => NODE,
		helpers: {
			httpRequest: async (request: IDataObject) => {
				calls.push({
					method: String(request.method),
					url: String(request.url),
					headers: request.headers as Record<string, string>,
				});
				return responder();
			},
		},
	};
	return { context: context as unknown as ILoadOptionsFunctions, calls };
}
