import type { ILoadOptionsFunctions, INodePropertyOptions } from 'n8n-workflow';

import { formatModelOption, loadModelCatalog } from '../generic/catalog';

/**
 * Model dropdown backed by the public HiAPI catalog (models.json).
 * New models show up without shipping a new node version; a bundled snapshot
 * keeps the dropdown usable when the catalog is unreachable.
 */
export async function getModels(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
	const { models } = await loadModelCatalog(this);

	return models.map(formatModelOption).sort((left, right) => left.name.localeCompare(right.name));
}

export const loadOptions = {
	getModels,
};
