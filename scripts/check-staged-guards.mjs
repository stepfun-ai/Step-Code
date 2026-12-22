/** Select atomic source guards, never the formatting/build/host phase aggregators. */
export function selectStagedGuards(scripts) {
	const excluded = new Set(["check:source", "check:browser-smoke"]);
	return scripts["check:source"]
		.split("&&")
		.map((part) => /^pnpm run (check:\S+)$/.exec(part.trim())?.[1])
		.filter((name) => name !== undefined && !excluded.has(name));
}
