import type { ILoadOptionsFunctions } from 'n8n-workflow';

import snapshot from '../models.snapshot.json';
import type { HiApiModel, HiApiModelsPayload } from './types';

export const MODELS_URL = 'https://hiapi.ai/docs/models.json';
export const MODELS_CACHE_TTL_MS = 5 * 60 * 1000;

const bundledSnapshot = snapshot as unknown as HiApiModelsPayload;

let cachedModels: HiApiModel[] | undefined;
let cachedAt = 0;

/** Models the node can actually run: asynchronous `/v1/tasks` protocol, online only. */
export function selectUsableModels(models: HiApiModel[]): HiApiModel[] {
	return models.filter(
		(model) => model.availability === 'online' && (model.protocol ?? 'tasks') === 'tasks',
	);
}

export function getSnapshotModels(): HiApiModel[] {
	return selectUsableModels(bundledSnapshot.models ?? []);
}

function isUsablePayload(payload: unknown): payload is HiApiModelsPayload {
	if (payload === null || typeof payload !== 'object') return false;
	const models = (payload as HiApiModelsPayload).models;
	return Array.isArray(models) && models.length > 0;
}

/**
 * Loads the public model catalog. Falls back to the bundled snapshot when the
 * catalog cannot be fetched or does not look like the expected payload.
 */
export async function loadModelCatalog(
	context: ILoadOptionsFunctions,
): Promise<{ models: HiApiModel[]; source: 'remote' | 'snapshot' }> {
	if (cachedModels && Date.now() - cachedAt < MODELS_CACHE_TTL_MS) {
		return { models: cachedModels, source: 'remote' };
	}

	try {
		const response = await context.helpers.httpRequest({
			method: 'GET',
			url: MODELS_URL,
			json: true,
			timeout: 10000,
			headers: { accept: 'application/json' },
		});

		const payload: HiApiModelsPayload = Array.isArray(response)
			? { models: response as HiApiModel[] }
			: response;

		if (!isUsablePayload(payload)) {
			throw new Error('Unexpected models.json payload');
		}

		const usable = selectUsableModels(payload.models);
		if (usable.length === 0) {
			throw new Error('models.json contains no online /v1/tasks models');
		}

		cachedModels = usable;
		cachedAt = Date.now();
		return { models: usable, source: 'remote' };
	} catch {
		return { models: getSnapshotModels(), source: 'snapshot' };
	}
}

/** Price hint such as "from $0.00036 per image". */
export function formatModelPrice(model: HiApiModel): string {
	const from = model.pricing?.from;
	if (typeof from !== 'number' || from < 0) return 'price on hiapi.ai';
	const unit = model.pricing?.unit ? ` ${model.pricing.unit}` : '';
	const amount =
		from >= 1 ? from.toFixed(2) : from.toFixed(5).replace(/0+$/, '').replace(/\.$/, '');
	return `from $${amount}${unit}`;
}

export function formatModelOption(model: HiApiModel): {
	name: string;
	value: string;
	description: string;
} {
	const category = model.category ? model.category.toUpperCase() : 'OTHER';
	const capability = model.capability ? ` · ${model.capability}` : '';
	const route = model.route && model.route !== 'default' ? ` · route ${model.route}` : '';
	const title = model.title ?? model.id;
	return {
		name: `[${category}] ${title} — ${formatModelPrice(model)}`,
		value: model.id,
		description: `${model.id}${capability}${route}`,
	};
}

export function getModelById(modelId: string): HiApiModel | undefined {
	return (bundledSnapshot.models ?? []).find((model) => model.id === modelId);
}

/**
 * HiAPI models take their main instruction either as `prompt` (image/video) or
 * as `text` (audio/TTS). Pick the right key so one Prompt field works for all.
 */
export function getPromptFieldName(modelId: string | undefined): string {
	const model = modelId ? getModelById(modelId) : undefined;
	const names = (model?.input ?? []).map((param) => param.name);
	if (names.includes('prompt')) return 'prompt';
	if (names.includes('text')) return 'text';
	return 'prompt';
}

/** Auto wait budget in minutes, derived from the model category. */
export function getDefaultTimeoutMinutes(modelId: string | undefined): number {
	const category = (modelId ? getModelById(modelId)?.category : undefined) ?? 'image';
	switch (category) {
		case 'video':
			return 30;
		case '3d':
			return 30;
		case 'text':
			return 5;
		default:
			return 10;
	}
}
