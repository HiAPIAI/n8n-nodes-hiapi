export interface HiApiModelParam {
	name: string;
	type: string;
	required?: boolean;
}

export interface HiApiModelPricing {
	from?: number;
	unit?: string;
	unitKey?: string;
}

export interface HiApiModel {
	id: string;
	title?: string;
	category?: string;
	capability?: string;
	availability?: string;
	protocol?: string;
	route?: string;
	input?: HiApiModelParam[];
	pricing?: HiApiModelPricing;
}

export interface HiApiModelsPayload {
	schemaVersion?: number;
	generatedAt?: string;
	source?: string;
	models: HiApiModel[];
}

export interface HiApiTaskOutput {
	artifactId?: string;
	url?: string;
	type?: string;
	expireAt?: string;
	[key: string]: unknown;
}

export interface HiApiTaskData {
	taskId?: string;
	model?: string;
	status?: string;
	output?: HiApiTaskOutput[];
	error?: { code?: string; message?: string };
	[key: string]: unknown;
}

export interface HiApiApiError {
	code?: string | number;
	message?: string;
	error_code?: string;
	[key: string]: unknown;
}

export const TASK_STATUSES = ['queued', 'handling', 'archiving', 'success', 'fail'] as const;
