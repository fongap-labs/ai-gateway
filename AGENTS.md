# Agent Guide

Follow the central rules in [Action Worker AGENTS.md](https://github.com/fongap-labs/action-worker/blob/main/AGENTS.md); central rules and machine-executable policy win on conflict.

Project facts live in `docs/`; protected branches require PRs. Interfaces, comments and logs use English; maintenance documents use Simplified Chinese. Upstream calls use physical model IDs; fallback stays inside the gateway. Preserve streaming, scheduling, cooldown and token metering contracts. Maintain one current contract and do not restore retired shims. Report verification honestly and never leak credentials.
