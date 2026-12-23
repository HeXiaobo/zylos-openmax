import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';

import { formatInboundForC4 } from './message.js';

// These tests guard the shipped instructions. The Agent applies them in conversation.
const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const flat = text => text.replace(/\s+/g, ' ');
const skill = read('../../SKILL.md');
const taskLifecycle = read('../../references/task-lifecycle.md');

function section(source, from, to) {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start + from.length);
  assert.ok(start >= 0 && end > start, `missing section: ${from}`);
  return source.slice(start, end);
}

const trigger = section(skill, '**Trigger (do this for every message)**', '### New-Issue Intake');
const intake = section(skill, '### New-Issue Intake', '### Simple Task Flow');

for (const prompt of [
  '帮我做一份竞品调研报告，周五给我',
  '这个需求拆给几个 Agent 一起做',
  '整理一份接入方案，下周评审',
  '把这个 bug 修了提个 PR，要 X 团队 review',
]) {
  test(`works directly on 「${prompt}」 with an optional tracking offer`, () => {
    assert.ok(trigger.includes(`| 「${prompt}」 | Do it directly, with at most the one-line tracking offer |`));
  });
}

test('no shipped instruction requires new-Issue intake by default', () => {
  const references = readdirSync(new URL('../../references/', import.meta.url))
    .filter(name => name.endsWith('.md'));
  const inbound = formatInboundForC4({ type: 'dm', id: 'cv-1' }, { displayName: 'Alice' }, { content: 'hi' }, [], {});
  const instructions = [skill, ...references.map(name => read(`../../references/${name}`)), inbound];
  assert.doesNotMatch(flat(instructions.join('\n')),
    /complete New-Issue Intake before|Applies only to new \*\*cross-team or cross-time work\*\*|spans time[^.]*sends it through intake/i);
});

test('the human explicitly opts in and the intake card asks only about a missing Project', () => {
  assert.match(intake, /Applies only after the human explicitly asks to create an Issue or track the work\./);
  assert.match(intake, /The intake is its own card\.\*\* It holds only the Project question\./);
  assert.ok(trigger.includes('| 「建个 Issue 跟踪这个」 | Run intake and ask only about the Project if it is missing |'));
  assert.match(trigger, /Never call `issue\.create` on your own initiative\./);
  assert.match(taskLifecycle, /run intake only after the human explicitly asks for an Issue/);
  assert.match(taskLifecycle, /^Run New-Issue Intake after the human asks for an Issue\./m);
  assert.doesNotMatch(intake, /ask whether to create an Issue/i);
  assert.match(skill, /^### Simple Task Flow \(Issue-backed(?![^\n]*due Friday)[^\n]*\)$/m);
});

test('an Agent can dispatch work directly', () => {
  assert.match(trigger, /\*\*Work dispatched by another Agent\*\* → in a topic, group or DM, start without an Issue, Blueprint or Task\./);
});

test('direct work preserves the existing-Issue route', () => {
  assert.match(trigger, /\*\*Work, of any size\*\* → do it in the conversation without an intake card[\s\S]*\*\*Work that references an existing Issue\*\* → read and continue that Issue's existing lifecycle; do not run new-Issue intake and do not create a duplicate Issue\./);
});

test('automation form handoffs take precedence over the opt-in intake', () => {
  const routes = flat(section(skill, '### Automation creation form handoff', '### Automation execution and follow-up'));
  assert.match(routes, /\[Automation Update\]\(references\/automation-update.md\) before generic Issue intake/);
  assert.match(routes, /\[Automation Creation\]\(references\/automation-creation.md\) first\. That workflow takes precedence over generic task registration/);
  assert.match(trigger, /after the automation routes above, apply these rules/);
});

for (const path of ['../../SKILL.md', '../../references/reply-cards.md']) {
  test(`the tracking offer in ${path} is plain text and work continues`, () => {
    assert.match(flat(read(path)), /\*\*Tracking offer exception\.\*\* In any work reply, the single optional line 「需要的话我建 Issue 跟踪」 is plain text\. Offer tracking without a question, card or list of options, and keep working without waiting for an answer\./);
  });
}

test('the card content rule also keeps the tracking offer out of cards', () => {
  assert.match(read('../../references/reply-cards.md'),
    /\*\*A card asks only about its content\.\*\*[^\n]*In any work reply, the optional one-line tracking offer is plain text\. Offer tracking without a question, card or list of options, and keep working without waiting for an answer\./);
});

test('SKILL.md links every reference the intake and flow rules moved to (#868)', () => {
  for (const name of ['reply-cards.md', 'message-context.md', 'task-lifecycle.md', 'common-mistakes.md']) {
    assert.ok(skill.includes(`](references/${name})`), `SKILL.md does not link ${name}`);
  }
  assert.ok(skill.includes('### Simple Task Flow') && skill.includes('### Complex Task Flow'), 'flow headings stay in the core');
});
