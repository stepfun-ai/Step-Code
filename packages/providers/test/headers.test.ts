import { describe, expect, it } from "vitest";
import { mergeProviderHeaders, providerHeadersToRecord } from "../src/utils/headers.ts";

describe("providerHeadersToRecord", () => {
	it("converts one source and drops null values", () => {
		expect(providerHeadersToRecord({ Authorization: "Bearer x", "X-Drop": null })).toEqual({
			Authorization: "Bearer x",
		});
	});

	it("returns undefined when nothing is left to send", () => {
		expect(providerHeadersToRecord(undefined)).toBeUndefined();
		expect(providerHeadersToRecord({ "X-Drop": null })).toBeUndefined();
	});
});

describe("mergeProviderHeaders", () => {
	it("lets a later source win, case-insensitively, keeping the casing it declared", () => {
		expect(mergeProviderHeaders({ "User-Agent": "step/1" }, { "user-agent": "custom/2" })).toEqual({
			"user-agent": "custom/2",
		});
	});

	it("lets a later null remove a header an earlier source declared", () => {
		expect(mergeProviderHeaders({ "User-Agent": "step/1" }, { "User-Agent": null })).toBeUndefined();
	});

	it("keeps distinct names from every source", () => {
		expect(mergeProviderHeaders({ A: "1" }, undefined, { B: "2" })).toEqual({ A: "1", B: "2" });
	});

	it("returns undefined when every source is empty", () => {
		expect(mergeProviderHeaders()).toBeUndefined();
		expect(mergeProviderHeaders(undefined, {})).toBeUndefined();
	});
});
