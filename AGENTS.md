# Agent Guide

This file is the single authoritative source of shared organization rules and is distributed verbatim to the root `AGENTS.md` of every governed repository. Central updates are propagated automatically; downstream copies must match this file exactly.

## General Rules

- Read relevant policies, source and existing callers before fixing root causes; delete superseded implementations.
- Keep checks proportional to actual risk. Verify runtime behavior, security boundaries, data integrity, released artifacts and compatibility; never measure success by the number of documents, tests or contracts.
- Maintain one authoritative rule and implementation. Define cross-repository rules in Action Worker and call them from thin downstream workflows.
- Maintenance, CI, test, refactor and documentation changes do not require `CHANGELOG.md` updates; release notes cover user-visible features and bug fixes only.
- PR and commit titles use `<feat|fix|chore>(optional-scope): English summary`; bodies use concise Chinese and state the change and verification, with risks or blockers only when present.
- Keep released `CHANGELOG.md` history unchanged and add eligible entries only under `[Unreleased]`. Task handoff files contain active work only; remove items after verified completion and preserve each repository's schema.
- Use PRs for protected branches. Never fabricate verification results, authorship or credentials; isolate inaccessible external dependencies honestly.
- Run checks directly related to the change and report actual results. Never bypass required security or runtime checks to produce a green gate.
- After reading this file, read `docs/PROJECT_POLICY.md` in the current repository for repository-specific rules. It supplements but never overrides this file. If a local policy conflicts with this file, stop and require manual confirmation; the conflict must be annotated in bold red in `docs/PROJECT_POLICY.md` before resolution. Do not diverge this shared file.

## Document Language

- Machine-read documents (`AGENTS.md`, `CLAUDE.md`, `docs/PROJECT_POLICY.md`, `SKILL.md`, contracts, policies, JSON, YAML, scripts and CI configuration) must be English-only.
- Human-read documents (`README.md`, other `docs/` and maintenance notes) use Simplified Chinese. Commit bodies use Chinese; PR titles, code, interfaces and logs use English.

## Branch Rules

Branch names come solely from `repositories` in `policies/rulesets.json`: each repository declares `default_branch` and `governed_branches`, with frozen `line_id`, `release_id` and publishable `channels` per branch. Status contexts are declared per repository and branch in `policies/gate-contract.json`. The engine reads policy at runtime and does not hardcode branch counts, names or channel ownership; adding, removing or renaming governed branches requires only policy changes, no code change or engine rebuild.

`stable` and `beta` are channels a branch can carry, not branch identities; one branch may carry both. Releases must explicitly specify source branch, version and channel, validated by `release_id + source_branch + channel + version + tag + commit`, never inferred from branch name or the target repository's default branch. Tags use the `release_id` prefix: no branch segment on the default branch, frozen `line_id` on non-default branches. Historical tags and releases remain unchanged; new releases never reuse old version numbers. Historical `legacy` branches are protected by declarative freeze rules.

## Repository Rules

- Action Worker hosts organization-wide CI, build, test, packaging, release and task scheduling; it does not host downstream product business logic.
- Cross-repository calls use thin workflow configurations; product repositories keep their own source, compatibility interfaces and build configuration.
- Target stack is **Rust + TypeScript** (strict): TypeScript / Node.js for UI, orchestration, API/gateway, MCP, plugins and cross-platform engineering/CI scripts; Rust for performance-sensitive paths, low-level system capabilities, security cores and zero-runtime-dependency single-file cross-platform tools.
- Additions are strictly controlled; legacy code migrates incrementally with zero breakage and no performance regression. Avoid specialized languages and prefer cross-platform reuse. Do not add a third language without clear performance, distribution or low-level benefit, and do not rewrite simple glue in Rust. Public scripts use Node built-ins and Web standards; OS-specific implementations are confined to thin adapters.

## Security and Compatibility

- Repository, source and target branch, current commit, visibility and permissions must be verified through trusted GitHub status.
- Write tokens follow least repository and permission scope; audit and status evidence bind to a specific repository and commit.
- Changes must not break public interfaces, artifact formats, data safety or downstream workflow compatibility.
- Machine-executable policy wins on conflict; documents stay short and match actual implementation.

## Collaboration Rules

- Work to the task's requirements without adding extra gates or processes.
- When explaining design intent, inspect git commit / PR history; state clearly when the history does not say.
- Keep PR descriptions concise; omit empty sections, routine process and logs.
- Run checks directly related to the change and report actual results. Never bypass required security or runtime checks to produce a green gate.

## Controlled Learning Loop

- Handle failures as root cause -> lesson candidate -> deterministic verification -> reviewed adoption -> periodic cleanup. Prefer regression tests or gate checks over long documents.
- General lessons belong in central governance; project-specific lessons stay in the owning repository. One topic per file, plain link indexes, no full transcripts, long logs, secrets or private data.
- AI-extracted lessons are candidates only and must never directly modify high-risk governance rules; require reproducible positive and negative cases before adoption.
