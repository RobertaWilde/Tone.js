import { Merge } from "../component/channel/Merge.js";
import { Gain } from "../core/context/Gain.js";
import { OfflineContext } from "../core/context/OfflineContext.js";
import { Seconds, Time } from "../core/type/Units.js";
import { assertRange } from "../core/util/Debug.js";
import { optionsFromArguments } from "../core/util/Defaults.js";
import { noOp } from "../core/util/Interface.js";
import { Noise } from "../source/Noise.js";
import { Effect, EffectOptions } from "./Effect.js";

export interface ReverbOptions extends EffectOptions {
	decay: Seconds;
	preDelay: Seconds;
}

/**
 * Simple convolution created with decaying noise.
 * Generates an Impulse Response Buffer
 * with Tone.Offline then feeds the IR into ConvolverNode.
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

	/**
	 * Fraction of the rendered buffer over which the tail is faded down
	 * to zero. The fade is applied to the rendered impulse response so
	 * that the reverb tail reaches silence continuously rather than being
	 * abruptly cut off.
	 */
	private readonly _tailFadeRatio = 0.125;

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

		this.generate();

		this.connectEffect(this._convolver);
	}

	static getDefaults(): ReverbOptions {
		return Object.assign(Effect.getDefaults(), {
			decay: 1.5,
			preDelay: 0.01,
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
	 * Generate the Impulse Response. Returns a promise while the IR is being generated.
	 * @return Promise which returns this object.
	 */
	async generate(): Promise<this> {
		const previousReady = this.ready;

		// create a noise burst which decays over the duration in each channel
		const context = new OfflineContext(
			2,
			this._decay + this._preDelay,
			this.context.sampleRate
		);
		const noiseL = new Noise({ context });
		const noiseR = new Noise({ context });
		const merge = new Merge({ context });
		noiseL.connect(merge, 0, 0);
		noiseR.connect(merge, 0, 1);
		const gainNode = new Gain({ context }).toDestination();
		merge.connect(gainNode);
		noiseL.start(0);
		noiseR.start(0);
		// predelay
		gainNode.gain.setValueAtTime(0, 0);
		gainNode.gain.setValueAtTime(1, this._preDelay);
		// decay: approach zero exponentially for the whole decay time.
		// A linear ramp to zero is avoided because the underlying
		// cancelAndHold/linearRamp automation collapses to zero early,
		// leaving a discontinuity in the rendered impulse response.
		const timeConstant =
			Math.log(this.toSeconds(this.decay) + 1) / Math.log(200);
		gainNode.gain.setTargetAtTime(
			0,
			this._preDelay,
			timeConstant
		);

		// render the buffer
		const renderPromise = context.render();
		this.ready = renderPromise.then(noOp);

		// wait for the previous `ready` to resolve
		await previousReady;
		const renderedBuffer = (await renderPromise).get() as AudioBuffer;
		// fade the tail of the impulse response down to exactly zero so that
		// it decays to silence continuously instead of being cut off
		this._fadeTailToZero(renderedBuffer);
		// set the buffer
		this._convolver.buffer = renderedBuffer;

		return this;
	}

	/**
	 * Apply a linear fade-out to the end of each channel of the rendered
	 * impulse response, guaranteeing that the final sample is exactly 0.
	 * The exponential envelope has already decayed to a low level by the
	 * time the fade starts, so the slope stays continuous. The fade runs
	 * once per buffer generation (not per audio block), so it adds no
	 * per-voice cost and keeps runtime overhead effectively unchanged.
	 */
	private _fadeTailToZero(buffer: AudioBuffer): void {
		const fadeLength = Math.max(
			2,
			Math.round(buffer.length * this._tailFadeRatio)
		);
		for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
			const data = buffer.getChannelData(channel);
			const start = buffer.length - fadeLength;
			for (let i = start; i < buffer.length; i++) {
				const fade = (buffer.length - 1 - i) / (fadeLength - 1);
				data[i] *= fade;
			}
		}
	}

	dispose(): this {
		super.dispose();
		this._convolver.disconnect();
		return this;
	}
}
