import type { EULanguages, EuropeanAccount, EuropeanAuth, EuropeanSession } from '../../vendor/bluelinky';
import type { ICredentialDataDecryptedObject } from 'n8n-workflow';

export function europeanAccount(data: ICredentialDataDecryptedObject): EuropeanAccount {
	const { region, username, password, pin, brand, euAuthMode = 'refreshToken' } = data;
	if (
		region !== 'EU' ||
		(brand !== 'hyundai' && brand !== 'kia') ||
		(euAuthMode !== 'refreshToken' && euAuthMode !== 'password')
	) {
		throw new Error('Check the EU region, brand and authentication method.');
	}
	return {
		brand,
		authMode: euAuthMode,
		language: (data.language || 'en') as EULanguages,
		username: typeof username === 'string' ? username.trim() : undefined,
		password: typeof password === 'string' ? password : undefined,
		pin: typeof pin === 'string' ? pin : undefined,
	};
}

export function readSession(
	auth: EuropeanAuth,
	data: ICredentialDataDecryptedObject,
): EuropeanSession | undefined {
	if (typeof data.euSession !== 'string' || !data.euSession) return;
	try {
		return auth.restore(JSON.parse(data.euSession));
	} catch {
		// Incomplete or old credentials can be replaced by a fresh sign-in.
		return undefined;
	}
}
