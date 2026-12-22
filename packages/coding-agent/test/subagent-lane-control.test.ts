import { describe, expect, it } from "vitest";
import { readLaneControl, SUBAGENT_LANE_CONTROL_CHANNEL } from "../src/features/subagent/lane-events.ts";

describe("subagent lane control bus boundary", () => {
	it("accepts only a stop naming one lane id", () => {
		expect(SUBAGENT_LANE_CONTROL_CHANNEL).toBe("step:subagent-lane-control");
		expect(readLaneControl({ action: "stop", laneId: "lane_1" })).toEqual({ action: "stop", laneId: "lane_1" });
		// Extra fields never pass through to the lifecycle.
		expect(readLaneControl({ action: "stop", laneId: "lane_1", prompt: "x" })).toEqual({
			action: "stop",
			laneId: "lane_1",
		});
	});

	it("accepts a stop naming one task's child session, with an optional synchronous answer", () => {
		expect(readLaneControl({ action: "stop", sessionId: "subagent-1" })).toEqual({
			action: "stop",
			sessionId: "subagent-1",
		});
		const onResult = () => {};
		expect(readLaneControl({ action: "stop", sessionId: "subagent-1", onResult })).toEqual({
			action: "stop",
			sessionId: "subagent-1",
			onResult,
		});
		// A non-function answer is dropped rather than called.
		expect(readLaneControl({ action: "stop", laneId: "lane_1", onResult: "x" })).toEqual({
			action: "stop",
			laneId: "lane_1",
		});
		expect(readLaneControl({ action: "stop", sessionId: "" })).toBeUndefined();
	});

	it("refuses other verbs, missing or oversized ids and non-objects", () => {
		expect(readLaneControl({ action: "reply", laneId: "lane_1" })).toBeUndefined();
		expect(readLaneControl({ action: "stop" })).toBeUndefined();
		expect(readLaneControl({ action: "stop", laneId: "" })).toBeUndefined();
		expect(readLaneControl({ action: "stop", laneId: "x".repeat(201) })).toBeUndefined();
		expect(readLaneControl("stop")).toBeUndefined();
		expect(readLaneControl(null)).toBeUndefined();
	});
});
