import { EuropeanAuth, EuropeanAuthenticationError } from '../../vendor/bluelinky';
import type {
	ICredentialDataDecryptedObject,
	ICredentialType,
	IHttpRequestOptions,
	INodeProperties,
} from 'n8n-workflow';
import { europeanAccount, readSession } from './europe';

export class BlueLinkyApi implements ICredentialType {
	name = 'blueLinkyApi';
	displayName = 'BlueLinky API';
	restrictToSupportedNodes = true as const;
	documentationUrl = 'https://github.com/gerwim/n8n-bluelinky#credentials';
	properties: INodeProperties[] = [
		{
			displayName: 'Username (Email)',
			name: 'username',
			type: 'string',
			default: '',
			required: true,
		},
		{
			displayName: 'Region',
			name: 'region',
			type: 'options',
			default: 'EU',
			required: true,
			options: [
				{ name: 'EU', value: 'EU' },
				{ name: 'US', value: 'US' },
				{ name: 'CA', value: 'CA' },
			],
			description: 'Select the region of your BlueLink account',
		},
		{
			displayName: 'EU Authentication',
			name: 'euAuthMode',
			type: 'options',
			displayOptions: { show: { region: ['EU'] } },
			options: [
				{ name: 'Account Password', value: 'password' },
				{ name: 'Refresh Token (Legacy)', value: 'refreshToken' },
			],
			// Old credentials only have "password", which contains a legacy token.
			default: 'refreshToken',
			description: 'Select Account Password to sign in with your email, password and vehicle PIN',
		},
		{
			displayName: 'Password or Refresh Token',
			name: 'password',
			type: 'string',
			typeOptions: { password: true },
			default: '',
			required: true,
			description: 'Use your account password unless you selected the legacy EU refresh token method',
		},
		{
			displayName: 'Brand',
			name: 'brand',
			type: 'options',
			default: 'hyundai',
			required: true,
			options: [
				{ name: 'Hyundai', value: 'hyundai' },
				{ name: 'Kia', value: 'kia' },
			],
		},
		{
			displayName: 'Language',
			name: 'language',
			type: 'string',
			default: 'en',
			description: 'Language used for API requests (e.g., en, de, fr)',
		},
		{
			displayName: 'PIN',
			name: 'pin',
			type: 'string',
			typeOptions: { password: true },
			default: '',
			description:
				'Four-digit vehicle PIN, including any leading zero. Required for EU account password login and some vehicle actions.',
		},
		{
			displayName: 'EU Session',
			name: 'euSession',
			type: 'hidden',
			typeOptions: { password: true },
			default: '',
		},
		{
			displayName: 'EU Session Expiry',
			name: 'euSessionExpiry',
			type: 'hidden',
			typeOptions: { expirable: true },
			default: '',
		},
	];

	// n8n persists the result in its encrypted credential before sending the
	// vehicle-list request. A later PIN or workflow failure cannot lose a rotation.
	async preAuthentication(credentials: ICredentialDataDecryptedObject) {
		const auth = new EuropeanAuth(europeanAccount(credentials));
		const session = await auth.renew(readSession(auth, credentials));
		return {
			euSession: JSON.stringify(session),
			euSessionExpiry: session.accessToken ? String(session.tokenExpiresAt) : '',
		};
	}

	async authenticate(
		credentials: ICredentialDataDecryptedObject,
		request: IHttpRequestOptions,
	): Promise<IHttpRequestOptions> {
		const auth = new EuropeanAuth(europeanAccount(credentials));
		const session = readSession(auth, credentials);
		if (!session || request.method !== 'GET' || request.url !== auth.vehiclesUrl) {
			throw new EuropeanAuthenticationError('session');
		}
		if (!session.accessToken) throw new EuropeanAuthenticationError('exchange');
		// Never attach a bearer token to a caller-supplied host, proxy or redirect.
		return {
			method: 'GET',
			url: auth.vehiclesUrl,
			headers: auth.headers(session),
			disableFollowRedirect: true,
			timeout: 15000,
			json: true,
			abortSignal: request.abortSignal,
			allowedDomains: request.allowedDomains,
		};
	}
}
