import { describe, expect, it } from "vitest";
import { normalizeModelInput } from "../src/model-capabilities.ts";

describe("normalizeModelInput", () => {
	it("defaults unknown capabilities to text-only", () => {
		expect(normalizeModelInput(undefined, undefined)).toEqual(["text"]);
		expect(normalizeModelInput([], undefined)).toEqual(["text"]);
		expect(normalizeModelInput(["video"], undefined)).toEqual(["text"]);
	});

	it("honors explicit input before the vision alias", () => {
		expect(normalizeModelInput(["text"], true)).toEqual(["text"]);
		expect(normalizeModelInput(["text", "image"], false)).toEqual(["text", "image"]);
		expect(normalizeModelInput(["image", "text", "image"], undefined)).toEqual(["text", "image"]);
		expect(normalizeModelInput(["image"], undefined)).toEqual(["text", "image"]);
	});

	it("uses supportsVision only when input is absent or invalid", () => {
		expect(normalizeModelInput(undefined, true)).toEqual(["text", "image"]);
		expect(normalizeModelInput(undefined, false)).toEqual(["text"]);
	});
});
