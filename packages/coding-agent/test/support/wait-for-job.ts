import { getCurrentTest } from "vitest/suite";

function testDeadline(): number {
	const test = getCurrentTest();
	if (!test?.result?.startTime || !Number.isFinite(test.timeout) || test.timeout <= 0)
		throw new Error("Job waiting requires a finite enclosing test timeout");
	// Use the test's existing budget, reserving its last 10% for assertions and cleanup.
	return test.result.startTime + test.timeout * 0.9;
}

export async function waitForJob<T extends { status: string }>(
	readJob: () => T | Promise<T>,
	deadline = testDeadline(),
): Promise<T> {
	let last: T | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let pollTimer: ReturnType<typeof setTimeout> | undefined;
	const expired = new Promise<never>((_, reject) => {
		timer = setTimeout(
			() => reject(new Error(`Job did not settle before the test deadline; last job: ${JSON.stringify(last)}`)),
			Math.max(0, deadline - Date.now()),
		);
	});
	try {
		while (Date.now() < deadline) {
			last = await Promise.race([Promise.resolve().then(readJob), expired]);
			if (Date.now() >= deadline)
				throw new Error(`Job did not settle before the test deadline; last job: ${JSON.stringify(last)}`);
			if (["completed", "cancelled", "interrupted", "failed"].includes(last.status)) return last;
			if (!["queued", "running", "stopping"].includes(last.status))
				throw new Error(`Unknown job state: ${JSON.stringify(last)}`);
			await Promise.race([
				new Promise<void>((resolve) => {
					pollTimer = setTimeout(resolve, 10);
				}),
				expired,
			]);
		}
		throw new Error(`Job did not settle before the test deadline; last job: ${JSON.stringify(last)}`);
	} finally {
		clearTimeout(timer);
		clearTimeout(pollTimer);
	}
}
