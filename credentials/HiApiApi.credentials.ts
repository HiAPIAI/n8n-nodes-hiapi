import type { ICredentialTestRequest, ICredentialType, INodeProperties } from 'n8n-workflow';

export class HiApiApi implements ICredentialType {
	name = 'hiApiApi';

	displayName = 'HiAPI API';

	documentationUrl = 'https://hiapi.ai/en/docs/api-references';

	icon = { light: 'file:hiapi.svg', dark: 'file:hiapi.dark.svg' } as const;

	properties: INodeProperties[] = [
		{
			displayName: 'API Key',
			name: 'apiKey',
			type: 'string',
			typeOptions: { password: true },
			default: '',
			required: true,
			description:
				'Your HiAPI API key. Create one in the HiAPI dashboard and keep it secret.',
		},
		{
			displayName: 'Base URL',
			name: 'baseUrl',
			type: 'string',
			default: 'https://api.hiapi.sh',
			description: 'Only change this when you call HiAPI through a proxy or gateway',
		},
	];

	authenticate = {
		type: 'generic' as const,
		properties: {
			headers: {
				Authorization: '=Bearer {{$credentials.apiKey}}',
			},
		},
	};

	test: ICredentialTestRequest = {
		request: {
			// Same fallback and trailing-slash handling as the node itself.
			baseURL:
				'={{ (($credentials.baseUrl || "").trim() || "https://api.hiapi.sh").replace(/\\/+$/, "") }}',
			url: '/v1/account/balance',
			method: 'GET',
		},
	};
}
