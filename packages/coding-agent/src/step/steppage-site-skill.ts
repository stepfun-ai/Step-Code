/**
 * The StepPage plugin's site skill, embedded so the binary ships it without the
 * source tree. It mirrors `plugins/steppage/skills/steppage-site/SKILL.md`
 * byte for byte; `test/step-plugins.test.ts` fails when the two drift.
 */
export const STEPPAGE_SITE_SKILL_MD = `---
name: steppage-site
description: Build a static web page or small static site (HTML, CSS, JS) in the current workspace and publish it to a public URL with StepPage, or update, rename, roll back or delete a site already published there. Use when the user wants a page online, a shareable link to a page, or static files deployed or published, or picked the 站点 (Site) plugin.
---

# StepPage site

Publish static pages to StepPage, StepFun's page hosting, with the StepPage MCP tools. They are
published as \`steppage__steppage__<tool>\`: \`page_deploy\`, \`page_list_sites\`, \`page_get_site\`,
\`page_list_versions\`, \`page_update_site\`, \`page_rollback\`, \`page_preview_mint\` and
\`page_delete_site\`. When none of them is available, say that the StepPage plugin is not connected
(sign in to Step, or enable StepPage in Settings › Plugins) and stop; never publish another way.

A published site is public: anyone with its URL can open it. Never put secrets, keys, personal data
or internal documents into a site.

## Decide what is asked

- **New site** (the default): build a page from the request and publish it.
- **Update a site**: the message names a site ID (\`站点 ID …\`, \`site …\`), its URL or its name. Find
  it with \`page_get_site\`, or \`page_list_sites\` to match a name or URL. When the site no longer
  exists, stop and say so; an update never creates a replacement site.
- **Preview only**: the user says 仅预览, 只预览, 先不发布, 暂缓发布, "preview only", "don't publish"
  or similar. Deploy with \`goLive: false\`, give the preview URL and say the live site is unchanged.
- **Manage**: rename with \`page_update_site\` (\`name\`), roll back with \`page_list_versions\` then
  \`page_rollback\` (\`version\`), delete with \`page_delete_site\` only when the user asks for exactly
  that. Deleting is permanent; confirm the site with the user first unless they named it.

## Build

1. Work in the current workspace. A new site gets one folder named after it in kebab-case, for
   example \`./mountain-cafe/\`; reuse an existing folder only when the user points at it. Write
   nothing outside the workspace.
2. Keep it static: \`index.html\` at the folder root, relative paths for local assets, no server code.
   Prefer one self-contained \`index.html\` with inline CSS and JS for a single page; it previews and
   edits reliably. When the project already has a build step, build it and publish the output folder,
   not the sources.
3. Make it good: responsive on phone and desktop, real content derived from the request instead of
   placeholder text, a \`<title>\` and meta description, readable contrast and image alt text. Use
   only assets you create or that are free to use.
4. Name a new site from the request: short and specific, at most 32 tokens (about 6–12 Chinese
   characters or 2–5 English words), such as 「山间来信咖啡馆」. Only a new site takes a name; an
   update keeps the site's name.

## Publish

1. New site: call \`page_deploy\` with \`path\` set to the folder's absolute path, \`name\` set to the
   site name, and \`goLive: true\` (\`false\` for preview only).
2. Update: start from the sources of the site's live version, then call \`page_deploy\` with \`path\`,
   \`site\` set to the site ID, and \`goLive: true\`. The URL stays the same and the new version goes
   live. Where the sources are:
   - The message names the local folder the site was published from (\`本地目录 /…\`) and it exists:
     apply the change there. When that project has a build step, build it and publish the output
     folder.
   - The message adds \`线上版本并非从此目录发布\`: the live version came from elsewhere (a rollback,
     or a deploy from another folder), so the folder may be out of date. Compare it with the live
     page; when they differ, tell the user what differs and ask which to start from before
     changing anything.
   - No folder is named, or it no longer exists: use the folder this site was published from when
     the conversation or the workspace shows it; otherwise download the live URL's \`index.html\`
     and the relative assets it references into a fresh folder.
3. A failed deploy leaves the live version as it was. Report the error, fix its cause (a missing
   \`index.html\`, an unsupported or oversized file) and retry once; do not loop.
4. A successful \`page_deploy\` answers \`siteId\`, \`versionId\`, \`previewUrl\` and, when it went live,
   \`liveUrl\`: that is the result, so do not call other tools to confirm it. Site and version IDs are
   long digit strings: pass them as JSON strings (a JSON number loses digits), copied exactly from
   the tool output that returned them.

## Report

Answer in the user's language with the site name, the public URL (\`liveUrl\`, or the \`previewUrl\`
and that the site is not published yet), the site ID, and the local folder holding the files.
Close with one line on how to change it later: describe the change in a new message, or use
通过会话修改 in the 站点 panel. Do not paste the page source back.
`;
