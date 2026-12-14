#!/usr/bin/env node
/**
 * Regenerates nodes/HiApi/models.snapshot.json from the public HiAPI catalog.
 *
 * The snapshot is bundled with the package so the model dropdown still works
 * when https://hiapi.ai/docs/models.json is unreachable (offline, firewalled
 * n8n instances, temporary CDN issues).
 *
 * Usage: npm run models:snapshot
 */
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const MODELS_URL = 'https://hiapi.ai/docs/models.json';
const here = path.dirname(fileURLToPath(import.meta.url));
const target = path.join(here, '..', 'nodes', 'HiApi', 'models.snapshot.json');

const response = await fetch(MODELS_URL, { headers: { accept: 'application/json' } });
if (!response.ok) {
	throw new Error(`Failed to download ${MODELS_URL}: HTTP ${response.status}`);
}

const payload = await response.json();
const models = Array.isArray(payload) ? payload : payload.models;
if (!Array.isArray(models) || models.length === 0) {
	throw new Error('Unexpected models.json payload: no models array');
}

const trimmed = models.map((model) => ({
	id: model.id,
	title: model.title,
	category: model.category,
	capability: model.capability,
	availability: model.availability,
	protocol: model.protocol,
	route: model.route,
	input: (model.input ?? []).map((param) => ({
		name: param.name,
		type: param.type,
		required: param.required === true,
	})),
	pricing: model.pricing
		? {
				from: model.pricing.from,
				unit: model.pricing.unit,
				unitKey: model.pricing.unitKey,
			}
		: undefined,
}));

const snapshot = {
	schemaVersion: payload.schemaVersion ?? 2,
	generatedAt: new Date().toISOString(),
	source: MODELS_URL,
	models: trimmed,
};

await writeFile(target, JSON.stringify(snapshot) + '\n', 'utf8');
console.log(
	`Wrote ${trimmed.length} models to ${path.relative(process.cwd(), target)} (${(
		Buffer.byteLength(JSON.stringify(snapshot)) / 1024
	).toFixed(0)} KiB)`,
);
