# AI Gateway Project Policy

> **<span style="color:red">CONFLICT: No rule here may conflict with root AGENTS.md; any conflict requires manual confirmation and must be annotated here in bold red before resolution.</span>**

This file supplements the shared root AGENTS.md with AI Gateway-specific rules. It is machine-read and English-only; it never weakens or overrides AGENTS.md.

- Project facts live in docs/; protected branches require PRs.
- Upstream calls use physical model IDs; fallback stays inside the gateway.
- Preserve streaming, scheduling, cooldown and token metering contracts.
- Maintain one current contract and do not restore retired shims; never write or leak credentials.