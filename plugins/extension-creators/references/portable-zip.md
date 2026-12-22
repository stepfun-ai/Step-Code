# Portable ZIP packages for Step Code

Use this reference when delivering a plugin or skill archive for import. Pack only the reviewed files of one resource, not the whole workspace.

## Archive layout

- **Plugin:** Put `step.plugin.json` and its declared files in one root. Import also accepts a single wrapper folder with the same layout.
- **Skill:** Put `SKILL.md` and its required references, scripts and assets in one root. A `.skill` archive uses ZIP format too. Deliver a standalone `SKILL.md` only when it needs no other files.
- On **every** platform, ZIP entry names use `/`, for example `skills/example-task/SKILL.md`. The importer rejects `\` in a stored name, even on Windows. Keep names relative and portable: no drive letters, leading slash, empty or `.`/`..` components, Windows reserved names, trailing dots/spaces, links, or duplicate names after case folding and Unicode normalization. Do not use an archiver that emits backslashes.
- Include only required regular files and their required license notices. Exclude credentials, private configuration, caches, `node_modules` and version-control data. Keep the output outside the source directory and do not overwrite an existing archive.
- Use an ordinary unencrypted ZIP (stored or deflated, no ZIP64). Upload limit: 32 MiB. Expanded limits: plugins 64 MiB and up to 6000 entries; skills 128 MiB and up to 16000 entries. A skill's `SKILL.md` must be at most 512 KiB.

## Make and reopen the archive

If Python 3 is already available, use its standard library as below. Run from the workspace and replace the example root, output and file list with the actual reviewed paths. For a skill, list `SKILL.md` and every required companion file instead. Other available tools are fine if they preserve the same stored names and layout.

```python
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

root = Path("plugins/example-helper").resolve(strict=True)
output = root.parent / "example-helper-0.1.0.zip"
files = [root / "step.plugin.json", root / "skills/example-task/SKILL.md"]
entries = [(path, path.relative_to(root).as_posix()) for path in files]
for path, name in entries:
    if path.resolve(strict=True) != path or not path.is_file() or "\\" in name:
        raise ValueError(f"Not a portable regular file: {name}")

with ZipFile(output, "x", compression=ZIP_DEFLATED, allowZip64=False) as archive:
    for path, name in entries:
        archive.write(path, arcname=name)

with ZipFile(output) as archive:
    stored = [entry.orig_filename for entry in archive.infolist()]
    if stored != [name for _, name in entries] or archive.testzip() is not None:
        raise ValueError("Archive entries or CRC do not match the expected package")
print(output)
```

Inspect the finished archive, including stored names, the expected root file and companions. Rebuild it if the names or contents do not match; never deliver a ZIP that failed these checks. When the target build's validator is available, check these exact bytes without installing: `readPluginZip` followed by `preparePluginPackage`, or `readPluginZip` with `SKILL_ARCHIVE_LIMITS` followed by `prepareSkillPackage`. Do not invent a CLI command for this. Archive inspection alone is not a product preflight, and preflight is not a successful import or run. Report each check separately. If you cannot produce and inspect a portable archive, deliver the source and mark packaging as pending.
