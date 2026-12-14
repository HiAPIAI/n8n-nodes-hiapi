import { describe, expect, it } from 'vitest';

import { formatModelOption, formatModelPrice, selectUsableModels } from '../nodes/HiApi/generic/catalog';
import { getModels } from '../nodes/HiApi/methods/loadOptions';
import { createLoadOptionsContext } from './helpers/context';

describe('HiAPI model catalog', () => {
	it('formats options with category and starting price', () => {
		const option = formatModelOption({
			id: 'flux-2-klein-4b/text-to-image',
			title: 'Flux 2 Klein 4B',
			category: 'image',
			route: 'default',
			pricing: { from: 0.00036, unit: 'per image' },
		});

		expect(option.value).toBe('flux-2-klein-4b/text-to-image');
		expect(option.name).toBe('[IMAGE] Flux 2 Klein 4B — from $0.00036 per image');
		expect(option.description).toContain('flux-2-klein-4b/text-to-image');
	});

	it('formats prices for cheap and expensive models', () => {
		expect(formatModelPrice({ id: 'a', pricing: { from: 0.018, unit: 'per image' } })).toBe(
			'from $0.018 per image',
		);
		expect(formatModelPrice({ id: 'a', pricing: { from: 1.5, unit: 'per video' } })).toBe(
			'from $1.50 per video',
		);
		expect(formatModelPrice({ id: 'a' })).toBe('price on hiapi.ai');
	});

	it('keeps only online task models', () => {
		const usable = selectUsableModels([
			{ id: 'a', availability: 'online', protocol: 'tasks' },
			{ id: 'b', availability: 'coming_soon', protocol: 'tasks' },
			{ id: 'c', availability: 'online', protocol: 'messages' },
			{ id: 'd', availability: 'online' },
		]);
		expect(usable.map((model) => model.id)).toEqual(['a', 'd']);
	});

	it('falls back to the bundled snapshot when models.json is unreachable', async () => {
		const { context, calls } = createLoadOptionsContext(() => {
			throw new Error('getaddrinfo ENOTFOUND hiapi.ai');
		});

		const options = await getModels.call(context);
		const values = options.map((option) => option.value);

		expect(calls[0].url).toBe('https://hiapi.ai/docs/models.json');
		expect(options.length).toBeGreaterThan(200);
		expect(values).toContain('flux-2-klein-4b/text-to-image');
		expect(values).toContain('seedance-2.0-mini');
		expect(values).not.toContain('elevenlabs/music-v2');
		expect(values).not.toContain('claude-opus-5-5');
		expect(options.every((option) => option.name.startsWith('['))).toBe(true);
	});

	it('uses the remote catalog when it is available', async () => {
		const { context } = createLoadOptionsContext(() => ({
			schemaVersion: 2,
			models: [
				{
					id: 'brand-new/model',
					title: 'Brand New',
					category: 'video',
					availability: 'online',
					protocol: 'tasks',
					pricing: { from: 0.05, unit: 'per second' },
				},
				{ id: 'soon/model', availability: 'coming_soon', protocol: 'tasks' },
			],
		}));

		const options = await getModels.call(context);

		expect(options).toHaveLength(1);
		expect(options[0]).toMatchObject({
			value: 'brand-new/model',
			name: '[VIDEO] Brand New — from $0.05 per second',
		});
	});
});
