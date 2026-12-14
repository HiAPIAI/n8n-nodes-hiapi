import type { IHttpRequestOptions, ILoadOptionsFunctions, IExecuteFunctions } from 'n8n-workflow';

import snapshot from '../models.snapshot.json';
import type { HiApiModel, HiApiModelParam, HiApiModelsPayload } from './types';

export const MODELS_URL = 'https://hiapi.ai/docs/models.json';
export const MODELS_CACHE_TTL_MS = 5 * 60 * 1000;

/** Anything that can fetch the public catalog (loadOptions and execute contexts). */
export type CatalogContext = Pick<ILoadOptionsFunctions, 'helpers'> | Pick<IExecuteFunctions, 'helpers'>;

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
	context: CatalogContext,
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
		} as IHttpRequestOptions);

		const payload: HiApiModelsPayload = Array.isArray(response)
			? { models: response as HiApiModel[] }
			: (response as HiApiModelsPayload);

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

/**
 * Model schema used at execution time: the live catalog wins, the bundled
 * snapshot is only a fallback (new models show up in the dropdown immediately,
 * so prompt/text field mapping must not lag behind).
 */
export async function resolveModel(
	context: CatalogContext,
	modelId: string,
): Promise<HiApiModel | undefined> {
	const cached = cachedModels?.find((model) => model.id === modelId);
	if (cached) return cached;

	const { models } = await loadModelCatalog(context);
	return models.find((model) => model.id === modelId) ?? getModelById(modelId);
}

/** Price hint such as "from $0.00036 per image". */
export function formatModelPrice(model: HiApiModel): string {
	const from = model.pricing?.from;
	if (typeof from !== 'number' || from < 0) return 'price on hiapi.ai';
	if (from === 0) return 'free';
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

/** Snapshot lookup only; prefer {@link resolveModel} at execution time. */
export function getModelById(modelId: string): HiApiModel | undefined {
	return (bundledSnapshot.models ?? []).find((model) => model.id === modelId);
}

/**
 * HiAPI models take their main instruction either as `prompt` (image/video) or
 * as `text` (audio/TTS). Models without either field (background removal,
 * try-on, upscale, …) get no instruction at all.
 */
export function getPromptFieldName(model?: HiApiModel): string | undefined {
	const names = (model?.input ?? []).map((param) => param.name);
	if (names.includes('prompt')) return 'prompt';
	if (names.includes('text')) return 'text';
	return undefined;
}

/** Auto wait budget in minutes, derived from the model category. */
export function getDefaultTimeoutMinutes(model?: HiApiModel): number {
	switch (model?.category ?? 'image') {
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

/**
 * Fields that accept a picture URL. Ported from the ComfyUI plugin's catalog
 * (`IMAGE_FIELD_CANDIDATES` / `is_image_field`) so both clients map images the
 * same way. `video_url` / `audio_url` / `reference_video_urls` never qualify.
 */
export const IMAGE_FIELD_CANDIDATES = [
	'image_urls',
	'image_input',
	'input_urls',
	'image_url',
	'images',
	'image',
	'input_image',
	'first_frame_url',
	'first_frame_image',
	'last_frame_url',
	'last_frame_image',
	'start_image_url',
	'end_image_url',
	'reference_image_urls',
	'reference_image_url',
	'reference_image',
	'mask_url',
	'mask',
	'markup_url',
	'init_image_url',
	'person_image_url',
	'product_image_url',
	'model_image',
	'garment_image',
	'style_image',
	'subject_image',
] as const;

const IMAGE_FIELD_EXCLUDE = new Set([
	'image_prompt',
	'image_size',
	'num_images',
	'images_per_prompt',
]);
const IMAGE_NAME_TOKENS = ['image', 'mask', 'markup'];
const IMAGE_NAME_SUFFIXES = ['_url', '_urls', '_image', '_images'];

export function isImageField(field: HiApiModelParam): boolean {
	const name = field.name ?? '';
	if (!name || IMAGE_FIELD_EXCLUDE.has(name)) return false;
	const type = field.type ?? '';
	if (type !== 'string' && type !== 'string[]') return false;
	if ((IMAGE_FIELD_CANDIDATES as readonly string[]).includes(name)) return true;
	return (
		IMAGE_NAME_TOKENS.some((token) => name.includes(token)) &&
		IMAGE_NAME_SUFFIXES.some((suffix) => name.endsWith(suffix))
	);
}

export interface ImageFieldTarget {
	name: string;
	multiple: boolean;
	required: boolean;
}

/**
 * Image fields the uploaded pictures can go into, required fields first and
 * otherwise in catalog order (same priority the ComfyUI plugin uses).
 */
export function getImageFields(model: HiApiModel): ImageFieldTarget[] {
	const fields = (model.input ?? [])
		.map((field, index) => ({ field, index }))
		.filter(({ field }) => isImageField(field));

	const byPriority = (left: { field: HiApiModelParam; index: number }, right: { field: HiApiModelParam; index: number }) => {
		const requiredDelta = Number(right.field.required === true) - Number(left.field.required === true);
		if (requiredDelta !== 0) return requiredDelta;
		const leftCandidate = (IMAGE_FIELD_CANDIDATES as readonly string[]).indexOf(left.field.name);
		const rightCandidate = (IMAGE_FIELD_CANDIDATES as readonly string[]).indexOf(right.field.name);
		if (leftCandidate !== rightCandidate) {
			if (leftCandidate === -1) return 1;
			if (rightCandidate === -1) return -1;
			return leftCandidate - rightCandidate;
		}
		return left.index - right.index;
	};

	return fields.sort(byPriority).map(({ field }) => ({
		name: field.name,
		multiple: field.type === 'string[]',
		required: field.required === true,
	}));
}

/**
 * Fills the model's image fields with uploaded URLs without overwriting values
 * the user already passed through Input Parameters.
 *
 * - array fields take every remaining image,
 * - single-image fields take one image in catalog order,
 * - with fewer images than single-image fields, later fields stay untouched.
 */
export function applyImageUrls(
	input: Record<string, unknown>,
	model: HiApiModel,
	urls: string[],
): { filledFields: string[]; unusedUrls: string[] } {
	const targets = getImageFields(model);
	if (targets.length === 0) {
		return { filledFields: [], unusedUrls: [...urls] };
	}

	let cursor = 0;
	const filledFields: string[] = [];

	for (const target of targets) {
		if (cursor >= urls.length) break;
		const current = input[target.name];
		const isEmpty =
			current === undefined ||
			current === null ||
			current === '' ||
			(Array.isArray(current) && current.length === 0);
		if (!isEmpty) continue;

		if (target.multiple) {
			input[target.name] = urls.slice(cursor);
			cursor = urls.length;
		} else {
			input[target.name] = urls[cursor];
			cursor += 1;
		}
		filledFields.push(target.name);
	}

	return { filledFields, unusedUrls: urls.slice(cursor) };
}
