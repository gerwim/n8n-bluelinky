import {
	IDataObject,
	IExecuteFunctions,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
	NodeConnectionTypes,
	NodeOperationError,
} from 'n8n-workflow';

import { initClient, type BlueLinkyClient } from './client';

type StartOptions = {
	airCtrl?: boolean;
	defrost?: boolean;
	heatingTemp?: number;
	igniOnDuration?: number;
};

function startOptions(options: StartOptions, region: string | undefined) {
	const celsius = options.heatingTemp ?? 22;
	const maximum = region === 'EU' ? 30 : 32;
	if (!Number.isFinite(celsius) || celsius < 16 || celsius > maximum || !Number.isInteger(2 * celsius)) {
		throw new Error(`Choose a temperature from 16 to ${maximum} °C in half-degree steps.`);
	}
	const duration = options.igniOnDuration ?? 10;
	if (!Number.isInteger(duration) || duration < 1 || duration > 30) {
		throw new Error('Choose a duration from 1 to 30 whole minutes.');
	}
	// Workflows store °C. The US API accepts only whole degrees Fahrenheit.
	const fahrenheit = region === 'US';
	return {
		hvac: options.airCtrl ?? true,
		defrost: options.defrost ?? false,
		temperature: fahrenheit ? Math.round((celsius * 9) / 5 + 32) : celsius,
		// In Europe an omitted duration lets the library use the car's default
		// on models that cannot accept a custom value.
		duration: region === 'EU' ? options.igniOnDuration : duration,
		heatedFeatures: 0,
		unit: fahrenheit ? 'F' : 'C',
	} as const;
}

function resolveVehicle(client: BlueLinkyClient, vin: string, index: number) {
	const vehicles = client.cachedVehicles;
	if (!vehicles.length) {
		throw new Error('No vehicles found for this BlueLinky account.');
	}

	if (vin) {
		const match = client.getVehicle(vin);
		if (!match) throw new Error('Vehicle not found.');
		return match;
	}

	if (!Number.isInteger(index) || index < 0 || index >= vehicles.length) {
		throw new Error(`Vehicle index ${index} is out of bounds (found ${vehicles.length} vehicles).`);
	}
	return vehicles[index];
}

function isDataObject(value: unknown): value is IDataObject {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function commandResult(value: unknown): IDataObject {
	if (typeof value === 'string' && value.trim()) return { message: value };
	// EU climate commands return a receipt. Keep the tracking fields and leave
	// any echoed request data or service diagnostics out of execution history.
	const receipt: IDataObject = {};
	if (isDataObject(value)) {
		for (const key of ['retCode', 'resCode', 'msgId']) {
			const field = value[key];
			if (typeof field === 'string' || typeof field === 'number') receipt[key] = field;
		}
	}
	if (receipt.msgId === undefined) {
		throw new Error('Command outcome unknown. Check the vehicle before retrying.');
	}
	return receipt;
}

export class BlueLinky implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'BlueLinky',
		name: 'blueLinky',
		icon: 'file:bluelinky.svg',
		group: ['transform'],
		version: 1,
		description: 'Control Hyundai/Kia vehicles via the bluelinky library',
		defaults: {
			name: 'BlueLinky',
		},
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		credentials: [
			{
				name: 'blueLinkyApi',
				required: true,
			},
		],
		properties: [
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				options: [
					{ name: 'List Vehicles', value: 'listVehicles', description: 'Get a list of vehicles' },
					{ name: 'Get Vehicle Status', value: 'getStatus', description: 'Fetch the latest vehicle status' },
					{ name: 'Get Location', value: 'getLocation', description: 'Fetch current vehicle location' },
					{ name: 'Get Odometer', value: 'getOdometer', description: 'Fetch current vehicle odometer' },
					{ name: 'Lock', value: 'lock', description: 'Lock the vehicle' },
					{ name: 'Unlock', value: 'unlock', description: 'Unlock the vehicle' },
					{
						name: 'Start Engine/Climate',
						value: 'startEngine',
						description: 'Start engine or climate with options',
					},
					{ name: 'Stop Engine/Climate', value: 'stopEngine', description: 'Stop engine or climate' },
				],
				default: 'listVehicles',
			},

			// Vehicle selection
			{
				displayName: 'VIN',
				name: 'vin',
				type: 'string',
				default: '',
				placeholder: 'Optional VIN to target a specific vehicle',
				description: 'If empty, vehicle index will be used',
				displayOptions: {
					show: {
						operation: [
							'getStatus',
							'getLocation',
							'getOdometer',
							'lock',
							'unlock',
							'startEngine',
							'stopEngine',
						],
					},
				},
			},
			{
				displayName: 'Vehicle Index',
				name: 'vehicleIndex',
				type: 'number',
				typeOptions: { minValue: 0 },
				default: 0,
				description: 'Index of the vehicle to use when VIN is not provided',
				displayOptions: {
					show: {
						operation: [
							'getStatus',
							'getLocation',
							'getOdometer',
							'lock',
							'unlock',
							'startEngine',
							'stopEngine',
						],
					},
				},
			},

			{
				displayName: 'Refresh EU Vehicle Status',
				name: 'refresh',
				type: 'boolean',
				default: false,
				description:
					'Whether to wake an EU vehicle before reading status. This can take 25 seconds. Leave off for the last recorded status. Other regions keep their usual refresh behavior.',
				displayOptions: { show: { operation: ['getStatus'] } },
			},

			// Start options
			{
				displayName: 'Start Options',
				name: 'startOptions',
				type: 'collection',
				default: {},
				placeholder: 'Add Option',
				options: [
					{
						displayName: 'Air Control',
						name: 'airCtrl',
						type: 'boolean',
						default: true,
						description:
							'Whether to enable climate control. EU vehicles require this setting for a climate start.',
					},
					{
						displayName: 'Defrost',
						name: 'defrost',
						type: 'boolean',
						default: false,
					},
					{
						displayName: 'Heating Temperature (°C)',
						name: 'heatingTemp',
						type: 'number',
						typeOptions: { minValue: 16, maxValue: 32, numberPrecision: 1 },
						default: 22,
						description: 'Target temperature in half-degree steps, up to 30 °C in Europe',
					},
					{
						displayName: 'Duration (minutes)',
						name: 'igniOnDuration',
						type: 'number',
						typeOptions: { minValue: 1, maxValue: 30 },
						default: 10,
						description:
							'How long to run the engine/climate. Omit this option if the EU vehicle uses a fixed duration.',
					},
				],
				displayOptions: {
					show: {
						operation: ['startEngine'],
					},
				},
			},
		],
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const operation = this.getNodeParameter('operation', 0) as string;

		try {
			const client = await initClient(this);
			if (operation === 'listVehicles') {
				const data = client.cachedVehicles.map((v) => ({
					vin: v.vin() ?? v.vehicleConfig?.vin,
					id: v.id() ?? null,
					nickname: v.nickname() ?? v.name() ?? null,
				}));
				return [data.map((json) => ({ json }))];
			}

			const vin = this.getNodeParameter('vin', 0, '') as string;
			const index = this.getNodeParameter('vehicleIndex', 0, 0) as number;
			const vehicle = resolveVehicle(client, vin, index);
			let json: IDataObject;
			switch (operation) {
				case 'getStatus': {
					const eu = vehicle.userConfig.region === 'EU';
					const refresh = eu ? this.getNodeParameter('refresh', 0, false) === true : true;
					const options = { parsed: true, refresh };
					let status = await vehicle.status(options);
					if (status == null && !eu) status = await vehicle.fullStatus(options);
					json = isDataObject(status) ? status : { message: 'No status returned' };
					break;
				}
				case 'getLocation': {
					const location = await vehicle.location();
					json = location ? { ...location } : { message: 'No location returned' };
					break;
				}
				case 'getOdometer': {
					const odometer = await vehicle.odometer();
					json = odometer ? { ...odometer } : { message: 'No odometer returned' };
					break;
				}
				case 'lock':
				case 'unlock':
					json = commandResult(await vehicle[operation]());
					break;
				case 'startEngine': {
					const options = this.getNodeParameter('startOptions', 0, {}) as StartOptions;
					json = commandResult(await vehicle.start(startOptions(options, vehicle.userConfig.region)));
					break;
				}
				case 'stopEngine':
					json = commandResult(await vehicle.stop());
					break;
				default:
					throw new NodeOperationError(this.getNode(), `Unknown operation: ${operation}`);
			}
			return [[{ json }]];
		} catch (error) {
			if (error instanceof NodeOperationError) {
				throw error;
			}
			throw new NodeOperationError(
				this.getNode(),
				error instanceof Error ? error.message : 'BlueLinky request failed.',
			);
		}
	}
}
