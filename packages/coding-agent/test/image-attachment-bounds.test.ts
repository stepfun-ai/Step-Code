import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { imageAttachmentStore } from "../src/core/attachments/image-store.ts";

const roots: string[] = [];
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("rejects an attachment before reading when its declared bytes exceed the budget", () => {
	const root = mkdtempSync(join(tmpdir(), "step-image-bound-"));
	roots.push(root);
	const store = imageAttachmentStore(join(root, "attachments"));
	const image = store.save(PNG, "image/png");
	expect(() => store.readSync(image, image.attachment.bytes - 1)).toThrow(/byte limit/);
});

test("rejects a replaced attachment from descriptor metadata before allocating its bytes", async () => {
	const root = mkdtempSync(join(tmpdir(), "step-image-bound-"));
	roots.push(root);
	const store = imageAttachmentStore(join(root, "attachments"));
	const image = store.save(PNG, "image/png");
	writeFileSync(store.path(image), Buffer.alloc(1024));
	expect(() => store.readSync(image)).toThrow(/intact bounded regular file/);
	await expect(store.read(image)).rejects.toThrow(/intact bounded regular file/);
});
