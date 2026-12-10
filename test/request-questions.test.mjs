import { schema } from './helpers/host-schema.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MetadataStore } from '../server/metadata-store.js';
import * as requests from '../server/requests.js';
import { configHandlers } from '../server/handlers.js';
import { attachmentsInbox } from '../server/attachments.js';
import { workTools } from '../server/tools.js';
import { requestDisplay, questionCount } from '../public/request-state.js';
import { createWithTopic } from './helpers/destinations.mjs';
const createRequest = createWithTopic((...a) => requests.createRequest(...a));

const queen = '11111111-1111-4111-8111-111111111111';
const worker = '22222222-2222-4222-8222-222222222222';
const questions = [
  { id: 'branch', title: 'Which branch gets the fix?', body: 'Release is frozen on Friday.', options: [{ id: 'main', label: 'main (Recommended)' }, { id: 'release', label: 'release-4.2' }] },
  { id: 'flag', title: 'Ship behind a flag?', options: [{ id: 'yes', label: 'Yes (Recommended)', description: 'Off by default' }, { id: 'no', label: 'No' }] },
  { id: 'notes', title: 'Mention it in the release notes?', options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No (Recommended)' }] },
];
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-questions-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const metadata = new MetadataStore({ file: path.join(dir, 'metadata.json') });
  metadata.mutate(d => { d.cells.cell = { id: 'cell', taskId: 'task', enabled: true, queenSessionId: queen, queenGeneration: 1 }; });
  const members = new Map([[queen, { sessionId: queen, taskId: 'task' }], [worker, { sessionId: worker, taskId: 'task' }]]);
  const sent = [];
  const rt = { paths: { attachmentDir: dir, root: dir }, metadata, pendingParticipants: new Map(), changed() {}, snapshots: { graph: { beads: {} }, current: { error: 'Beads unavailable' } } };
  const host = { schema, stores: { hive: rt }, sessions: { get: id => members.get(id) }, tasks: { forSession: id => ({ taskId: members.get(id)?.taskId }) }, deliver: async (id, text) => { sent.push({ id, text }); return { mode: 'live' }; } };
  rt.host = host;
  return { rt, host, sent, create: (caller = worker, args = {}) => createRequest(rt, host, caller, { title: 'Importer release plan', body: 'Three independent choices for the importer fix.', questions, ...args }) };
}
const rev = r => ({ revision: r.revision, route_revision: r.routeRevision });

test('a multi-question request is one item: one message, one count, the questions listed for the queen', async t => {
  const f = fixture(t), r = await f.create();
  assert.deepEqual(r.questions.map(q => q.id), ['branch', 'flag', 'notes']);
  assert.deepEqual(r.options, []);
  assert.equal(r.questions[0].body, 'Release is frozen on Friday.');
  const doc = f.rt.metadata.read();
  assert.equal(doc.conversation.cell.filter(m => m.requestId === r.id).length, 1);
  assert.equal(questionCount(r), '3 questions');
  assert.match(f.sent[0].text, /3 questions:\n1\. Which branch gets the fix\? \[branch\]\n {3}Release is frozen on Friday\.\n {3}- main: main \(Recommended\)/);
  assert.match(f.sent[0].text, /answers: one entry per question/);
});

test('single-question requests are stored without a questions field', async t => {
  const f = fixture(t), r = await f.create(worker, { questions: undefined, options: [{ id: 'a', label: 'A (Recommended)' }, { id: 'b', label: 'B' }] });
  assert.equal('questions' in r, false);
  assert.equal('questions' in f.rt.metadata.read().requests[r.id], false);
  assert.equal(questionCount(r), '');
});

test('questions are validated: 2-4, unique ids, 2-6 options, exactly one recommended, no top-level options or approvals', async t => {
  const f = fixture(t);
  await assert.rejects(f.create(worker, { questions: [questions[0]] }), /Invalid questions/);
  await assert.rejects(f.create(worker, { questions: [...questions, { ...questions[0], id: 'd' }, { ...questions[0], id: 'e' }] }), /Invalid questions/);
  await assert.rejects(f.create(worker, { questions: [questions[0], { ...questions[1], id: 'branch' }] }), /used twice/);
  await assert.rejects(f.create(worker, { questions: [questions[0], { ...questions[1], options: [{ id: 'x', label: 'Only (Recommended)' }] }] }), /2-6 options/);
  await assert.rejects(f.create(worker, { questions: [questions[0], { ...questions[1], options: [{ label: 'A' }, { label: 'B' }] }] }), /exactly one .*it has 0/);
  await assert.rejects(f.create(worker, { questions: [questions[0], { ...questions[1], options: [{ label: 'A (Recommended)' }, { label: 'B (recommended)' }] }] }), /exactly one .*it has 2/);
  await assert.rejects(f.create(worker, { options: [{ label: 'A' }, { label: 'B' }] }), /no top-level options/);
  await assert.rejects(f.create(worker, { kind: 'approval' }), /Approvals ask one question/);
  await assert.rejects(f.create(worker, { kind: 'approval', subject_pin: { kind: 'document', path: 'doc.md', revision: '1' } }), /Approvals ask one question/);
  const decision = await f.create(worker, { kind: 'decision' });
  assert.equal(decision.kind, 'decision');
});

test('human answers each question once; the requester gets every answer in one delivery', async t => {
  const f = fixture(t), r = await f.create();
  const fw = await requests.forwardRequest(f.rt, f.host, queen, { request_id: r.id, ...rev(r) });
  const before = f.sent.length;
  const answers = [{ question_id: 'branch', option_id: 'release', text: 'Customers are on 4.2' }, { question_id: 'notes', text: 'Only in the internal notes' }];
  const done = await requests.humanAnswer(f.rt, f.host, { request_id: r.id, ...rev(fw), answers, receipt: 'r1' });
  assert.deepEqual(done.answer.answers, [
    { questionId: 'branch', optionId: 'release', text: 'Customers are on 4.2' },
    { questionId: 'flag', optionId: null, text: null },
    { questionId: 'notes', optionId: null, text: 'Only in the internal notes' },
  ]);
  assert.equal(done.answer.optionId, null);
  assert.equal(done.answer.text, null);
  const deliveries = f.sent.slice(before);
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].id, worker);
  assert.match(deliveries[0].text, /^\[Hive request hreq_[0-9a-f]+: answered by human\] Importer release plan\n1\. Which branch gets the fix\? \[branch\]\n {3}Choice: release-4\.2 \(release\)\n {3}Note: Customers are on 4\.2\n2\. Ship behind a flag\? \[flag\]\n {3}Skipped: not answered\.\n3\. Mention it in the release notes\? \[notes\]\n {3}Answer: Only in the internal notes\n/);
  assert.match(deliveries[0].text, /Skipped questions were not answered/);
  const again = await requests.humanAnswer(f.rt, f.host, { request_id: r.id, ...rev(fw), answers, receipt: 'r1' });
  assert.equal(again.id, r.id);
  assert.equal(f.sent.length, before + 1);
  const mine = requests.listMine(f.rt, f.host, worker);
  assert.equal(mine[0].answer.answers.length, 3);
});

test('multi-question answers are validated', async t => {
  const f = fixture(t), r = await f.create();
  const fw = await requests.forwardRequest(f.rt, f.host, queen, { request_id: r.id, ...rev(r) });
  const answer = (extra, receipt) => requests.humanAnswer(f.rt, f.host, { request_id: r.id, ...rev(fw), receipt, ...extra });
  await assert.rejects(answer({ option_id: 'main' }, 'a'), /Answer each one in answers/);
  await assert.rejects(answer({ text: 'All yes' }, 'b'), /Answer each one in answers/);
  await assert.rejects(answer({}, 'c'), /answers/);
  await assert.rejects(answer({ answers: [{ question_id: 'flag' }] }, 'd'), /at least one question, or dismiss/);
  await assert.rejects(answer({ answers: [{ question_id: 'nope', text: 'x' }] }, 'e'), /not a question/);
  await assert.rejects(answer({ answers: [{ question_id: 'flag', option_id: 'main' }] }, 'f'), /not one of "flag"/);
  await assert.rejects(answer({ answers: [{ question_id: 'flag', text: 'a' }, { question_id: 'flag', text: 'b' }] }, 'g'), /twice/);
  await assert.rejects(answer({ answers: [{ question_id: 'flag', text: 'x'.repeat(4001) }] }, 'h'), /4000/);
  const single = await f.create(worker, { questions: undefined, title: 'One', new_topic: { title: 'One', reason: 'Test.' } });
  const sf = await requests.forwardRequest(f.rt, f.host, queen, { request_id: single.id, ...rev(single) });
  await assert.rejects(requests.humanAnswer(f.rt, f.host, { request_id: single.id, ...rev(sf), receipt: 'i', answers: [{ question_id: 'x', text: 'y' }] }), /only for requests with several questions/);
});

test('the queen answers within its authority with answers; replay is idempotent', async t => {
  const f = fixture(t), r = await f.create();
  const args = { request_id: r.id, ...rev(r), answers: [{ question_id: 'flag', option_id: 'yes' }] };
  const done = await requests.answerRequest(f.rt, f.host, queen, args);
  assert.equal(done.answer.author, 'queen');
  assert.deepEqual(done.answer.answers.map(a => a.optionId), [null, 'yes', null]);
  assert.match(f.sent.at(-1).text, /answered by queen\][\s\S]*Choice: Yes \(Recommended\) \(yes\)/);
  const count = f.sent.length;
  assert.equal((await requests.answerRequest(f.rt, f.host, queen, args)).id, r.id);
  assert.equal(f.sent.length, count);
});

test('forwarding rewrites individual questions; a worker revision makes the rewrite stale', async t => {
  const f = fixture(t), r = await f.create(worker, { dedupe_key: 'plan' });
  await assert.rejects(requests.forwardRequest(f.rt, f.host, queen, { request_id: r.id, ...rev(r), questions: [{ id: 'nope', title: 'x' }] }), /not a question/);
  const fw = await requests.forwardRequest(f.rt, f.host, queen, { request_id: r.id, ...rev(r), title: 'Importer fix: three choices', questions: [{ id: 'branch', title: 'Where should the fix go first?' }] });
  const shown = requestDisplay(fw);
  assert.equal(shown.rewritten, true);
  assert.equal(shown.title, 'Importer fix: three choices');
  assert.equal(shown.questions[0].title, 'Where should the fix go first?');
  assert.equal(shown.questions[0].body, 'Release is frozen on Friday.');
  assert.equal(shown.questions[1].title, 'Ship behind a flag?');
  assert.equal((await requests.forwardRequest(f.rt, f.host, queen, { request_id: r.id, ...rev(r), title: 'Importer fix: three choices', questions: [{ id: 'branch', title: 'Where should the fix go first?' }] })).revision, fw.revision);
  const notices = f.sent.length;
  const revised = await f.create(worker, { dedupe_key: 'plan', questions: [questions[0], questions[1]] });
  assert.equal(revised.id, r.id);
  assert.equal(revised.questions.length, 2);
  assert.ok(revised.contentRevision > fw.contentRevision);
  assert.equal(requestDisplay(revised).rewritten, false);
  assert.equal(requestDisplay(revised).questions[0].title, 'Which branch gets the fix?');
  assert.match(f.sent.at(-1).text, /Your rewrite describes an earlier version/);
  assert.ok(f.sent.length > notices);
  const same = await f.create(worker, { dedupe_key: 'plan', questions: [questions[0], questions[1]] });
  assert.equal(same.revision, revised.revision);
  await assert.rejects(requests.humanAnswer(f.rt, f.host, { request_id: r.id, ...rev(fw), receipt: 'old', answers: [{ question_id: 'branch', option_id: 'main' }] }), /changed/);
});

test('the browser answer frame carries answers through to the request', async t => {
  const f = fixture(t), r = await f.create();
  const fw = await requests.forwardRequest(f.rt, f.host, queen, { request_id: r.id, ...rev(r) });
  const handle = configHandlers.find(x => x.type === 'hive-request-answer');
  const replies = [];
  await handle.handler({ request_id: r.id, ...rev(fw), receipt: 'ui-1', answers: [{ question_id: 'branch', option_id: 'main' }, { question_id: 'flag', option_id: 'no' }] }, f.host, frame => replies.push(frame));
  assert.equal(replies.at(-1)?.ok, true, JSON.stringify(replies.at(-1)));
  assert.deepEqual(f.rt.metadata.read().requests[r.id].answer.answers.map(a => a.optionId), ['main', 'no', null]);
});

test('tool schemas accept questions, answers and question rewrites', () => {
  const tool = name => workTools.find(t => t.name === name).inputSchema({ host: { schema } });
  const ask = tool('hive_request_input');
  assert.equal(ask.safeParse({ title: 't', body: 'b', thread_id: 'thr_000000000000', questions }).success, true);
  assert.equal(ask.safeParse({ title: 't', body: 'b', questions: [...questions, questions[0], questions[0]] }).success, false);
  assert.equal(tool('hive_answer_request').safeParse({ request_id: 'hreq_000000000000', revision: 1, route_revision: 1, answers: [{ question_id: 'flag', option_id: 'yes', text: 'ok' }] }).success, true);
  assert.equal(tool('hive_forward_request').safeParse({ request_id: 'hreq_000000000000', revision: 1, route_revision: 1, questions: [{ id: 'flag', body: 'Plain words' }] }).success, true);
  const description = workTools.find(t => t.name === 'hive_request_input').description;
  assert.match(description, /one decision per question/i);
  assert.match(description, /Bundle only questions whose answers do not depend on each other/);
  assert.match(description, /waits for that answer/);
});

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nGQAAAAASUVORK5CYII=', 'base64');
test('request files survive forwarding and answer files arrive with the single delivery', async t => {
  const f = fixture(t), inbox = await attachmentsInbox(f.rt, 'cell', worker);
  fs.writeFileSync(path.join(inbox, 'before.png'), PNG);
  const r = await f.create(worker, { attachments: [{ file: 'before.png', alt: 'Importer before the fix' }] });
  assert.equal(r.attachments.length, 1);
  assert.match(f.sent[0].text, /3 questions:[\s\S]*before\.png/);
  const fw = await requests.forwardRequest(f.rt, f.host, queen, { request_id: r.id, ...rev(r), questions: [{ id: 'flag', title: 'Hide the fix behind a switch?' }] });
  assert.deepEqual(fw.attachments.map(a => a.alt), ['Importer before the fix']);
  const before = f.sent.length;
  const done = await requests.humanAnswer(f.rt, f.host, { request_id: r.id, ...rev(fw), receipt: 'files', answers: [{ question_id: 'branch', option_id: 'main' }], images: [{ mime: 'image/png', dataBase64: PNG.toString('base64'), alt: 'Customer report' }] });
  assert.equal(done.answer.attachments.length, 1);
  assert.equal(f.sent.length, before + 1);
  assert.match(f.sent.at(-1).text, /Choice: main \(Recommended\) \(main\)[\s\S]*Customer report/);
});
