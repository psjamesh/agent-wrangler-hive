import { HiveError } from './ops.js';
import { optionsSchema, requestOptions } from './request-options.js';
import { isRecommended } from '../public/request-state.js';

export const MAX_QUESTIONS = 4;
const ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
const fail = message => { throw new HiveError(message, 'invalid'); };
const singleLine = s => s.replace(/\s+/g, ' ').trim();

export function questionsSchema(z) {
  return z.array(z.object({
    id: z.string().regex(ID).describe('Stable lowercase slug, unique in this request.'),
    title: z.string().min(1).max(200).describe('The one decision this question asks.'),
    body: z.string().max(4000).optional().describe('Context for this question only.'),
    options: optionsSchema(z).describe('2-6 choices for this question; exactly one label ends with (Recommended).'),
  }).strict()).min(2).max(MAX_QUESTIONS);
}

export function questionRewriteSchema(z) {
  return z.array(z.object({
    id: z.string().regex(ID),
    title: z.string().min(1).max(200).optional(),
    body: z.string().min(1).max(4000).optional(),
  }).strict()).min(1).max(MAX_QUESTIONS);
}

export function requestQuestions(raw, z) {
  if (raw === undefined) return [];
  const parsed = questionsSchema(z).safeParse(raw);
  if (!parsed.success) fail(`Invalid questions: ${parsed.error.message}`);
  const ids = new Set();
  return raw.map((q, i) => {
    if (ids.has(q.id)) fail(`questions[${i}].id "${q.id}" is used twice.`);
    ids.add(q.id);
    const title = singleLine(q.title);
    if (!title) fail(`questions[${i}].title must be nonempty text.`);
    const options = requestOptions(q.options, z);
    if (options.length < 2) fail(`questions[${i}] needs 2-6 options.`);
    const recommended = options.filter(o => isRecommended(o.label)).length;
    if (recommended !== 1) fail(`questions[${i}] needs exactly one option whose label ends with (Recommended); it has ${recommended}.`);
    return { id: q.id, title, ...(q.body?.trim() ? { body: q.body.trim() } : {}), options };
  });
}

export function questionRewrites(raw, questions) {
  if (raw === undefined) return undefined;
  if (!questions?.length) fail('questions rewrites need a multi-question request.');
  const ids = new Set();
  return raw.map((q, i) => {
    if (!questions.some(x => x.id === q.id)) fail(`questions[${i}].id "${q.id}" is not a question in this request.`);
    if (ids.has(q.id)) fail(`questions[${i}].id "${q.id}" is used twice.`);
    ids.add(q.id);
    const title = q.title === undefined ? undefined : singleLine(q.title);
    const body = q.body === undefined ? undefined : q.body.trim();
    if (title === '' || body === '') fail(`questions[${i}] rewrites need nonempty text.`);
    if (title === undefined && body === undefined) fail(`questions[${i}] needs a title or body rewrite.`);
    return { id: q.id, ...(title === undefined ? {} : { title }), ...(body === undefined ? {} : { body }) };
  });
}

export function questionAnswers(r, raw) {
  if (!Array.isArray(raw)) fail('Answer this request with answers: one entry per question you answer.');
  if (raw.length > r.questions.length) fail('There are more answers than questions.');
  const given = new Map();
  for (const [i, a] of raw.entries()) {
    const questionId = a?.question_id;
    const q = r.questions.find(q => q.id === questionId);
    if (!q) fail(`answers[${i}].question_id is not a question in this request.`);
    if (given.has(questionId)) fail(`answers[${i}] answers "${questionId}" twice.`);
    const optionId = a.option_id === undefined || a.option_id === null || a.option_id === '' ? null : a.option_id;
    if (optionId !== null && (typeof optionId !== 'string' || !q.options.some(o => o.id === optionId))) fail(`answers[${i}].option_id is not one of "${questionId}"'s options.`);
    if (a.text !== undefined && a.text !== null && (typeof a.text !== 'string' || a.text.length > 4000)) fail(`answers[${i}].text must be text of at most 4000 characters.`);
    given.set(questionId, { optionId, text: a.text?.trim() || null });
  }
  const answers = r.questions.map(q => ({ questionId: q.id, optionId: given.get(q.id)?.optionId || null, text: given.get(q.id)?.text || null }));
  if (!answers.some(a => a.optionId || a.text)) fail('Answer at least one question, or dismiss the request.');
  return answers;
}

export const sameAnswers = (a, b) => JSON.stringify(a || []) === JSON.stringify(b || []);

export function answerLines(r, answers) {
  return r.questions.map((q, i) => {
    const a = answers.find(a => a.questionId === q.id) || {};
    const option = a.optionId ? q.options.find(o => o.id === a.optionId) : null;
    const lines = option ? [`Choice: ${option.label} (${option.id})`, ...(a.text ? [`Note: ${a.text}`] : [])] : a.text ? [`Answer: ${a.text}`] : ['Skipped: not answered.'];
    return `${i + 1}. ${q.title} [${q.id}]\n${lines.map(l => `   ${l}`).join('\n')}`;
  }).join('\n');
}

export function questionLines(questions) {
  return questions.map((q, i) => `${i + 1}. ${q.title} [${q.id}]${q.body ? `\n   ${q.body.replace(/\n/g, '\n   ')}` : ''}${q.options.map(o => `\n   - ${o.id}: ${o.label}${o.description ? ` — ${o.description}` : ''}`).join('')}`).join('\n');
}
