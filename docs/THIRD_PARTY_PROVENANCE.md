# Third-party provenance

This file records the review boundary for source and example material that mentions
an external model vendor or imports an external package.

| Material | Decision | Provenance / license | Review owner |
| --- | --- | --- | --- |
| `packages/coding-agent` ACP server mode and subagent client (`@agentclientprotocol/sdk`) | Retained | `@agentclientprotocol/sdk` 1.4.0 (Apache-2.0, `https://github.com/agentclientprotocol/typescript-sdk`), registry-pinned external dependency for the public Agent Client Protocol adapter; no vendor code is copied into this repository. | Step Harness maintainers |
| `packages/providers` Google Generative AI adapter (`@google/genai`) | Retained | `@google/genai` 2.32.0 (Apache-2.0), registry-pinned external dependency for the public Google Generative AI wire protocol adapter; no vendor code is copied into this repository. The tarball's only install-time hook is a no-op `preinstall` echo (`prepare` runs for git/local installs only) and installs run with `--ignore-scripts`. | Step Harness maintainers |
| `plugins/extension-creators/` and `packages/coding-agent/src/step/builtin-creator-skills.ts` | Retained | Adapted from `zai-org/ZCode` (`a9fe401eede6e6e5e01be9048679c206fe6f02d9`, MIT / Apache-2.0); upstream copyright, provenance, and both license texts are retained in `plugins/extension-creators/NOTICE.md`, `LICENSE-MIT.txt`, and `LICENSE-APACHE-2.0.txt`. | Step Harness maintainers |
| `packages/coding-agent/src/core/tool-search/` | Retained | Adapted from `zai-org/ZCode` (`82a618d43999f50b22115cfba5d602ec2c6b9e8b`, Apache-2.0); upstream copyright, source paths, and the license text are retained in `packages/coding-agent/src/core/tool-search/NOTICE.md` and `LICENSE-APACHE-2.0.txt`. | Step Harness maintainers |
| `packages/coding-agent/examples/extensions/sandbox/` | Retained | The example is project-authored glue code. Its declared `@anthropic-ai/sandbox-runtime` dependency is Apache-2.0 as recorded in the checked-in lockfile; the dependency remains external and is not copied into this repository. | Step Harness maintainers |
| Provider protocol and compatibility documentation under `packages/coding-agent/docs/` | Retained | Project-authored API documentation describing public protocol contracts. It contains no vendor system prompts, hidden tool schemas, OAuth client credentials, or copied session data. | Step Harness maintainers |
| `packages/coding-agent/examples/extensions/subagent/` | Retained | Project-authored generic workflow examples. The bundled prompts contain no vendor-specific system prompt, hidden tool schema, credential, or evaluation sample; model selection inherits the public Step model. | Step Harness maintainers |
| Vendor-specific custom provider and rules examples formerly under `packages/coding-agent/examples/extensions/custom-provider-*` and `claude-rules.ts` | Removed | Source, OAuth/client configuration, and compatibility behavior could not be independently proven to be distributable. | Step Harness maintainers |

Any new vendor adapter or example must add a row here with a verifiable upstream
license and an owner before it is included in a source or binary archive.
