import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const root = new URL('../../', import.meta.url);
const flat = path => readFileSync(new URL(path, root), 'utf8').replace(/\s+/g, ' ');

// A wording lock on the topic-title guidance (set once, only when the topic
// has none): it pins the text, not the rule's meaning or whether a model
// follows it.
test('topic titles are set once, only when the topic has none, and never retitled unasked', () => {
  const text = flat('references/comm-operations.md');
  for (const pattern of [
    /\*\*Only once, and only when the topic has no title yet\.\*\* After your first reply in a topic, read it first: `comm\.get_conversation \{"conversationId":"<topic id>"\}`/,
    /`title_set_by` is present \(`agent` or `user`\): the topic already has a title, set by an Agent \(you or another one\) or by a person\. Never change it, except on an explicit request/,
    /`title_set_by` is absent: nobody has set a title/,
    /read these fields at its top level \(there is no `\.data`\)/,
    /If `display_title` is the whole root message \(it equals `root_message\.preview`, nothing cut off\) and reads like the name of a subject \(e\.g\. "B Workflows"\), set nothing\./,
    /\*\*Never retitle on your own\.\*\* A topic that moves on to another subject keeps its title/,
    /someone in the topic asks for a new title \("rename this topic to X"\), or the group's owner gave you a title rule for that group/,
    /a requested title over 20 characters becomes its abbreviation/,
  ]) assert.match(text, pattern);
  assert.doesNotMatch(text, /again when the discussion clearly turns to a different subject|next clear change of subject/);
  assert.match(flat('SKILL.md'), /Title an untitled topic once, silently; retitle only if asked: \[comm operations\]\(references\/comm-operations\.md\)/);
});
