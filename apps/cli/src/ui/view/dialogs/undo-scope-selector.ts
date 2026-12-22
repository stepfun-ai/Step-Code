import type { PromptUndoScope } from "@step-harness/coding-agent";
import { DynamicBorder, getSelectListTheme } from "@step-harness/coding-agent";
import { Container, type SelectItem, SelectList, Text } from "@step-harness/pi-tui";

/**
 * The scope choice `/undo` asks when the turn changed tracked files. The
 * conversation rollback is the default; the file rollback is refused (and not
 * offered) when a command or unrecorded write touched the workspace.
 */
export class UndoScopeSelectorComponent extends Container {
	private readonly selectList: SelectList;

	constructor(
		options: {
			readonly fileCount: number;
			readonly blocked: readonly string[];
		},
		onSelect: (scope: PromptUndoScope | undefined) => void,
	) {
		super();
		this.addChild(new DynamicBorder());
		this.addChild(new Text("Undo the latest message", 1, 0));
		if (options.blocked.length) {
			this.addChild(
				new Text(`Files stay: ${options.blocked.slice(0, 3).join(", ")} cannot be reverted safely.`, 1, 0),
			);
		}
		const items: SelectItem[] = [
			{
				value: "conversation",
				label: "Conversation only (default)",
				description: "Remove the message and its reply; leave every file as it is",
			},
		];
		if (!options.blocked.length && options.fileCount > 0) {
			items.push({
				value: "files",
				label: `Conversation and ${options.fileCount} file${options.fileCount === 1 ? "" : "s"}`,
				description: "Also restore the files that turn changed",
			});
		}
		this.selectList = new SelectList(items, items.length, getSelectListTheme());
		this.selectList.onSelect = (item) => onSelect(item.value === "files" ? "files" : "conversation");
		this.selectList.onCancel = () => onSelect(undefined);
		this.addChild(this.selectList);
		this.addChild(new DynamicBorder());
	}

	getSelectList(): SelectList {
		return this.selectList;
	}
}
