import {
	BlueLinky,
	EuropeanAuth,
	EuropeanAuthenticationError,
	hasEuropeanServiceError,
	isSessionFresh,
} from '../../../vendor/bluelinky';
import type { EuropeanConnection } from '../../../vendor/bluelinky';
import type { IExecuteFunctions, INodeCredentialsDetails } from 'n8n-workflow';
import { europeanAccount, readSession } from '../../Credentials/europe';

export type BlueLinkyClient = InstanceType<typeof BlueLinky>;

// Only pending reads are shared. n8n owns the durable cache. Read credentials
// inside the critical section so a later execution sees the rotated grant.
const opening = new Map<string, Promise<EuropeanConnection>>();

async function loadConnection(
	context: IExecuteFunctions,
	credential: INodeCredentialsDetails & { id: string },
): Promise<EuropeanConnection> {
	const data = { ...(await context.getCredentials('blueLinkyApi')) };
	const auth = new EuropeanAuth(europeanAccount(data));
	auth.validate();
	const cached = readSession(auth, data);
	// n8n calls preAuthentication when the expirable property is empty or
	// the service returns 401. Keep the token set available for renewal.
	data.euSessionExpiry = cached && isSessionFresh(cached) ? String(cached.tokenExpiresAt) : '';

	let response;
	try {
		response = await context.helpers.httpRequestWithAuthentication.call(
			context,
			'blueLinkyApi',
			{ method: 'GET', url: auth.vehiclesUrl },
			{ credentialsDecrypted: { ...credential, type: 'blueLinkyApi', data } },
		);
	} catch (error) {
		// n8n can wrap a failed preAuthentication in a NodeApiError. Discard
		// HTTP request details, which may contain the authorization header.
		const message = EuropeanAuthenticationError.safeMessage(error);
		if (message) throw new Error(message);
		const status = error instanceof Error && 'httpCode' in error ? Number(error.httpCode) : undefined;
		throw new EuropeanAuthenticationError('vehicles', status);
	}
	const session = readSession(auth, data);
	if (!session || hasEuropeanServiceError(response) || !Array.isArray(response?.resMsg?.vehicles)) {
		throw new EuropeanAuthenticationError('vehicles');
	}
	return { session, vehicles: response.resMsg.vehicles };
}

function openConnection(context: IExecuteFunctions): Promise<EuropeanConnection> {
	const credential = context.getNode().credentials?.blueLinkyApi;
	if (!credential?.id) {
		throw new Error('Save the BlueLinky credential before using it.');
	}
	const { id, name } = credential;
	const current = opening.get(id);
	if (current) return current;
	const pending = loadConnection(context, { id, name }).finally(() => opening.delete(id));
	opening.set(id, pending);
	return pending;
}

export async function initClient(context: IExecuteFunctions): Promise<BlueLinkyClient> {
	const data = await context.getCredentials('blueLinkyApi');
	const { region, username, password, brand, pin } = data;
	if (region !== 'EU' && region !== 'US' && region !== 'CA') throw new Error('Unsupported vehicle region.');
	if (brand !== 'hyundai' && brand !== 'kia') throw new Error('Unsupported vehicle brand.');
	if (typeof username !== 'string' || !username.trim() || typeof password !== 'string' || !password) {
		throw new Error('Missing BlueLinky credentials.');
	}
	const config =
		region === 'EU'
			? ({
					...europeanAccount(data),
					region,
					sessionProvider: () => openConnection(context),
			  } as const)
			: ({
					brand,
					username,
					password,
					pin: typeof pin === 'string' && pin ? pin : undefined,
					region,
			  } as const);
	const client = new BlueLinky({ ...config, autoLogin: false });
	await client.login();
	return client;
}
