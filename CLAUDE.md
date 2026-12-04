# CLAUDE.md

Development guidelines for zylos-openmax.

## Project Conventions

- **ESM only** — Use `import`/`export`, never `require()`. All files use ES Modules (`"type": "module"` in package.json)
- **Node.js 20+** — Minimum runtime version, use native `fetch` for HTTP requests
- **Zero unnecessary dependencies** — HTTP via native fetch, only `ws` for WebSocket and `dotenv` for env loading
- **Conventional commits** — `feat:`, `fix:`, `chore:`, `docs:`, `refactor:`, `test:`

## Architecture

This is a **workspace integration plugin** for the Zylos agent ecosystem.

### Communication Module (PM2 service)

- `src/comm-bridge.js` — Entry point, WebSocket connection to cws-comm, bridges messages to C4
- `src/lib/ws.js` — WebSocket connection management (reconnect, heartbeat, message dispatch)
- `src/lib/message.js` — Message parsing and formatting (COCO Message → C4 format)
- `src/lib/media.js` — Media file download and upload
- `src/lib/config.js` — Configuration loader with hot-reload
- `src/lib/client.js` — Shared HTTP client (native fetch + auth)
- `scripts/send.js` — C4 standard outbound interface

### Service CLIs (stateless, JSON in/out)

- `src/cli/tm.js` — Task Management operations
- `src/cli/kb.js` — KnowledgeBase operations
- `src/cli/as.js` — ArtifactStore operations
- `src/cli/comm.js` — Communication operations (proactive messaging)
- `src/cli/core.js` — Organization/team/agent queries
- `src/cli/conn.js` — Connection management (cws-connect via BFF)
- `src/cli/channel.js` — In-chat Agent IM-channel connection (QR + background status)
- `src/cli/usage.js` — Organization usage API (dedicated usage credential)
- `src/cli/billing.js` — Read-only credit/plan/spend answers for org Owner/admin askers (initiator gate)

All CLIs follow the same pattern: `node <cli>.js <command> '<json>'`, output JSON to stdout, errors to stderr with exit code 1.

### Skill Layer (progressive loading)

- `SKILL.md` — Layer 1+2 core: classification, flow skeletons, hard rules and a pointer (with its read trigger) to every reference (always loaded; body kept under ~26K characters by `src/lib/skill-slim-coverage.test.js`)
- `references/*.md` behavioral references (`reply-cards`, `session-groups`, `conn-guardrails`, `message-context`, `task-lifecycle`, `common-mistakes`, `access-control`, `onboarding-lead`, `automation-*`) — the detailed rules, loaded when the core says so
- `references/*-operations.md` — Layer 3: per-service operation guides (loaded on demand)
- New behavioral detail goes into the matching reference, not SKILL.md; only a hard rule or a routing trigger belongs in the core

### Skill authoring rules (mandatory — read before editing SKILL.md or references/)

Full rules: [docs/skill-design/skill-authoring-rules.md](docs/skill-design/skill-authoring-rules.md). In short:

- **Never describe a new or changed behavior in SKILL.md.** SKILL.md is loaded on every message; put the description, steps, examples and edge cases in the reference that owns the topic (table in the rules doc), or a new reference.
- SKILL.md may only gain a hard rule (🔴 / HARD RULE), a routing trigger ("🔴 Before X, read [Name](references/x.md)."), or a change to classification / New-Issue Intake / automation routes — each as one short line.
- The SKILL.md body budget is 26,000 characters (`src/lib/skill-slim-coverage.test.js`), and it is nearly full: a new core line must be paid for by shortening or moving core text. Never raise the budget without the owner's explicit approval.
- A new reference follows section 3 of the rules doc for its kind: a behavior reference split out of SKILL.md needs the four-part `##` header, an index row, a 🔴 read trigger and a `SPLIT` entry; a new `<service>-operations.md` keeps the bold operation-guide header and its index name; a sub-document loaded by another reference needs the parent's link and its index name. Index rows and read triggers count against the budget. Existing files are not affected.
- A PR that changes the SKILL.md body states its size before/after (counted as in the rules doc: JS `length` of the body after the frontmatter) and why each added line cannot live in a reference; reviewers treat a violation as blocking.

### Team Ownership

Each service team contributes a pair of files: `src/cli/xx.js` + `references/xx-operations.md`.

## Release Process

Every release PR must update these three files in the same commit:

- `package.json` — `version` field
- `SKILL.md` — frontmatter `version`
- `CHANGELOG.md` — new version entry describing the changes

## References

- [DESIGN.md](./docs/DESIGN.md) — Full architecture documentation
- [zylos-lark](../zylos-lark/) — Reference implementation for communication plugin pattern
- [Agent Skill Spec](../cws-work/docs/skill-design/agent-skill-spec.md) — Behavioral specification
- [KB/AS Operations Reference](../cws-work/docs/skill-design/kb-as-operations-reference.md) — KB/AS operation patterns
