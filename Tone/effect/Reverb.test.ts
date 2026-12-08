import { expect } from "chai";

import { BasicTests } from "../../test/helper/Basic.js";
import { Offline } from "../../test/helper/Offline.js";
import { OfflineContext } from "../core/context/OfflineContext.js";
import { Oscillator } from "../source/oscillator/Oscillator.js";
import { MAX_EARLY_REFLECTIONS, Reverb } from "./Reverb.js";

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
				roomSize: 0,
				earlyReflectionDensity: 0,
				material: "carpet",
				seed: 12,
			});
			expect(reverb.get().decay).to.be.closeTo(0.4, 0.001);
			expect(reverb.get().roomSize).to.be.closeTo(0, 0.001);
			expect(reverb.get().earlyReflectionDensity).to.be.closeTo(0, 0.001);
			expect(reverb.get().material).to.equal("carpet");
			expect(reverb.get().seed).to.equal(12);
			reverb.dispose();
		});

		it("can generate an IR", async () => {
			const reverb = new Reverb();
			const promise = reverb.generate();
			expect(promise).to.have.property("then");
			await promise;
			reverb.dispose();
		});

		it("generates a reflection-delay-gain-density table", () => {
			const reverb = new Reverb({
				decay: 0.2,
				roomSize: 8,
				earlyReflectionDensity: 1,
				reflectionTransition: 1,
				maxReflections: 64,
			});
			const table = reverb.earlyReflectionTable;
			expect(table.length).to.be.greaterThan(0);
			expect(table.length).to.be.lessThanOrEqual(64);
			table.forEach((reflection, index) => {
				expect(reflection.reflection).to.equal(index);
				expect(reflection.delay).to.be.greaterThan(0);
				expect(reflection.gain).to.be.greaterThan(0);
				expect(reflection.density).to.be.greaterThan(0);
				expect(reflection.tier).to.be.greaterThanOrEqual(0);
				if (index > 0) {
					expect(reflection.delay).to.be.greaterThan(
						table[index - 1].delay
					);
				}
			});
			reverb.dispose();
		});

		it("transitions from sparse to dense arrival times", () => {
			const reverb = new Reverb({
				decay: 0.2,
				roomSize: 8,
				earlyReflectionDensity: 1,
				reflectionTransition: 1,
				maxReflections: 64,
			});
			const table = reverb.earlyReflectionTable;
			const firstGap = table[1].delay - table[0].delay;
			const lastGap =
				table[table.length - 1].delay -
				table[table.length - 2].delay;
			expect(firstGap).to.be.greaterThan(lastGap);
			reverb.dispose();
		});

		it("has no early reflections when density is zero", () => {
			const reverb = new Reverb({
				decay: 0.2,
				earlyReflectionDensity: 0,
			});
			expect(reverb.reflectionCount).to.equal(0);
			expect(reverb.impulseResponse).to.not.be.null;
			reverb.dispose();
		});

		it("has no early reflections when room size is zero", () => {
			const reverb = new Reverb({
				decay: 0.2,
				roomSize: 0,
				earlyReflectionDensity: 1,
			});
			expect(reverb.reflectionCount).to.equal(0);
			expect(reverb.impulseResponse).to.not.be.null;
			reverb.dispose();
		});

		it("caps reflections at the upper limit", () => {
			const reverb = new Reverb({
				decay: 0.2,
				roomSize: 20,
				earlyReflectionDensity: 1,
				maxReflections: MAX_EARLY_REFLECTIONS + 1000,
			});
			expect(reverb.maxReflections).to.equal(MAX_EARLY_REFLECTIONS);
			expect(reverb.reflectionCount).to.be.lessThanOrEqual(
				MAX_EARLY_REFLECTIONS
			);
			reverb.dispose();
		});

		it("generates the IR at the context sample rate", () => {
			const context = new OfflineContext(2, 0.1, 48000);
			const reverb = new Reverb({
				context,
				decay: 0.5,
				preDelay: 0.02,
			});
			const response = reverb.impulseResponse as AudioBuffer;
			expect(response).to.not.be.null;
			expect(response.sampleRate).to.equal(48000);
			expect(response.length).to.equal(Math.ceil(0.52 * 48000));
			reverb.dispose();
		});

		it("is reproducible with the same seed", () => {
			const options = {
				decay: 0.25,
				preDelay: 0.01,
				roomSize: 6,
				material: "plaster" as const,
				earlyReflectionDensity: 0.75,
				reflectionTransition: 0.8,
				seed: 4242,
			};
			const first = new Reverb(options);
			const second = new Reverb(options);
			const firstResponse = first.impulseResponse as AudioBuffer;
			const secondResponse = second.impulseResponse as AudioBuffer;
			expect(first.earlyReflectionTable).to.deep.equal(
				second.earlyReflectionTable
			);
			for (let channel = 0; channel < 2; channel++) {
				const firstData = firstResponse.getChannelData(channel);
				const secondData = secondResponse.getChannelData(channel);
				expect(firstData).to.deep.equal(secondData);
			}
			first.dispose();
			second.dispose();
		});

		it("generates a two second IR in less than 50ms", () => {
			const start = performance.now();
			const reverb = new Reverb({
				decay: 2,
				preDelay: 0,
				roomSize: 8,
				earlyReflectionDensity: 1,
				maxReflections: MAX_EARLY_REFLECTIONS,
			});
			const elapsed = performance.now() - start;
			expect(reverb.impulseResponse).to.not.be.null;
			expect(elapsed).to.be.lessThan(50);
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
