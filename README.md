# `@elicollinson/solenoid-engine`

Headless TypeScript agent runtime shared by `solenoid-node` and `Solenoid-Assistant`:

- **Core loop (`./core`)**: streaming OpenAI-compatible & oMLX providers, multimodal messages, static system-prompt KV-cache prefix preservation + ephemeral `turnContext`, fail-closed screening & tool-output quarantine, and route fallback chains.
- **Harness (`./harness`)**: durable `Session` lifecycle, Phase 2 mid-turn interrupt checkpoints, lazy `open_tool_group` loading, first-class `SkillStore` + `open_skill` + `/<slug>` direct slash invocation, monotonically attenuated background subagents with deferred writes, and AG-UI 1.0 event encoding.
- **MCP (`./mcp`)**: lazy-pooled MCP tool loading.
- **Display & Config (`./display`, `./config`)**: shared formatting helpers and Zod settings schemas.

## Verification

```bash
bun install --frozen-lockfile
bun run verify
```
