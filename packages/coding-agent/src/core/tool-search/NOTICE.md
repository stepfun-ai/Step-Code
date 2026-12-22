# Tool-search provenance and modifications

Copyright 2026 Z.AI Co., Ltd

Adapted from https://github.com/zai-org/ZCode/tree/82a618d43999f50b22115cfba5d602ec2c6b9e8b :

- apps/zcode-cli/packages/core/src/tool/deferred-call.ts
- apps/zcode-cli/packages/core/src/tool/search/contract.ts
- apps/zcode-cli/packages/core/src/tool/search/description.ts
- apps/zcode-cli/packages/core/src/tool/search/exposure.ts
- apps/zcode-cli/packages/core/src/tool/search/history.ts
- apps/zcode-cli/packages/core/src/tool/search/local-projection.ts
- apps/zcode-cli/packages/core/src/tool/search/mcp-diagnostics.ts
- apps/zcode-cli/packages/core/src/tool/search/search.ts

The upstream repository declares Apache-2.0 for first-party source in its root
`LICENSE`, which is retained verbatim here as `LICENSE-APACHE-2.0.txt`. The
upstream root `NOTICE.md` carries product-behaviour statements and a license
section, not copyright attribution notices, so no separate attribution text
needs to be copied; the license terms above remain the applicable ones.

Modified for Step Code: module boundaries, the deferred-tool admission result
shape, exposure and announcement inputs, MCP diagnostics wording, and the
session / MCP / provider contracts these helpers now target. The ranking
helpers, entry model and deferred-call admission rules are retained. Each ported
file carries a header naming the upstream file it came from. This notice records
source provenance, not an endorsement or runtime instruction.
