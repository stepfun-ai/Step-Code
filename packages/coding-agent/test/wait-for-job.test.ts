import { afterEach, describe, expect, it, vi } from "vitest";
import { getCurrentTest } from "vitest/suite";
import { waitForJob } from "./support/wait-for-job.ts";

afterEach(() => vi.useRealTimers());

describe("job settlement test helper", () => {
	it("waits beyond a second for queued and running jobs without changing the enclosing timeout", async () => {
		vi.useFakeTimers();
		const began = Date.now();
		const read = () => ({
			status: Date.now() - began < 1500 ? "queued" : Date.now() - began < 2500 ? "running" : "completed",
		});
		const pending = waitForJob(read);
		await vi.advanceTimersByTimeAsync(2500);
		expect(await pending).toEqual({ status: "completed" });
		expect(vi.getTimerCount()).toBe(0);
	});

	it.each(["failed", "interrupted", "cancelled"])("returns %s immediately with its evidence", async (status) => {
		const job = { status, results: [{ error: "publication failed" }] };
		expect(await waitForJob(() => job)).toBe(job);
	});

	it("reports the last job on a real deadline and clears its timers", async () => {
		vi.useFakeTimers();
		const pending = expect(
			waitForJob(() => ({ status: "running", id: "stalled", results: [] }), Date.now() + 100),
		).rejects.toThrow('last job: {"status":"running","id":"stalled","results":[]}');
		await vi.advanceTimersByTimeAsync(100);
		await pending;
		expect(vi.getTimerCount()).toBe(0);
	});

	it("bounds a stalled state read", async () => {
		vi.useFakeTimers();
		const pending = expect(
			waitForJob(() => new Promise<{ status: string }>(() => {}), Date.now() + 100),
		).rejects.toThrow("Job did not settle");
		await vi.advanceTimersByTimeAsync(100);
		await pending;
		expect(vi.getTimerCount()).toBe(0);
	});

	it("does not accept a terminal read that consumed the remaining budget", async () => {
		vi.useFakeTimers();
		const deadline = Date.now() + 100;
		await expect(
			waitForJob(() => {
				vi.setSystemTime(deadline);
				return { status: "completed" };
			}, deadline),
		).rejects.toThrow("Job did not settle");
		expect(vi.getTimerCount()).toBe(0);
	});

	it("successive waits share the enclosing test's remaining budget", async () => {
		const test = getCurrentTest();
		if (!test?.result?.startTime) throw new Error("Expected a running test");
		vi.useFakeTimers();
		vi.setSystemTime(test.result.startTime + test.timeout * 0.9 - 10);
		expect(await waitForJob(() => ({ status: "completed" }))).toEqual({ status: "completed" });
		const pending = expect(waitForJob(() => ({ status: "running" }))).rejects.toThrow("Job did not settle");
		await vi.advanceTimersByTimeAsync(10);
		await pending;
		expect(vi.getTimerCount()).toBe(0);
	});

	it("does not retry or hide a read error or an unknown state", async () => {
		const read = vi.fn(() => {
			throw new Error("journal unreadable");
		});
		await expect(waitForJob(read)).rejects.toThrow("journal unreadable");
		expect(read).toHaveBeenCalledTimes(1);
		await expect(waitForJob(() => ({ status: "unknown" }))).rejects.toThrow("Unknown job state");
	});
});
