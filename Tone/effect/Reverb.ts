import { Seconds, Time } from "../core/type/Units.js";
import { assert, assertRange } from "../core/util/Debug.js";
import { optionsFromArguments } from "../core/util/Defaults.js";
import { Effect, EffectOptions } from "./Effect.js";

/**
 * The maximum number of early reflections which can be generated for a single
 * impulse response.
 */
export const MAX_EARLY_REFLECTIONS = 128;

/**
 * Named acoustic materials. A number between 0 and 1 can also be supplied to
 * specify a custom reflectivity coefficient.
 */
export type ReverbMaterial =
	| "brick"
	| "concrete"
	| "curtain"
	| "carpet"
	| "glass"
	| "metal"
	| "plaster"
	| "wood"
	| number;

/**
 * One row in the early-reflection table. The table is sorted by delay and
 * describes the reflection index, arrival time, linear gain and local density
 * tier. Delays are measured from the start of the impulse response and
 * therefore include {@link ReverbOptions.preDelay}.
 */
export interface ReflectionDelayGainDensity {
	reflection: number;
	delay: Seconds;
	gain: number;
	density: number;
	tier: number;
}

/**
 * Configures the early-reflection table.
 */
export interface EarlyReflectionConfig {
	roomSize: number;
	material: ReverbMaterial;
	density: number;
	transition: number;
	maxReflections: number;
	preDelay: Seconds;
	seed: number;
}

interface MaterialCoefficients {
	reflectivity: number;
	absorption: number;
	densityScale: number;
	tailDamping: number;
}

const MATERIAL_PROFILES: Record<string, MaterialCoefficients> = {
	brick: {
		reflectivity: 0.88,
		absorption: 0.4,
		densityScale: 1,
		tailDamping: 0.25,
	},
	concrete: {
		reflectivity: 0.92,
		absorption: 0.32,
		densityScale: 1,
		tailDamping: 0.18,
	},
	curtain: {
		reflectivity: 0.3,
		absorption: 0.9,
		densityScale: 0.55,
		tailDamping: 0.82,
	},
	carpet: {
		reflectivity: 0.48,
		absorption: 0.78,
		densityScale: 0.68,
		tailDamping: 0.7,
	},
	glass: {
		reflectivity: 0.96,
		absorption: 0.24,
		densityScale: 1,
		tailDamping: 0.12,
	},
	metal: {
		reflectivity: 0.98,
		absorption: 0.2,
		densityScale: 1,
		tailDamping: 0.08,
	},
	plaster: {
		reflectivity: 0.82,
		absorption: 0.45,
		densityScale: 0.92,
		tailDamping: 0.3,
	},
	wood: {
		reflectivity: 0.74,
		absorption: 0.58,
		densityScale: 0.84,
		tailDamping: 0.42,
	},
};

export interface ReverbOptions extends EffectOptions {
	decay: Seconds;
	preDelay: Seconds;
	/**
	 * Characteristic room dimension in meters. Zero produces a fully
	 * diffuse impulse response without discrete early reflections.
	 */
	roomSize: number;
	/**
	 * Surface material of the room. Absorbent materials reduce the number and
	 * level of early reflections and darken the diffuse tail.
	 */
	material: ReverbMaterial;
	/**
	 * Alias for {@link material}.
	 */
	wallMaterial?: ReverbMaterial;
	/**
	 * Early-reflection density from 0 to 1. At zero the response contains only
	 * the diffuse tail. Values between zero and one progressively fill the
	 * space between the first and last reflection.
	 */
	earlyReflectionDensity: number;
	/**
	 * Alias for {@link earlyReflectionDensity}.
	 */
	reflectionDensity?: number;
	/**
	 * Controls the sparse-to-dense time distribution. At zero reflections are
	 * evenly distributed; at one the gaps start wide and become progressively
	 * narrower toward the end of the early-reflection window.
	 */
	reflectionTransition: number;
	/**
	 * Upper bound for the number of discrete early reflections.
	 */
	maxReflections: number;
	/**
	 * Alias for {@link maxReflections}.
	 */
	maxEarlyReflections?: number;
	/**
	 * Seed for the deterministic reflection jitter and diffuse tail.
	 */
	seed: number;
}

/**
 * Generate a deterministic reflection-delay-gain-density table.
 *
 * Larger rooms move and widen the early-reflection window. The transition
 * parameter changes the arrival-time distribution from uniform (sparse) to a
 * cumulative distribution whose intervals become progressively denser.
 */
export function createEarlyReflectionTable(
	config: EarlyReflectionConfig
): ReflectionDelayGainDensity[] {
	const roomSize = Math.max(0, config.roomSize);
	const roomScale = Math.min(roomSize / 12, 1);
	const density = Math.min(Math.max(config.density, 0), 1);
	const transition = Math.min(Math.max(config.transition, 0), 1);
	const maxReflections = Math.min(
		Math.max(Math.floor(config.maxReflections), 0),
		MAX_EARLY_REFLECTIONS
	);
	const material = resolveMaterial(config.material);

	if (roomSize === 0 || density === 0 || maxReflections === 0) {
		return [];
	}

	const roomFactor = 0.65 + roomScale * 0.35;
	const requested =
		maxReflections * density * material.densityScale * roomFactor;
	const reflectionCount = Math.min(
		maxReflections,
		Math.max(1, Math.round(requested))
	);

	const firstDelay = 0.002 + roomScale * 0.02;
	// Absorbent surfaces shorten the useful early-reflection window because
	// later, higher-order arrivals fall below the audible reflection level.
	const span =
		Math.max(0.01 + roomScale * 0.095, 0) *
		(1 - material.absorption * 0.3);
	const lastDelay = firstDelay + span;
	const random = createRandom(config.seed);
	const distributionExponent = 1 + transition * 2.2;

	// Assemble the table in multiple density tiers. The target density rises
	// from sparse to dense across the early-reflection window.
	const tierCount = Math.min(
		8,
		Math.max(1, Math.round(2 + density * 6))
	);
	const table: ReflectionDelayGainDensity[] = [];
	for (let index = 0; index < reflectionCount; index++) {
		const position =
			reflectionCount === 1 ? 0 : index / (reflectionCount - 1);
		const distributedPosition = Math.pow(
			position,
			1 / distributionExponent
		);
		const baseDelay = firstDelay + span * distributedPosition;
		const nextPosition =
			reflectionCount === 1
				? 1
				: Math.min(index + 1, reflectionCount - 1) /
				  (reflectionCount - 1);
		const nextDelay =
			firstDelay +
			span * Math.pow(nextPosition, 1 / distributionExponent);
		const gap = Math.max(nextDelay - baseDelay, 0.00025);
		const jitter = (random() - 0.5) * gap * 0.5;
		const delay = Math.max(
			firstDelay,
			Math.min(lastDelay, baseDelay + jitter)
		);
		const densityRamp = Math.pow(
			position,
			1 - 1 / distributionExponent
		);
		const localDensity = density * (0.05 + densityRamp * 0.95);
		const tier = Math.min(
			tierCount - 1,
			Math.floor(localDensity * tierCount)
		);
		const reflectionGain =
			material.reflectivity *
			Math.pow(material.reflectivity, distributedPosition * 1.5) *
			(0.92 + random() * 0.08);

		table.push({
			reflection: index,
			delay: config.preDelay + delay,
			gain: reflectionGain,
			density: localDensity,
			tier,
		});
	}

	return table;
}

/**
 * Simple convolution created with decaying noise.
 * Generates an Impulse Response Buffer
 * and feeds the IR into ConvolverNode. The early-reflection table is built
 * from the room dimensions, material and density controls before the diffuse
 * tail is synthesized. Both stages use a seeded PRNG so the same settings
 * produce the same impulse response.
 *
 * The impulse response generation is async, so you have
 * to wait until {@link ready} resolves before it will make a sound.
 *
 * Inspiration from [ReverbGen](https://github.com/adelespinasse/reverbGen).
 * Copyright (c) 2014 Alan deLespinasse Apache 2.0 License.
 *
 * @category Effect
 */
export class Reverb extends Effect<ReverbOptions> {
	readonly name: string = "Reverb";

	/**
	 * Convolver node
	 */
	private _convolver: ConvolverNode = this.context.createConvolver();

	/**
	 * The duration of the reverb.
	 */
	private _decay: Seconds;

	/**
	 * The amount of time before the reverb is fully ramped in.
	 */
	private _preDelay: Seconds;

	private _roomSize: number;
	private _material: ReverbMaterial;
	private _earlyReflectionDensity: number;
	private _reflectionTransition: number;
	private _maxReflections: number;
	private _seed: number;

	private _earlyReflectionTable: ReflectionDelayGainDensity[] = [];
	private _impulseResponse: AudioBuffer | null = null;

	/**
	 * Resolves when the reverb buffer is generated. Whenever either {@link decay}
	 * or {@link preDelay} are set, you have to wait until {@link ready} resolves
	 * before the IR is generated with the latest values.
	 */
	ready: Promise<void> = Promise.resolve();

	/**
	 * @param decay The amount of time it will reverberate for.
	 */
	constructor(decay?: Seconds);
	constructor(options?: Partial<ReverbOptions>);
	constructor() {
		const options = optionsFromArguments(Reverb.getDefaults(), arguments, [
			"decay",
		]);
		super(options);

		const decayTime = this.toSeconds(options.decay);
		assertRange(decayTime, 0.001);
		this._decay = decayTime;

		const preDelayTime = this.toSeconds(options.preDelay);
		assertRange(preDelayTime, 0);
		this._preDelay = preDelayTime;

		const material = options.wallMaterial ?? options.material;
		const density =
			options.reflectionDensity ?? options.earlyReflectionDensity;
		const maxReflections =
			options.maxEarlyReflections ?? options.maxReflections;

		assertRange(options.roomSize, 0);
		this._roomSize = options.roomSize;
		resolveMaterial(material);
		this._material = material;
		assertRange(density, 0, 1);
		this._earlyReflectionDensity = density;
		assertRange(options.reflectionTransition, 0, 1);
		this._reflectionTransition = options.reflectionTransition;
		assertRange(maxReflections, 0);
		this._maxReflections = Math.min(
			Math.floor(maxReflections),
			MAX_EARLY_REFLECTIONS
		);
		assertRange(options.seed, 0, 0xffffffff);
		this._seed = Math.floor(options.seed);

		this.generate();

		this.connectEffect(this._convolver);
	}

	static getDefaults(): ReverbOptions {
		return Object.assign(Effect.getDefaults(), {
			decay: 1.5,
			preDelay: 0.01,
			roomSize: 4,
			material: "wood" as ReverbMaterial,
			earlyReflectionDensity: 0.65,
			reflectionTransition: 1,
			maxReflections: 64,
			seed: 0,
		});
	}

	/**
	 * The duration of the reverb.
	 */
	get decay(): Time {
		return this._decay;
	}
	set decay(time) {
		time = this.toSeconds(time);
		assertRange(time, 0.001);
		this._decay = time;
		this.generate();
	}

	/**
	 * The amount of time before the reverb is fully ramped in.
	 */
	get preDelay(): Time {
		return this._preDelay;
	}
	set preDelay(time) {
		time = this.toSeconds(time);
		assertRange(time, 0);
		this._preDelay = time;
		this.generate();
	}

	/**
	 * Characteristic room dimension in meters.
	 */
	get roomSize(): number {
		return this._roomSize;
	}
	set roomSize(size) {
		assertRange(size, 0);
		this._roomSize = size;
		this.generate();
	}

	/**
	 * Room surface material.
	 */
	get material(): ReverbMaterial {
		return this._material;
	}
	set material(material) {
		// Validate eagerly so invalid material names do not fail during render.
		resolveMaterial(material);
		this._material = material;
		this.generate();
	}

	/**
	 * Alias for {@link material}.
	 */
	get wallMaterial(): ReverbMaterial {
		return this._material;
	}
	set wallMaterial(material) {
		this.material = material;
	}

	/**
	 * Early-reflection density from 0 (diffuse tail only) to 1 (densest).
	 */
	get earlyReflectionDensity(): number {
		return this._earlyReflectionDensity;
	}
	set earlyReflectionDensity(density) {
		assertRange(density, 0, 1);
		this._earlyReflectionDensity = density;
		this.generate();
	}

	/**
	 * Alias for {@link earlyReflectionDensity}.
	 */
	get reflectionDensity(): number {
		return this._earlyReflectionDensity;
	}
	set reflectionDensity(density) {
		this.earlyReflectionDensity = density;
	}

	/**
	 * Sparse-to-dense arrival-time transition from 0 to 1.
	 */
	get reflectionTransition(): number {
		return this._reflectionTransition;
	}
	set reflectionTransition(transition) {
		assertRange(transition, 0, 1);
		this._reflectionTransition = transition;
		this.generate();
	}

	/**
	 * Maximum number of discrete early reflections.
	 */
	get maxReflections(): number {
		return this._maxReflections;
	}
	set maxReflections(count) {
		assertRange(count, 0);
		this._maxReflections = Math.min(
			Math.floor(count),
			MAX_EARLY_REFLECTIONS
		);
		this.generate();
	}

	/**
	 * Alias for {@link maxReflections}.
	 */
	get maxEarlyReflections(): number {
		return this._maxReflections;
	}
	set maxEarlyReflections(count) {
		this.maxReflections = count;
	}

	/**
	 * Seed used for reflection jitter and the diffuse tail.
	 */
	get seed(): number {
		return this._seed;
	}
	set seed(seed) {
		assertRange(seed, 0, 0xffffffff);
		this._seed = Math.floor(seed);
		this.generate();
	}

	/**
	 * The generated reflection-delay-gain-density table.
	 */
	get earlyReflectionTable(): readonly ReflectionDelayGainDensity[] {
		return this._earlyReflectionTable;
	}

	/**
	 * Alias for {@link earlyReflectionTable}.
	 */
	get reflectionTable(): readonly ReflectionDelayGainDensity[] {
		return this._earlyReflectionTable;
	}

	/**
	 * The number of discrete reflections currently in the impulse response.
	 */
	get reflectionCount(): number {
		return this._earlyReflectionTable.length;
	}

	/**
	 * The most recently generated impulse response.
	 */
	get impulseResponse(): AudioBuffer | null {
		return this._impulseResponse;
	}

	/**
	 * Generate the Impulse Response. Returns a promise while the IR is being generated.
	 * @return Promise which returns this object.
	 */
	async generate(): Promise<this> {
		const sampleRate = this.context.sampleRate;
		const duration = this._decay + this._preDelay;
		const length = Math.max(1, Math.ceil(duration * sampleRate));
		const buffer = this.context.createBuffer(2, length, sampleRate);

		this._earlyReflectionTable = createEarlyReflectionTable({
			roomSize: this._roomSize,
			material: this._material,
			density: this._earlyReflectionDensity,
			transition: this._reflectionTransition,
			maxReflections: this._maxReflections,
			preDelay: this._preDelay,
			seed: this._seed,
		});

		const material = resolveMaterial(this._material);
		for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
			this._renderChannel(
				buffer.getChannelData(channel),
				channel,
				sampleRate,
				material
			);
		}

		this._impulseResponse = buffer;
		this._convolver.buffer = buffer;
		this.ready = Promise.resolve();
		return this;
	}

	private _renderChannel(
		data: Float32Array,
		channel: number,
		sampleRate: number,
		material: MaterialCoefficients
	): void {
		const random = createRandom(this._seed + channel * 0x9e3779b9);
		const tailStart = Math.min(
			Math.floor(this._preDelay * sampleRate),
			data.length
		);
		const tailDamping = material.tailDamping;
		const tailScale =
			material.reflectivity * 0.28 / Math.sqrt(1 - tailDamping * 0.5);
		let filteredNoise = 0;
		for (let index = tailStart; index < data.length; index++) {
			const time = (index - tailStart) / sampleRate;
			const noise = random() * 2 - 1;
			filteredNoise =
				filteredNoise * tailDamping + noise * (1 - tailDamping);
			const envelope = Math.exp(-5 * time / this._decay);
			data[index] =
				filteredNoise * envelope * tailScale *
				(channel === 0 ? 1 : 0.97);
		}

		// Place discrete reflections last so they remain clearly defined
		// against the diffuse tail.
		const channelRandom = createRandom(
			this._seed + (channel + 1) * 0x85ebca6b
		);
		for (const reflection of this._earlyReflectionTable) {
			const sample = Math.round(reflection.delay * sampleRate);
			if (sample >= 0 && sample < data.length) {
				const channelGain = 0.82 + channelRandom() * 0.18;
				data[sample] += reflection.gain * channelGain;
			}
		}
	}

	dispose(): this {
		super.dispose();
		this._impulseResponse = null;
		this._convolver.buffer = null;
		this._convolver.disconnect();
		return this;
	}
}

function resolveMaterial(material: ReverbMaterial): MaterialCoefficients {
	if (typeof material === "number") {
		assertRange(material, 0, 1);
		return {
			reflectivity: material,
			absorption: 1 - material,
			densityScale: 0.5 + material * 0.5,
			tailDamping: 0.1 + (1 - material) * 0.8,
		};
	}

	// Keep material resolution in one place so both reverb construction and
	// table generation apply exactly the same acoustic coefficients.
	assert(
		Reflect.has(MATERIAL_PROFILES, material),
		`Reverb: unknown material "${material}"`
	);
	return MATERIAL_PROFILES[material];
}

/**
 * Deterministic 32-bit PRNG (mulberry32). Keeping the generator local avoids
 * changing the behavior or cache of Tone's shared Noise buffers.
 */
function createRandom(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state += 0x6d2b79f5;
		let value = state;
		value = Math.imul(value ^ (value >>> 15), value | 1);
		value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
		return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
	};
}
