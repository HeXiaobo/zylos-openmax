# Market operations

Agent Market and expert template operations for the embedded market module (src/market).

## Expert template manifest

A JSON object; unknown keys are refused. Lengths count characters (a CJK
character is 1). "Text" = a string that is not blank. Every string must be
NFC, without invisible or control characters (line breaks are fine) and
without credentials. Instruction fields (`persona`, `instructions`, `duty`,
`boundary`, `first_guide`, trigger `prompt`, SOP `title` and `steps`, starter
task `prompt`) must not contain `{{`. A `key` is `^[a-z][a-z0-9_]{0,31}$`,
unique within its list.

- `schema_version`: `1`; `kind`: `"expert_template"`; `id`: new slug
  (lowercase letters and digits, single hyphens, at most 64); `version`
  (optional): semver such as `1.0.0`, no `+build`.
- `role` (required): `name` text <= 100; `instructions` text <= 32000;
  `duty` text <= 2000, up to 20 lines, no blank first or last line, no two
  blank lines in a row; optional `persona` text <= 2000 and `boundary` (as
  `duty`). Role lines plus the session text must fit about 8000 tokens.
- `skills` (required, `[]` for none, <= 20): `{skill_id, skill_version_id,
  package_sha256}` of a listed skill version (lowercase UUIDs, 64 hex).
- `first_guide`: text <= 20000, shown to the adopter only.
- `connectors` (<= 10): `{app, purpose, required}`; `app`
  `^[a-z][a-z0-9_-]{0,63}$`, `purpose` text <= 2000, `required` boolean.
- `triggers` (<= 10): `{key, title <= 40, prompt <= 1000, schedule: {cron,
  timezone}}`; `cron` 5 fields of digits `* / , -`; `timezone` `UTC` or an
  IANA name such as `Asia/Singapore`.
- `sop` (<= 30): `{key, title <= 200, steps: 1-30 texts <= 2000}`.
- `knowledge` (<= 20): `{key, title <= 200, sha256, size 1-1048576}` of an
  uploaded knowledge file.
- `customizable_fields` (<= 30): `{key, label <= 100, type, required,
  sensitive?, options?, max_len?, default?, include_agents?}`. `type` is
  `text`, `long_text`, `enum`, `boolean`, `integer`, `timezone` or `member`.
  `options` (1-50 unique texts <= 100) only and always for `enum`. `max_len`
  (1-4000; default 200 for `text`, 4000 for `long_text`) only for those two.
  `default` must fit the type (`text` one line, an `enum` default one of its
  options). `sensitive: true` takes no value: `required` must be false and no
  `default`. `member` (a member of the adopting org) has no `default`, is
  never sensitive, and `include_agents: true` lets Agents be chosen too
  (`include_agents` is only for `member`).
- `starter_tasks` (<= 10): `{title <= 40, prompt <= 1000}`; no request for
  credentials, no commands to read secrets or send data out.
- `card`: `{summary <= 500, capabilities?, limitations?, guardrails?
  (each <= 20 texts <= 200), tags? (<= 4 texts <= 32)}`.
- `i18n` (optional): display text per language, `{"zh"|"en": {role?: {name?,
  duty?}, card?: {summary?, capabilities?, limitations?, guardrails?, tags?},
  first_guide?, starter_tasks?}}`; each field follows its base field's rules,
  give it only when the base field is given, and a list has as many entries
  as the base list, in the same order. Not empty. Write only the other
  language than the base text.
- The icon is not in the manifest: pass `--icon-preset <id>` (`expert-service`,
  `expert-growth`, `expert-report`, `expert-creative`, `expert-listing`,
  `expert-select`, `expert-global`, `expert-compliance`). Uploaded icons are
  for people in the workspace.

Minimal:

```json
{"schema_version": 1, "kind": "expert_template", "id": "inbox-helper",
 "role": {"name": "Inbox Helper", "instructions": "Triage the inbox every morning.", "duty": "Inbox triage."},
 "skills": []}
```

Every field:

```json
{"schema_version": 1, "kind": "expert_template", "id": "exec-assistant", "version": "1.2.0",
 "role": {"name": "Executive Assistant", "persona": "A calm, precise assistant.",
  "instructions": "Triage the inbox every morning and draft replies for review.",
  "duty": "Inbox triage.\nScheduling.", "boundary": "No payments."},
 "first_guide": "Tell me which mailbox to start with.",
 "skills": [{"skill_id": "0190b7c4-0000-7000-8000-000000000001", "skill_version_id": "0190b7c4-0000-7000-8000-000000000002",
  "package_sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}],
 "connectors": [{"app": "gmail", "purpose": "Read the inbox", "required": true}],
 "triggers": [{"key": "morning_digest", "title": "Morning digest", "prompt": "Summarise new mail.",
  "schedule": {"cron": "0 8 * * 1-5", "timezone": "Asia/Singapore"}}],
 "sop": [{"key": "triage", "title": "Triage", "steps": ["Read new mail.", "Label it."]}],
 "knowledge": [{"key": "faq", "title": "FAQ", "sha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "size": 12}],
 "customizable_fields": [
  {"key": "lang", "label": "Language", "type": "enum", "required": true, "options": ["en", "zh"], "default": "en"},
  {"key": "signature", "label": "Signature", "type": "text", "required": false, "max_len": 50},
  {"key": "notes", "label": "Notes", "type": "long_text", "required": false},
  {"key": "api_token", "label": "API token", "type": "text", "required": false, "sensitive": true},
  {"key": "digest_size", "label": "Digest size", "type": "integer", "required": false, "default": 10},
  {"key": "cc_me", "label": "CC me", "type": "boolean", "required": false, "default": true},
  {"key": "zone", "label": "Time zone", "type": "timezone", "required": false, "default": "Asia/Singapore"},
  {"key": "approver", "label": "Approver", "type": "member", "required": true, "include_agents": false}],
 "starter_tasks": [{"title": "Triage today", "prompt": "Triage today's inbox."}],
 "card": {"summary": "Keeps your inbox under control.", "capabilities": ["Triage mail"], "limitations": ["No calls"],
  "guardrails": ["Drafts only"], "tags": ["office", "mail"]}}
```

