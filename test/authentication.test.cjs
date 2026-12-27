const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { generateKeyPairSync, randomBytes } = require('node:crypto');
const { resolve } = require('node:path');
const nock = require('nock');

nock.disableNetConnect();
process.env.NO_PROXY = '*';
process.env.no_proxy = '*';
process.env.LOG_LEVEL = 'none';

const {
	getRequestHelperFunctions,
} = require('n8n-core/dist/execution-engine/node-execution-context/utils/request-helper-functions');
const { Cipher, PackageDirectoryLoader } = require('n8n-core');
const { NodeHelpers, checkNodesApiVersion } = require('n8n-workflow');

const cipher = new Cipher({ encryptionKey: randomBytes(32).toString('hex') });
const loader = new PackageDirectoryLoader(resolve(__dirname, '..'));
let credential, expirable, nodeType;
before(async () => {
	assert.equal(checkNodesApiVersion(loader.packageJson).compatible, true);
	await loader.loadAll();
	nodeType = loader.getNode('blueLinky').type;
	credential = loader.getCredential('blueLinkyApi').type;
	assert.equal(credential.restrictToSupportedNodes, true);
	assert.deepEqual(credential.supportedNodes, [nodeType.description.name]);
	expirable = credential.properties.find((p) => p.type === 'hidden' && p.typeOptions?.expirable);
	assert.ok(expirable);
});
const owner = {
	region: 'EU',
	brand: 'hyundai',
	username: 'owner@example.test',
	password: 'account password!',
	pin: '0123',
	euAuthMode: 'password',
};
const vehicle = { nickname: 'Car', vehicleName: 'Model', vehicleId: 'v1', regDate: '2025' };
function endpoints(brand) {
	return {
		api: `https://prd.eu-ccapi.${brand}.com:8080`,
		identity: `https://idpconnect-eu.${brand}.com`,
		cci: `https://cci-api-eu.${brand}.com`,
	};
}
const { api, identity, cci } = endpoints(owner.brand);
const listPath = '/api/v1/spa/vehicles';
const cachedStatusPath = `${listPath}/v1/ccs2/carstatus/latest`;
const pinPath = '/api/v1/user/pin?token=';
const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });

// A rejected unexpected request may be caught inside the provider. Count it
// separately so a hidden password retry or redirect still fails the test.
let unmatched = 0;
const unexpectedRequest = () => {
	unmatched++;
};
nock.emitter.on('no match', unexpectedRequest);
afterEach(() => {
	const pending = nock.pendingMocks();
	nock.cleanAll();
	const unexpected = unmatched;
	unmatched = 0;
	assert.deepEqual(pending, []);
	assert.equal(unexpected, 0, 'Unexpected manufacturer requests');
});
after(() => {
	nock.emitter.off('no match', unexpectedRequest);
	nock.enableNetConnect();
});

// Exercise n8n-core's authenticated request, 401 handling, credential defaults
// and encryption. Stand in for the CLI's persistence hook and database.
function store(initial, id = 'credential') {
	let encrypted = typeof initial === 'string' ? initial : cipher.encryptWithInstanceKey(initial);
	const read = () => JSON.parse(cipher.decryptWithInstanceKey(encrypted));
	const update = (changes) => {
		encrypted = cipher.encryptWithInstanceKey({ ...read(), ...changes });
	};
	let writes = 0;
	const node = {
		name: 'BlueLinky',
		type: 'n8n-nodes-bluelinky.blueLinky',
		parameters: {},
		credentials: { blueLinkyApi: { id, name: 'Owner' } },
	};
	const credentialsHelper = {
		getParentTypes: () => [],
		async preAuthentication(helpers, data, type, currentNode, expired) {
			assert.equal(type, credential.name);
			if (data[expirable.name] !== '' && !expired) return;
			const changes = await credential.preAuthentication.call(helpers, data);
			if (changes[expirable.name] === undefined || !currentNode.credentials[type]?.id) return;
			update(changes);
			writes++;
			return changes;
		},
		authenticate: (data, type, request) => credential.authenticate(data, request),
	};
	return {
		get data() {
			return read();
		},
		get encrypted() {
			return encrypted;
		},
		update,
		get session() {
			return JSON.parse(read().euSession);
		},
		get writes() {
			return writes;
		},
		run(operation = 'listVehicles', parameters = {}) {
			const context = {
				getNode: () => node,
				getCredentials: async () => NodeHelpers.getNodeParameters(credential.properties, read(), true, false),
				getNodeParameter: (key, index, fallback) =>
					key === 'operation' ? operation : parameters[key] ?? fallback,
				helpers: getRequestHelperFunctions({}, node, { credentialsHelper }),
			};
			return nodeType.execute.call(context);
		},
	};
}

function register(host = api) {
	nock(host)
		.post('/api/v1/spa/notifications/register')
		.reply(200, { resMsg: { deviceId: 'vehicle-device' } });
}

function signIn({ status = 302, host = identity, location = '/callback?code=example' } = {}) {
	nock(host)
		.get('/auth/api/v2/user/oauth2/authorize')
		.query(true)
		.reply(200, '', { 'set-cookie': 'session=example; Path=/; Secure' })
		.get('/auth/api/v1/accounts/certs')
		.reply(200, { retValue: { kid: 'sample', ...publicKey.export({ format: 'jwk' }) } })
		.post(
			'/auth/account/signin',
			(body) =>
				body.username === owner.username &&
				/^[0-9a-f]{512}$/i.test(body.password) &&
				body.encryptedPassword === 'true' &&
				!('pin' in body),
		)
		.reply(status, status === 302 ? '' : 'secret diagnostics', { location });
}

function login({ brand = owner.brand, session, index = 1, location } = {}) {
	const service = endpoints(brand);
	if (!session) register(service.api);
	signIn({ host: service.identity, location });
	const tokenRequest = nock(service.cci);
	if (session) tokenRequest.matchHeader('client-device-id', session.cci.deviceId);
	tokenRequest.post('/auth/v1/token').query({ code: 'example' }).reply(200, tokens(index));
	exchange(index, 200, service.cci);
}

function tokens(index) {
	return {
		accessToken: `account-${index}`,
		refreshToken: `refresh-${index}`,
		exchangeableAccessToken: `exchange-${index}`,
		exchangeableRefreshToken: `exchange-refresh-${index}`,
		nonCcsToken: `other-${index}`,
		nonCcsRefreshToken: `other-refresh-${index}`,
		idToken: `id-${index}`,
	};
}

function exchange(index, status = 200, host = cci) {
	nock(host)
		.post('/auth/v1/token-exchange')
		.query({ serviceType: 'CCS' })
		.reply(
			status,
			status === 200
				? { accessToken: `vehicle-${index}`, expiresTime: Math.floor(Date.now() / 1000) + 3600 }
				: { message: 'secret diagnostics' },
		);
}

function rotate(session, index, status = 200, exchangeStatus = 200) {
	nock(cci)
		.matchHeader('client-device-id', session.cci.deviceId)
		.post('/auth/v2/token-refresh', tokens(index - 1))
		.reply(status, status === 200 ? tokens(index) : { message: 'secret diagnostics' });
	if (status === 200) exchange(index, exchangeStatus);
}

function list(index, status = 200, vehicles = [vehicle]) {
	nock(api)
		.matchHeader('authorization', `Bearer vehicle-${index}`)
		.matchHeader('ccsp-device-id', 'vehicle-device')
		.get(listPath)
		.reply(status, status === 200 ? { resMsg: { vehicles } } : { message: 'secret diagnostics' });
}

function profile(index, flag, option) {
	const request = nock(api).matchHeader('authorization', `Bearer vehicle-${index}`);
	if (flag !== undefined) request.matchHeader('ccuccs2protocolsupport', String(flag));
	request
		.get(`${listPath}/v1/profile`)
		.reply(200, { resMsg: { vinInfo: [{ basic: { vin: 'TESTVIN', modelYear: '2025' }, option }] } });
}

async function connected() {
	const db = store(owner);
	login();
	list(1);
	profile(1);
	assert.deepEqual(await db.run(), [[{ json: { id: 'v1', nickname: 'Car', vin: 'TESTVIN' } }]]);
	return db;
}

test('stores a renewable session and reuses it across separate node executions', async () => {
	const db = await connected();
	assert.equal(db.writes, 1);
	assert.equal(db.data.password, owner.password);
	assert.equal(db.data.pin, '0123');
	assert.equal(db.session.refreshToken, 'refresh-1');
	assert.equal(db.session.cci.nonCcsRefreshToken, 'other-refresh-1');
	assert.equal(db.session.deviceId, 'vehicle-device');
	assert.ok(db.session.cci.deviceId);
	assert.equal(db.data[expirable.name], String(db.session.tokenExpiresAt));
	assert.equal(credential.properties.find((p) => p.name === 'euSession').typeOptions.password, true);
	assert.doesNotMatch(db.data.euSession, /"pin"|password|controlToken|owner@example/);

	assert.doesNotMatch(db.encrypted, /account password!|owner@example|vehicle-1|refresh-1/);
	const restarted = store(db.encrypted);
	list(1);
	profile(1);
	nock(api)
		.matchHeader('authorization', 'Bearer vehicle-1')
		.matchHeader('ccuccs2protocolsupport', '0')
		.get(cachedStatusPath)
		.reply(200, { resMsg: { state: { Vehicle: { Drivetrain: { Odometer: 42 } } } } });
	assert.deepEqual(await restarted.run('getOdometer', { vin: 'testvin' }), [
		[{ json: { value: 42, unit: 1 } }],
	]);
	assert.equal(restarted.writes, 0);
});

test('signs into Kia with its own account and vehicle endpoints', async () => {
	const db = store({ ...owner, brand: 'kia' });
	login({ brand: 'kia' });
	nock(endpoints('kia').api)
		.matchHeader('authorization', 'Bearer vehicle-1')
		.get(listPath)
		.reply(200, { resMsg: { vehicles: [] } });
	assert.deepEqual(await db.run(), [[]]);
	assert.equal(db.writes, 1);
	assert.equal(db.session.refreshToken, 'refresh-1');
});

test('rotates on expiry and HTTP 401, preserving the replacement even when the PIN fails', async () => {
	const db = await connected();
	const first = db.session;
	db.update({ euSession: JSON.stringify({ ...first, tokenExpiresAt: 0 }) });
	rotate(first, 2);
	list(2, 200, []);
	await db.run();
	assert.equal(db.session.refreshToken, 'refresh-2');
	assert.equal(db.session.cci.deviceId, first.cci.deviceId);

	list(2, 401);
	rotate(db.session, 3);
	list(3);
	profile(3);
	nock(api)
		.matchHeader('authorization', 'Bearer vehicle-3')
		.put(pinPath, { deviceId: 'vehicle-device', pin: '0123' })
		.reply(403, { message: 'secret diagnostics 0123' });
	await assert.rejects(db.run('lock'), (error) => {
		assert.match(error.message, /PIN verification failed.*HTTP 403/);
		assert.doesNotMatch(JSON.stringify(error), /secret diagnostics|0123|vehicle-3|refresh-3/);
		return true;
	});
	assert.equal(db.writes, 3);
	assert.equal(db.data.password, owner.password);
	assert.equal(db.session.refreshToken, 'refresh-3');
	assert.equal(db.session.cci.exchangeableRefreshToken, 'exchange-refresh-3');

	list(3);
	profile(3);
	nock(api)
		.matchHeader('authorization', 'Bearer vehicle-3')
		.put(pinPath, { deviceId: 'vehicle-device', pin: '0123' })
		.reply(200, { controlToken: 'control-secret', expiresTime: 600 });
	nock(api)
		.matchHeader('authorization', 'Bearer control-secret')
		.post('/api/v2/spa/vehicles/v1/control/door', { action: 'close', deviceId: 'vehicle-device' })
		.reply(200, { retCode: 'S', msgId: 'confirmation' });
	assert.deepEqual(await db.run('lock'), [[{ json: { message: 'Lock request accepted' } }]]);
	assert.equal(db.writes, 3);
	assert.doesNotMatch(db.data.euSession, /control-secret|controlToken/);
});

test('shares only pending renewals of the same credential, then releases the lock', async () => {
	const db = await connected();
	db.update({ euSession: JSON.stringify({ ...db.session, tokenExpiresAt: 0 }) });
	rotate(db.session, 2);
	list(2, 200, []);
	assert.deepEqual(await Promise.all([db.run(), db.run()]), [[[]], [[]]]);
	assert.equal(db.writes, 2);
	list(2, 200, []);
	await db.run();
	assert.equal(db.writes, 2);
});

test('shares the first login, releases a failed login and never caches control rights', async () => {
	const db = store(owner);
	register();
	signIn({ status: 503 });
	const failed = await Promise.allSettled([db.run(), db.run()]);
	for (const result of failed) {
		assert.equal(result.status, 'rejected');
		assert.match(result.reason.message, /HTTP 503/);
	}
	assert.equal(db.writes, 0);
	login();
	list(1, 200, []);
	assert.deepEqual(await Promise.all([db.run(), db.run()]), [[[]], [[]]]);
	assert.equal(db.writes, 1);
	assert.doesNotMatch(db.data.euSession, /controlToken|"pin"/);
});

test('keeps PIN protection when discovery omits the protocol and never replays a rejected command', async () => {
	const db = await connected();
	list(1);
	profile(1);
	nock(api)
		.matchHeader('authorization', 'Bearer vehicle-1')
		.put(pinPath, { deviceId: 'vehicle-device', pin: owner.pin })
		.reply(200, { controlToken: 'temporary-control', expiresTime: 300 });
	nock(api)
		.matchHeader('authorization', 'Bearer temporary-control')
		.post('/api/v2/spa/vehicles/v1/control/temperature', {
			action: 'start',
			hvacType: 0,
			tempCode: '11H',
			unit: 'C',
			options: { defrost: true, heating1: 0, igniOnDuration: 10 },
		})
		.reply(401, { message: 'secret diagnostics temporary-control' });
	await assert.rejects(
		db.run('startEngine', { startOptions: { heatingTemp: 22.5, defrost: true } }),
		(error) => {
			assert.match(error.message, /HTTP 401/);
			assert.doesNotMatch(JSON.stringify(error), /temporary-control|secret diagnostics|vehicle-1|refresh-1/);
			return true;
		},
	);
	assert.equal(db.writes, 1);
	assert.doesNotMatch(db.data.euSession, /temporary-control|controlToken/);
});

test('uses the selected vehicle protocol and verifies the PIN for each new command execution', async () => {
	const db = await connected();
	const ccs2 = { ...vehicle, ccuCCS2ProtocolSupport: 1 };
	const command = (endpoint, payload, response = { retCode: 'S', msgId: 'confirmation' }) => {
		list(1, 200, [ccs2]);
		profile(1, 1);
		nock(api)
			.matchHeader('authorization', 'Bearer vehicle-1')
			.put(pinPath, { deviceId: 'vehicle-device', pin: owner.pin })
			.reply(200, { controlToken: 'command-token', expiresTime: 300 });
		nock(api)
			.matchHeader('authorization', 'Bearer command-token')
			.matchHeader('authorizationccsp', 'Bearer command-token')
			.matchHeader('ccuccs2protocolsupport', '1')
			.post(`/api/v2/spa/vehicles/v1/ccs2/control/${endpoint}`, payload)
			.reply(200, response);
	};
	command('door', { command: 'open' });
	assert.deepEqual(await db.run('unlock'), [[{ json: { message: 'Unlock request accepted' } }]]);
	command('temperature', {
		command: 'start',
		ignitionDuration: 5,
		hvacTempType: 1,
		hvacTemp: 21.5,
		tempUnit: 'C',
		windshieldFrontDefogState: false,
		sideRearMirrorHeating: 0,
	});
	const result = await db.run('startEngine', { startOptions: { heatingTemp: 21.5, igniOnDuration: 5 } });
	assert.equal(result[0][0].json.msgId, 'confirmation');
	command(
		'temperature',
		{ command: 'stop' },
		{
			retCode: 'S',
			resCode: '0000',
			msgId: 'confirmation',
			resMsg: { pin: owner.pin, controlToken: 'command-token' },
			debug: 'secret diagnostics',
		},
	);
	assert.deepEqual(await db.run('stopEngine'), [
		[{ json: { retCode: 'S', resCode: '0000', msgId: 'confirmation' } }],
	]);
	command('door', { command: 'close' }, { retCode: 'F', resMsg: 'secret diagnostics' });
	await assert.rejects(db.run('lock'), /EuropeVehicle.lock failed\.$/);
	command('temperature', { command: 'stop' }, JSON.stringify('secret diagnostics command-token'));
	await assert.rejects(db.run('stopEngine'), /EuropeVehicle.stop failed: command outcome unknown/);
	assert.equal(db.writes, 1);
	assert.doesNotMatch(db.data.euSession, /command-token/);
});

test('reads CCS2 status and location without a PIN or temporary control token', async () => {
	const db = await connected();
	db.update({ language: 'nl' });
	function read(path, resMsg) {
		list(1, 200, [{ ...vehicle, ccuCCS2ProtocolSupport: 1 }]);
		profile(1);
		nock(api)
			.matchHeader('authorization', 'Bearer vehicle-1')
			.matchHeader('ccuccs2protocolsupport', '1')
			.matchHeader('accept-language', 'nl')
			.get(`${listPath}/v1/${path}`)
			.reply(200, { resMsg });
	}
	read('ccs2/carstatus/latest', {
		state: { Vehicle: { Green: { BatteryManagement: { BatteryRemain: { Ratio: 72 } } } } },
	});
	const status = await db.run('getStatus');
	assert.equal(status[0][0].json.engine.batteryChargeHV, 72);
	assert.equal(status[0][0].json.chassis.locked, null);
	read('location', { gpsDetail: { coord: { lat: 51, lon: 5 } } });
	const location = await db.run('getLocation');
	assert.equal(location[0][0].json.latitude, 51);
	assert.equal(db.writes, 1);
});

test('selects v1 for explicitly legacy controls with the vehicle access token and duration', async () => {
	const db = await connected();
	const saved = db.encrypted;
	for (const [op, endpoint, payload] of [
		['lock', 'door', { action: 'close', deviceId: 'vehicle-device' }],
		['unlock', 'door', { action: 'open', deviceId: 'vehicle-device' }],
		[
			'startEngine',
			'temperature',
			{
				action: 'start',
				hvacType: 0,
				tempCode: '10H',
				unit: 'C',
				options: { defrost: false, heating1: 0, igniOnDuration: 6 },
			},
		],
		[
			'stopEngine',
			'temperature',
			{
				action: 'stop',
				hvacType: 0,
				tempCode: '10H',
				unit: 'C',
				options: { defrost: true, heating1: 1 },
			},
		],
	]) {
		list(1, 200, [{ ...vehicle, ccuCCS2ProtocolSupport: 0 }]);
		profile(1, 0);
		nock(api, { badheaders: ['authorizationccsp'] })
			.matchHeader('authorization', 'Bearer vehicle-1')
			.matchHeader('ccuccs2protocolsupport', '0')
			.post(`${listPath}/v1/control/${endpoint}`, payload)
			.reply(200, { retCode: 'S', resCode: '0000', msgId: 'accepted', resMsg: { pin: owner.pin } });
		const result = await db.run(op, { startOptions: { igniOnDuration: 6 } });
		const output = result[0][0].json;
		if (endpoint === 'door') assert.match(output.message, /request accepted/);
		else assert.deepEqual(output, { retCode: 'S', resCode: '0000', msgId: 'accepted' });
	}
	assert.equal(db.encrypted, saved);
});

for (const flag of [0, 1]) {
	test(`never confirms or replays an unacknowledged or denied EU command (protocol ${flag})`, async () => {
		const db = await connected();
		const saved = db.encrypted;
		const prefix = flag ? '/api/v2/spa/vehicles/v1/ccs2' : `${listPath}/v1`;
		for (const op of ['lock', 'unlock', 'startEngine', 'stopEngine']) {
			for (const status of [200, 204, 403]) {
				list(1, 200, [{ ...vehicle, ccuCCS2ProtocolSupport: flag }]);
				profile(1, flag);
				if (flag) {
					nock(api)
						.put(pinPath, { deviceId: 'vehicle-device', pin: owner.pin })
						.reply(200, { controlToken: 'temporary-control', expiresTime: 300 });
				}
				nock(api)
					.matchHeader('authorization', flag ? 'Bearer temporary-control' : 'Bearer vehicle-1')
					.matchHeader('ccuccs2protocolsupport', String(flag))
					.post(`${prefix}/control/${op.endsWith('Engine') ? 'temperature' : 'door'}`)
					.reply(status, status === 204 ? '' : status === 200 ? {} : { message: 'private diagnostics' });
				await assert.rejects(db.run(op), (error) => {
					if (status !== 403) assert.match(error.message, /outcome.*unknown/i);
					if (status !== 200) assert.ok(error.message.includes(`HTTP ${status}`));
					assert.doesNotMatch(
						error.message + JSON.stringify(error),
						/private diagnostics|temporary-control|vehicle-1|0123|TESTVIN|https:/,
					);
					return true;
				});
			}
		}
		assert.equal(db.encrypted, saved);
	});

	test(`reads the EU snapshot by default and preserves 403s without a second read (protocol ${flag})`, async () => {
		const db = await connected();
		const saved = db.encrypted;
		const read = (status, resMsg) => {
			list(1, 200, [{ ...vehicle, ccuCCS2ProtocolSupport: flag }]);
			profile(1, flag);
			nock(api)
				.matchHeader('authorization', 'Bearer vehicle-1')
				.matchHeader('ccuccs2protocolsupport', String(flag))
				.get(cachedStatusPath)
				.reply(status, { resMsg });
			return db.run('getStatus');
		};
		const data = await read(200, {
			state: {
				Vehicle: {
					Cabin: {
						Door: { Row1: { Driver: { Lock: 0 }, Passenger: { Lock: 0 } }, Row2: { Left: { Lock: 0 } } },
					},
					Green: { ChargingInformation: { Charging: { State: 1 } } },
				},
			},
		});
		assert.equal(data[0][0].json.chassis.locked, null);
		assert.equal(data[0][0].json.engine.charging, true);
		assert.deepEqual(await read(200, { state: {} }), [[{ json: { message: 'No status returned' } }]]);
		await assert.rejects(read(403, 'private diagnostics'), /EuropeVehicle.status failed \(HTTP 403\)/);
		assert.equal(db.encrypted, saved);
	});

	test(`refuses unsupported EU climate settings before authorizing a command (protocol ${flag})`, async () => {
		const db = await connected();
		for (const [startOptions, option, error] of [
			[{ airCtrl: false }, {}, /Air Control/],
			[{ igniOnDuration: 5 }, { clmtCtrlOption: '0' }, /duration/i],
		]) {
			list(1, 200, [{ ...vehicle, ccuCCS2ProtocolSupport: flag }]);
			profile(1, flag, option);
			await assert.rejects(db.run('startEngine', { startOptions }), error);
		}
	});

	test(`omits the default duration on fixed-duration models (protocol ${flag})`, async () => {
		const db = await connected();
		list(1, 200, [{ ...vehicle, ccuCCS2ProtocolSupport: flag }]);
		profile(1, flag, { clmtCtrlOption: 0 });
		if (flag) {
			nock(api)
				.put(pinPath, { deviceId: 'vehicle-device', pin: owner.pin })
				.reply(200, { controlToken: 'temporary-control', expiresTime: 300 });
		}
		const prefix = flag ? '/api/v2/spa/vehicles/v1/ccs2' : `${listPath}/v1`;
		nock(api)
			.matchHeader('authorization', flag ? 'Bearer temporary-control' : 'Bearer vehicle-1')
			.post(`${prefix}/control/temperature`, (body) =>
				flag ? !('ignitionDuration' in body) : !('igniOnDuration' in body.options),
			)
			.reply(200, { retCode: 'S', msgId: 'fixed' });
		assert.deepEqual(await db.run('startEngine'), [[{ json: { retCode: 'S', msgId: 'fixed' } }]]);
	});
}

test('uses the selected VIN and its own protocol on a mixed EU account', async () => {
	const db = await connected();
	const saved = db.encrypted;
	const discover = () => {
		list(1, 200, [
			{ ...vehicle, ccuCCS2ProtocolSupport: '0' },
			{ ...vehicle, vehicleId: 'v2', ccuCCS2ProtocolSupport: '1' },
		]);
		profile(1, 0);
		nock(api)
			.matchHeader('ccuccs2protocolsupport', '1')
			.get(`${listPath}/v2/profile`)
			.reply(200, { resMsg: { vinInfo: [{ basic: { vin: 'SECONDVIN', modelYear: '2025' } }] } });
	};
	discover();
	nock(api)
		.put(pinPath, { deviceId: 'vehicle-device', pin: owner.pin })
		.reply(200, { controlToken: 'temporary-control', expiresTime: 300 });
	nock(api)
		.matchHeader('authorization', 'Bearer temporary-control')
		.matchHeader('ccuccs2protocolsupport', '1')
		.post('/api/v2/spa/vehicles/v2/ccs2/control/door', { command: 'close' })
		.reply(200, { retCode: 'S', msgId: 'second' });
	assert.deepEqual(await db.run('lock', { vin: 'SECONDVIN', vehicleIndex: 0 }), [
		[{ json: { message: 'Lock request accepted' } }],
	]);
	discover();
	nock(api)
		.matchHeader('authorization', 'Bearer vehicle-1')
		.matchHeader('ccuccs2protocolsupport', '0')
		.post(`${listPath}/v1/control/door`, { action: 'close', deviceId: 'vehicle-device' })
		.reply(200, { resCode: '0000', msgId: 'first' });
	assert.deepEqual(await db.run('lock', { vin: 'TESTVIN', vehicleIndex: 1 }), [
		[{ json: { message: 'Lock request accepted' } }],
	]);
	assert.equal(db.encrypted, saved);
});

test('only wakes the car on explicit EU refresh and preserves a sparse legacy response', async () => {
	const db = await connected();
	const option = nodeType.description.properties.find((p) => p.name === 'refresh');
	assert.equal(option.default, false);
	assert.deepEqual(option.displayOptions.show.operation, ['getStatus']);
	list(1, 200, [{ ...vehicle, ccuCCS2ProtocolSupport: 0 }]);
	profile(1, 0);
	nock(api)
		.get(`${listPath}/v1/status`)
		.reply(200, { resMsg: { evStatus: { batteryStatus: 50 } } });
	const result = await db.run('getStatus', { refresh: true });
	assert.equal(result[0][0].json.engine.batteryChargeHV, 50);
	assert.equal(result[0][0].json.chassis.locked, null);
	list(1, 200, [{ ...vehicle, ccuCCS2ProtocolSupport: 1 }]);
	profile(1, 1);
	nock(api).get(`${listPath}/v1/ccs2/carstatus`).reply(403, { message: 'private diagnostics' });
	await assert.rejects(db.run('getStatus', { refresh: true }), /EuropeVehicle.status failed \(HTTP 403\)/);
});

test('reports unavailable EU coordinates instead of an empty speed object', async () => {
	const db = await connected();
	for (const resMsg of [{}, { coord: { lat: 99, lon: 20 } }, { gpsDetail: { coord: { lat: 1 } } }]) {
		list(1);
		profile(1);
		nock(api).get(`${listPath}/v1/location`).reply(200, { resMsg });
		assert.deepEqual(await db.run('getLocation'), [[{ json: { message: 'No location returned' } }]]);
	}
});

test('reads cached EU mileage once with the reported protocol and no PIN', async () => {
	const db = await connected();
	const saved = db.encrypted;
	for (const [flag, value] of [[0, 52521.5], [1, 0]]) {
		list(1, 200, [{ ...vehicle, ccuCCS2ProtocolSupport: flag }]);
		profile(1);
		nock(api)
			.matchHeader('authorization', 'Bearer vehicle-1')
			.matchHeader('ccsp-device-id', 'vehicle-device')
			.matchHeader('ccuccs2protocolsupport', String(flag))
			.get(cachedStatusPath)
			.reply(200, {
				retCode: 'S',
				resCode: '0000',
				resMsg: { state: { Vehicle: { Drivetrain: { Odometer: value }, Location: 'private' } } },
			});
		assert.deepEqual(await db.run('getOdometer'), [[{ json: { value, unit: 1 } }]]);
	}
	assert.equal(db.encrypted, saved);
});

test('preserves the reported unit when the EU service returns a structured odometer', async () => {
	const db = await connected();
	list(1);
	profile(1);
	nock(api).get(cachedStatusPath).reply(200, {
		resMsg: { vehicleStatusInfo: { odometer: { value: 124, unit: 2, extra: 'private' } } },
	});
	assert.deepEqual(await db.run('getOdometer'), [[{ json: { value: 124, unit: 2 } }]]);
});

test('reports an unavailable odometer when the vehicle omits its reading', async () => {
	const db = await connected();
	list(1);
	profile(1);
	nock(api).get(cachedStatusPath).reply(200, { resMsg: { state: { Vehicle: { Drivetrain: {} } } } });
	assert.deepEqual(await db.run('getOdometer'), [[{ json: { message: 'No odometer returned' } }]]);
});

test('a refused odometer read does not trigger a retry, PIN check or new login', async () => {
	const db = await connected();
	const saved = db.encrypted;
	for (const status of [403, 200]) {
		list(1);
		profile(1);
		nock(api)
			.get(cachedStatusPath)
			.reply(status, {
				retCode: 'F',
				message: 'secret diagnostics',
				resMsg: { state: { Vehicle: { Drivetrain: { Odometer: 123 } } } },
			});
		await assert.rejects(db.run('getOdometer'), (error) => {
			assert.match(error.message, status === 403 ? /odometer failed \(HTTP 403\)/ : /odometer failed\.$/);
			assert.doesNotMatch(
				error.message + JSON.stringify(error),
				/secret diagnostics|vehicle-1|TESTVIN|https:/,
			);
			return true;
		});
	}
	assert.equal(db.encrypted, saved);
});

test('rejects failed service results for discovery and location', async () => {
	const db = await connected();
	const saved = db.encrypted;
	nock(api)
		.get(listPath)
		.reply(200, { retCode: 'F', resMsg: { vehicles: [] } });
	await assert.rejects(db.run(), /vehicle list/);
	nock(api)
		.get(listPath)
		.reply(200, { error: 'temporarily_unavailable', resMsg: { vehicles: [] } });
	await assert.rejects(db.run(), /vehicle list/);
	list(1);
	nock(api)
		.get(`${listPath}/v1/profile`)
		.reply(200, { retCode: 'F', resMsg: { vinInfo: [{ basic: { vin: 'STALE' } }] } });
	await assert.rejects(db.run('unlock'), /vehicle list or profile/);
	list(1);
	profile(1);
	nock(api)
		.get(`${listPath}/v1/location`)
		.reply(200, { retCode: 'F', resMsg: 'secret diagnostics' });
	await assert.rejects(db.run('getLocation'), /EuropeVehicle.location failed\.$/);
	assert.equal(db.encrypted, saved);
});

test('rejects invalid vehicle selection and climate options before sending the PIN', async () => {
	const db = await connected();
	for (const [parameters, message] of [
		[{ vin: 'UNKNOWN' }, /Vehicle not found/],
		[{ vehicleIndex: 1 }, /out of bounds/],
		[{ startOptions: { heatingTemp: 31 } }, /16 to 30/],
		[{ startOptions: { heatingTemp: 21.3 } }, /half-degree/],
		[{ startOptions: { igniOnDuration: 0 } }, /whole minutes/],
	]) {
		list(1);
		profile(1);
		await assert.rejects(db.run('startEngine', parameters), message);
	}
	assert.equal(db.writes, 1);
});

test('independent credentials never share the pending result', async () => {
	const one = store({ ...owner, euAuthMode: 'refreshToken', password: 'legacy-a' }, 'a');
	const two = store({ ...owner, euAuthMode: 'refreshToken', password: 'legacy-b' }, 'b');
	for (const suffix of ['a', 'b']) {
		register();
		nock(identity)
			.post('/auth/api/v2/user/oauth2/token', (body) => body.refresh_token === `legacy-${suffix}`)
			.reply(200, { access_token: `vehicle-${suffix}`, expires_in: 3600 });
		list(suffix, 200, []);
	}
	await Promise.all([one.run(), two.run()]);
	assert.equal(one.session.refreshToken, 'legacy-a');
	assert.equal(two.session.refreshToken, 'legacy-b');
});

test('old credentials without a mode still use their legacy refresh token', async () => {
	const { euAuthMode, ...legacy } = owner;
	const db = store({ ...legacy, password: 'legacy+&=', pin: '' });
	register();
	nock(identity)
		.post(
			'/auth/api/v2/user/oauth2/token',
			(body) => body.grant_type === 'refresh_token' && body.refresh_token === 'legacy+&=' && !body.password,
		)
		.reply(200, { access_token: 'vehicle-1', refresh_token: 'replacement', expires_in: 3600 });
	list(1, 200, []);
	await db.run();
	assert.equal(db.data.password, 'legacy+&=');
	assert.equal(db.session.refreshToken, 'replacement');
	assert.equal(db.session.cci, undefined);
	db.update({ euSession: JSON.stringify({ ...db.session, tokenExpiresAt: 0 }) });
	nock(identity)
		.post('/auth/api/v2/user/oauth2/token', (body) => body.refresh_token === 'replacement')
		.reply(200, { access_token: 'vehicle-2', expires_in: 3600 });
	list(2, 200, []);
	await db.run();
	assert.equal(db.session.refreshToken, 'replacement');
});

test('aborts a rejected password without a second password submission or data leakage', async () => {
	const db = store(owner);
	register();
	signIn({ status: 401 });
	await assert.rejects(db.run(), (error) => {
		assert.match(error.message, /sign-in was rejected/);
		assert.doesNotMatch(JSON.stringify(error), /account password!|owner@example|secret diagnostics/);
		return true;
	});
	assert.equal(db.writes, 0);
});

function expectMissingCode(error) {
	assert.match(error.message, /without an authorization code.*account password.*new credential/i);
	assert.doesNotMatch(error.message, /consent|terms|verification|rejected/i);
	assert.doesNotMatch(
		error.message + JSON.stringify(error),
		/secret-|owner@example|account password!|refresh-1|vehicle-1|https:/i,
	);
	return true;
}

test('a terminal EU authorization page does not imply pending terms', async () => {
	const db = store(owner);
	for (const status of [200, 302]) {
		register();
		signIn({ status, location: '' });
		await assert.rejects(db.run(), expectMissingCode);
	}
	for (const path of ['/web/v1/user/authorize', '/web/v1/user/authorization', '/consent']) {
		register();
		signIn({ location: `${api}${path}?state=secret-redirect` });
		nock(api).get(path).query(true).reply(200, '<html>Welcome, secret-body</html>', {
			'Content-Type': 'text/html',
			'Set-Cookie': 'session=secret-cookie; Secure',
		});
		await assert.rejects(db.run(), expectMissingCode);
	}
	assert.equal(db.writes, 0);
});

test('an unfinished sign-in after a rejected refresh preserves the saved credential', async () => {
	const db = await connected();
	const saved = db.encrypted;
	list(1, 401);
	nock(cci).post('/auth/v2/token-refresh', tokens(1)).reply(401, { error: 'invalid_grant' });
	signIn({ location: `${api}/web/v1/user/authorize` });
	nock(api).get('/web/v1/user/authorize').reply(200, '<form><input type="password"></form>');
	await assert.rejects(db.run(), expectMissingCode);
	assert.equal(db.encrypted, saved);
});

test('only explicit OAuth errors prompt for consent or interactive sign-in', async () => {
	const db = store(owner);
	for (const [location, expected] of [
		['/callback?error=consent_required&error_description=secret-description', /requested consent/i],
		['/callback#error=interaction_required&code=secret-code', /interactive sign-in/i],
		['/callback?error=login_required', /interactive sign-in/i],
		['/callback#error=account_selection_required', /interactive sign-in/i],
		['/callback?error=access_denied&error_description=consent_required', /sign-in was rejected/i],
		['/callback?error=temporarily_unavailable', /authentication failed.*try again later/i],
		[
			'/callback#error=secret-unknown&error_description=consent_required',
			/authentication failed.*try again later/i,
		],
	]) {
		register();
		signIn({ location: '/continue' });
		nock(identity).get('/continue').reply(302, '', { location });
		await assert.rejects(db.run(), (error) => {
			assert.match(error.message, expected);
			assert.doesNotMatch(error.message + JSON.stringify(error), /secret-|consent_required|https:/);
			return true;
		});
	}
	assert.equal(db.writes, 0);
});

test('stops an EU redirect loop without assuming consent or resubmitting the password', async () => {
	const db = store(owner);
	register();
	const location = `${api}/web/v1/user/authorize`;
	signIn({ location });
	nock(api).get('/web/v1/user/authorize').times(8).reply(302, '', { location });
	await assert.rejects(db.run(), expectMissingCode);
	assert.equal(db.writes, 0);
});

test('only follows account redirects on the selected brand’s HTTPS origins', async () => {
	const db = store(owner);
	for (const location of [
		'https://example.test/continue',
		'http://idpconnect-eu.hyundai.com/continue',
		'https://oneapp.kia.com/redirect?code=example',
		'//example.test/redirect',
	]) {
		register();
		signIn({ location });
		await assert.rejects(db.run(), /EU authentication failed/);
		assert.equal(db.writes, 0);
	}
	login({ location: `${api}/web/v1/user/authorize` });
	nock(api)
		.get('/web/v1/user/authorize')
		.reply(302, '', { location: '/consent' })
		.get('/consent')
		.reply(302, '', { location: 'https://oneapp.hyundai.com/redirect?code=example' });
	list(1, 200, []);
	await db.run();
	assert.equal(db.writes, 1);
});

test('handles a final OneApp fragment without forwarding codes or errors to another URL', async () => {
	const db = store(owner);
	register();
	signIn({ location: 'https://oneapp.hyundai.com/redirect#error=access_denied&code=example' });
	await assert.rejects(db.run(), /sign-in was rejected/);
	login({ location: 'https://oneapp.hyundai.com/redirect#code=example&state=ccsp' });
	list(1, 200, []);
	await db.run();
	assert.equal(db.writes, 1);
});

test('stops on rate limits and policy refusals without trying another endpoint', async () => {
	const db = store(owner);
	register();
	nock(identity).get('/auth/api/v2/user/oauth2/authorize').query(true).reply(429, 'secret diagnostics');
	await assert.rejects(db.run(), /blocked or rate-limited/);
	assert.equal(db.writes, 0);
	const signedIn = await connected();
	const expired = JSON.stringify({ ...signedIn.session, tokenExpiresAt: 0 });
	signedIn.update({ euSession: expired });
	for (const code of [9037, '9036']) {
		nock(cci).post('/auth/v2/token-refresh', tokens(1)).reply(401, { code });
		await assert.rejects(signedIn.run(), /blocked or rate-limited/);
	}
	nock(cci).post('/auth/v2/token-refresh', tokens(1)).reply(401, { error: 'temporarily_unavailable' });
	await assert.rejects(signedIn.run(), /HTTP 401/);
	assert.equal(signedIn.data.euSession, expired);
	assert.equal(signedIn.writes, 1);
});

test('does not treat incomplete refresh responses or invalid lifetimes as new token sets', async () => {
	const db = await connected();
	const expired = JSON.stringify({ ...db.session, tokenExpiresAt: 0 });
	db.update({ euSession: expired });
	for (const reply of [{}, ...[0, '60s', false, ['100']].map((expiresIn) => ({ ...tokens(2), expiresIn }))]) {
		nock(cci).post('/auth/v2/token-refresh', tokens(1)).reply(200, reply);
		await assert.rejects(db.run(), /incomplete session/);
	}
	assert.equal(db.data.euSession, expired);
	assert.equal(db.writes, 1);
});

test('rejects refused grants even when an HTTP 200 response includes tokens', async () => {
	const db = store(owner);
	register();
	signIn();
	nock(cci)
		.post('/auth/v1/token')
		.query({ code: 'example' })
		.reply(200, {
			...tokens(1),
			retCode: 'F',
			resMsg: 'secret diagnostics',
		});
	await assert.rejects(db.run(), /EU authentication failed/);
	assert.equal(db.writes, 0);

	const signedIn = await connected();
	const expired = JSON.stringify({ ...signedIn.session, tokenExpiresAt: 0 });
	signedIn.update({ euSession: expired });
	nock(cci)
		.post('/auth/v2/token-refresh', tokens(1))
		.reply(200, {
			...tokens(2),
			error: 'temporarily_unavailable',
		});
	await assert.rejects(signedIn.run(), /EU authentication failed/);
	assert.equal(signedIn.data.euSession, expired);

	nock(cci).post('/auth/v2/token-refresh', tokens(1)).reply(200, tokens(2));
	nock(cci).post('/auth/v1/token-exchange').query({ serviceType: 'CCS' }).reply(200, {
		accessToken: 'refused',
		retCode: 'F',
		resMsg: 'secret diagnostics',
	});
	await assert.rejects(signedIn.run(), /did not issue an access token/);
	assert.equal(signedIn.session.refreshToken, 'refresh-2');
	assert.equal(signedIn.session.accessToken, undefined);
	assert.doesNotMatch(signedIn.data.euSession, /refused|secret diagnostics/);
});

test('signs in once with the same devices after explicit refresh rejection', async () => {
	const db = await connected();
	const saved = db.session;
	db.update({ euSession: JSON.stringify({ ...saved, tokenExpiresAt: 0 }) });
	nock(cci).post('/auth/v2/token-refresh', tokens(1)).reply(400, { code: 9034 });
	login({ session: saved, index: 2 });
	list(2, 200, []);
	await db.run();
	assert.equal(db.session.refreshToken, 'refresh-2');
	assert.equal(db.session.cci.deviceId, saved.cci.deviceId);
	assert.equal(db.session.deviceId, saved.deviceId);
	assert.equal(db.writes, 2);
});

test('saves a rotated grant before reporting a failed vehicle exchange, then resumes after restart', async () => {
	const db = await connected();
	db.update({ euSession: JSON.stringify({ ...db.session, tokenExpiresAt: 0 }) });
	rotate(db.session, 2, 200, 503);
	await assert.rejects(db.run('unlock'), (error) => {
		assert.match(error.message, /did not issue an access token/);
		assert.doesNotMatch(JSON.stringify(error), /refresh-2|secret diagnostics|account-2/);
		return true;
	});
	assert.equal(db.writes, 2);
	assert.equal(db.session.accessToken, undefined);
	assert.equal(db.session.refreshToken, 'refresh-2');
	assert.equal(db.data.euSessionExpiry, '');
	const restarted = store(db.encrypted);
	exchange(2);
	list(2, 200, []);
	await restarted.run();
	assert.equal(restarted.writes, 1);
	assert.equal(restarted.session.accessToken, 'Bearer vehicle-2');
	assert.equal(restarted.session.refreshToken, 'refresh-2');
});

test('a transient refresh failure leaves the grant untouched and the next run can retry', async () => {
	const db = await connected();
	const expired = JSON.stringify({ ...db.session, tokenExpiresAt: 0 });
	db.update({ euSession: expired });
	rotate(db.session, 2, 503);
	await assert.rejects(db.run(), /HTTP 503/);
	assert.equal(db.data.euSession, expired);
	assert.equal(db.writes, 1);
	rotate(db.session, 2);
	list(2, 200, []);
	await db.run();
	assert.equal(db.session.refreshToken, 'refresh-2');
});

test('renews once on a list 401 and never returns raw API errors', async () => {
	const db = await connected();
	list(1, 401);
	rotate(db.session, 2);
	list(2, 401);
	await assert.rejects(db.run(), (error) => {
		assert.match(error.message, /vehicle list/);
		assert.doesNotMatch(JSON.stringify(error), /secret diagnostics|vehicle-2|refresh-2/);
		return true;
	});
	assert.equal(db.session.refreshToken, 'refresh-2');
	assert.equal(db.writes, 2);
});

test('invalid cache and account changes cause a fresh sign-in', async () => {
	const db = await connected();
	db.update({ euSession: '{broken' });
	login();
	list(1, 200, []);
	await db.run();
	assert.equal(db.writes, 2);
	db.update({ password: 'changed password' });
	login();
	list(1, 200, []);
	await db.run();
	assert.equal(db.writes, 3);
	assert.equal(db.data.password, 'changed password');
});

test('limits bearer credentials to the EU vehicle-list endpoint without redirects', async () => {
	const db = await connected();
	await assert.rejects(credential.authenticate(db.data, { method: 'GET', url: 'https://example.test/' }));
	await assert.rejects(credential.authenticate(db.data, { method: 'POST', url: api + listPath }));
	const request = await credential.authenticate(db.data, {
		method: 'GET',
		url: api + listPath,
		headers: { Host: 'example.test' },
		proxy: 'https://example.test',
		skipSslCertificateValidation: true,
	});
	assert.equal(request.headers.Host, undefined);
	assert.equal(request.proxy, undefined);
	assert.equal(request.skipSslCertificateValidation, undefined);
	assert.equal(request.disableFollowRedirect, true);

	nock(api).get(listPath).reply(302, '', { location: 'https://example.test/untrusted' });
	await assert.rejects(db.run(), /vehicle list/);
	assert.equal(db.writes, 1);
});

test('a PIN edit keeps the account session and a PIN failure does not resubmit it', async () => {
	const db = await connected();
	db.update({ pin: '0012' });
	list(1);
	profile(1);
	nock(api)
		.matchHeader('authorization', 'Bearer vehicle-1')
		.put(pinPath, { deviceId: 'vehicle-device', pin: '0012' })
		.reply(200, { retCode: 'F', resMsg: 'secret diagnostics 0012' });
	await assert.rejects(db.run('unlock'), (error) => {
		assert.match(error.message, /PIN verification failed/);
		assert.doesNotMatch(JSON.stringify(error), /secret diagnostics|0012|vehicle-1|refresh-1/);
		return true;
	});
	assert.equal(db.writes, 1);
});

test('protects the stored grant during a transport failure', async () => {
	const db = await connected();
	db.update({ euSession: JSON.stringify({ ...db.session, tokenExpiresAt: 0 }) });
	const before = db.encrypted;
	nock(cci).post('/auth/v2/token-refresh', tokens(1)).replyWithError('connection closed, secret diagnostics');
	await assert.rejects(db.run(), (error) => {
		assert.match(error.message, /EU authentication failed/);
		assert.doesNotMatch(JSON.stringify(error), /secret diagnostics|refresh-1|account-1/);
		return true;
	});
	assert.equal(db.encrypted, before);
	assert.equal(db.writes, 1);
});

test('validates the PIN before making any manufacturer request', async () => {
	for (const pin of [undefined, '', 1234, '12', '12345']) {
		const db = store({ ...owner, pin });
		await assert.rejects(db.run(), /four-digit/);
		assert.equal(db.writes, 0);
	}
});

test('rejects invalid credentials locally before choosing an account service', async () => {
	for (const [changes, problem] of [
		[{ username: '  ' }, /Missing BlueLinky credentials/],
		[{ password: '' }, /Missing BlueLinky credentials/],
		[{ region: 'unknown' }, /Unsupported vehicle region/],
		[{ brand: 'unknown' }, /Unsupported vehicle brand/],
		[{ euAuthMode: 'unknown' }, /authentication method/],
		[{ language: 'unknown' }, /Unsupported language/],
	]) {
		const db = store({ ...owner, ...changes });
		await assert.rejects(db.run(), problem);
		assert.equal(db.writes, 0);
	}
});

const usApi = 'https://api.telematics.hyundaiusa.com';
function usLogin() {
	nock(usApi)
		.post('/v2/ac/oauth/token', { username: owner.username, password: owner.password })
		.reply(200, { access_token: 'us-access', expires_in: 3600, refresh_token: 'us-refresh' })
		.get(`/ac/v2/enrollment/details/${owner.username}`)
		.reply(200, {
			enrolledVehicleDetails: [
				{
					vehicleDetails: {
						vin: 'VIN',
						nickName: 'US',
						regid: 'registration',
						vehicleGeneration: '2',
						brandIndicator: 'H',
					},
				},
			],
		});
}

test('retains the US login flow and retrieves its vehicle list once', async () => {
	const db = store({ ...owner, region: 'US' });
	usLogin();
	assert.deepEqual(await db.run(), [[{ json: { vin: 'VIN', nickname: 'US', id: null } }]]);
	assert.equal(db.writes, 0);
});

test('converts Celsius workflow settings for US climate control and preserves the PIN', async () => {
	const db = store({ ...owner, region: 'US' });
	usLogin();
	nock(usApi)
		.matchHeader('bluelinkservicepin', '0123')
		.matchHeader('access_token', 'us-access')
		.post(
			'/ac/v2/rcs/rsc/start',
			(body) =>
				body.airTemp.unit === 1 &&
				body.airTemp.value === '72' &&
				body.airCtrl === 1 &&
				body.defrost === false &&
				body.igniOnDuration === 5,
		)
		.reply(200, {});
	const result = await db.run('startEngine', { startOptions: { heatingTemp: 22, igniOnDuration: 5 } });
	assert.deepEqual(result, [[{ json: { message: 'Vehicle started!' } }]]);
	assert.equal(db.writes, 0);
});
