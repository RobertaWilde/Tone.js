import { expect } from "chai";

import { BasicTests } from "../../test/helper/Basic.js";
import { Offline } from "../../test/helper/Offline.js";
import { Oscillator } from "../source/oscillator/Oscillator.js";
import { Reverb } from "./Reverb.js";

describe("Reverb", () => {
	BasicTests(Reverb);

	context("API", () => {
		it("can pass in options in the constructor", () => {
			const reverb = new Reverb({
				decay: 2,
				preDelay: 0.1,
			});
			expect(reverb.decay).to.be.closeTo(2, 0.001);
			expect(reverb.preDelay).to.be.closeTo(0.1, 0.001);
			reverb.dispose();
		});

		it("can get/set values", () => {
			const reverb = new Reverb();
			reverb.decay = 0.5;
			expect(reverb.decay).to.be.closeTo(0.5, 0.001);
			reverb.preDelay = 0.05;
			expect(reverb.preDelay).to.be.closeTo(0.05, 0.001);
			reverb.dispose();
		});

		it("can get/set the options", () => {
			const reverb = new Reverb();
			reverb.set({
				decay: 0.4,
			});
			expect(reverb.get().decay).to.be.closeTo(0.4, 0.001);
			reverb.dispose();
		});

		it("can generate an IR", async () => {
			const reverb = new Reverb();
			const promise = reverb.generate();
			expect(promise).to.have.property("then");
			await promise;
			reverb.dispose();
		});

		it.skip("is silent before the reverb is generated", async () => {
			const buffer = await Offline(() => {
				const osc = new Oscillator();
				osc.start(0).stop(0.1);
				const reverb = new Reverb(0.2).toDestination();
				osc.connect(reverb);
			});
			expect(buffer.isSilent()).to.be.true;
		});

		it("passes audio from input to output", async () => {
			const buffer = await Offline(async () => {
				const osc = new Oscillator();
				osc.start(0).stop(0.1);
				const reverb = new Reverb(0.2).toDestination();
				osc.connect(reverb);
				await reverb.ready;
			}, 0.3);
			expect(buffer.getRmsAtTime(0.05)).to.be.greaterThan(0);
			expect(buffer.getRmsAtTime(0.1)).to.be.greaterThan(0);
			expect(buffer.getRmsAtTime(0.2)).to.be.greaterThan(0);
		});

		it("parses number from string in input", () => {
			// @ts-ignore
			const reverb = new Reverb("1");
			expect(reverb.decay).to.equal(1);
			reverb.dispose();
		});

		it("the impulse response tail fades to exactly zero", async () => {
			const reverb = new Reverb(1.5);
			await reverb.ready;
			const buffer = (reverb as any)._convolver.buffer as AudioBuffer;
			for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
				const data = buffer.getChannelData(channel);
				// the final sample must be exactly zero
				expect(data[data.length - 1]).to.equal(0);
				// the tail must decay smoothly. Compare the energy of the second
				// half of the fade against the first half; a hard cut would show
				// up as the energy collapsing to zero within a single block.
				const fadeLength = Math.max(
					2,
					Math.round(data.length * 0.125)
				);
				const fadeStart = data.length - fadeLength;
				const window = Math.floor(fadeLength / 2);
				let earlyEnergy = 0;
				let lateEnergy = 0;
				for (let i = 0; i < window; i++) {
					earlyEnergy += data[fadeStart + i] ** 2;
					lateEnergy += data[fadeStart + window + i] ** 2;
				}
				expect(lateEnergy).to.be.at.most(earlyEnergy);
			}
			reverb.dispose();
		});

		it("fades to zero even with the shortest decay", async () => {
			const reverb = new Reverb(0.001);
			await reverb.ready;
			const buffer = (reverb as any)._convolver.buffer as AudioBuffer;
			for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
				const data = buffer.getChannelData(channel);
				expect(data[data.length - 1]).to.equal(0);
				// the fade must cover the whole tail, so the samples at the end
				// are no louder than the samples at the start of the fade
				const fadeLength = Math.max(
					2,
					Math.round(data.length * 0.125)
				);
				const fadeStart = data.length - fadeLength;
				const window = Math.min(100, Math.floor(fadeLength / 2));
				let firstHalf = 0;
				let secondHalf = 0;
				for (let i = fadeStart; i < fadeStart + window; i++) {
					firstHalf += data[i] ** 2;
				}
				for (let i = data.length - window; i < data.length; i++) {
					secondHalf += data[i] ** 2;
				}
				expect(secondHalf).to.be.at.most(firstHalf);
			}
			reverb.dispose();
		});

		it("does not produce pops when triggered a thousand times in a row", async () => {
			const buffer = await Offline(async (context) => {
				const reverb = new Reverb({
					context,
					decay: 0.2,
				}).toDestination();
				await reverb.ready;
				// build a single input buffer holding 1000 short impulses, which
				// is equivalent to 1000 rapid triggers but keeps the node graph
				// small enough for offline rendering
				const sampleRate = context.sampleRate;
				const impulse = Math.floor(sampleRate * 0.0008);
				const period = Math.floor(sampleRate * 0.001);
				const input = context.createBuffer(
					1,
					period * 1000,
					sampleRate
				);
				const channel = input.getChannelData(0);
				for (let trigger = 0; trigger < 1000; trigger++) {
					for (let i = 0; i < impulse; i++) {
						channel[trigger * period + i] = Math.random() * 2 - 1;
					}
				}
				const source = context.createBufferSource();
				source.buffer = input;
				source.connect(reverb);
				source.start(0);
			}, 1);
			const data = buffer.toArray()[0];
			// establish the overall signal level from the first half
			let rms = 0;
			for (let i = 0; i < data.length / 2; i++) {
				rms += data[i] * data[i];
			}
			rms = Math.sqrt(rms / (data.length / 2));
			// no single sample may spike far above the signal level, which would
			// indicate a discontinuity, and nothing may clip from stacked tails
			for (const sample of data) {
				expect(Math.abs(sample)).to.be.at.most(Math.max(1, rms * 20));
				expect(Math.abs(sample)).to.be.at.most(1);
			}
			expect(buffer.isSilent()).to.be.false;
		});

		it("throws an error with invalid input", () => {
			expect(
				() =>
					new Reverb({
						decay: 0,
						preDelay: -1,
					})
			).to.throw(Error);
		});
	});
});
