/**
 * Structural check for one parsed session JSONL line.
 *
 * Session files are user-owned and can be truncated, hand-edited or corrupted.
 * A line that parses as JSON is not necessarily an entry: `123`, `"s"`, `[]`,
 * or `{"type":"message"}` without a `message` object used to load and then
 * crash readers that dereference `entry.message.content`. Every reader of
 * session lines (SessionManager, the session list summary, the session index
 * projector) filters with this one predicate so the list and the opened
 * session agree on what counts.
 *
 * Only shapes that code dereferences unconditionally are checked. `id` is not
 * required: v1 sessions have none and the migration assigns them.
 *
 * Pure and import-free: the session index worker loads it directly.
 */

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `content` of a message: a string, an array of block objects, or absent. */
function isContentShape(content: unknown): boolean {
	if (content === undefined || content === null || typeof content === "string") return true;
	return Array.isArray(content) && content.every(isPlainObject);
}

export function isStructurallyValidEntry(value: unknown): boolean {
	if (!isPlainObject(value) || typeof value.type !== "string") return false;
	if (value.type === "message") {
		const message = value.message;
		return isPlainObject(message) && typeof message.role === "string" && isContentShape(message.content);
	}
	if (value.type === "custom_message") return isContentShape(value.content);
	// Readers call string methods on these optional fields.
	if (value.type === "session_info") return value.name == null || typeof value.name === "string";
	if (value.type === "label") return value.label == null || typeof value.label === "string";
	return true;
}
