// The event a pull request's own read makes, and the handler acting on it as on GitHub's.
// Run: node --test event-from-pr.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { asked, eventOf, joined, readPr, textIsOurs } from './event-from-pr.mjs';
import { handle, prOf } from './handler.mjs';

const REPO = 'postmark-town/postmark-world';
const pr = (o = {}) => ({
  number: 51, state: 'open', draft: false, merged: false, title: 't', body: 'closes WLD-51', user: { login: 'bevel-starforge[bot]' }, merged_by: null, merge_commit_sha: null,
  base: { ref: 'main', repo: { full_name: REPO } }, head: { ref: 'wld-51-fix', sha: 'a'.repeat(40), repo: { full_name: REPO } }, ...o,
});
const MERGED = { state: 'closed', merged: true, merged_by: { login: 'wright-starforge' } };
const of = (happened, o) => eventOf({ repo: REPO, number: 51, happened }, pr(o));
const linear = (state) => { const calls = []; return { calls, issue: async (key) => ({ id: key, key, teamId: 't', state, delegateId: null, handlerNotes: [] }), stateId: async (_t, n) => n, setState: async (_i, s) => { calls.push(s); }, comment: async (_i, b) => { calls.push(b); }, setDelegate: async () => {} }; };
const moves = async (happened, o, state) => { const L = linear(state); await handle(of(happened, o).event, { linear: L }); return L.calls; };

test('each word moves the issue as the event inside the repository does', async () => {
  assert.deepEqual(await moves('opened', { draft: true }, 'Queued'), ['Building']);
  assert.deepEqual(await moves('opened', {}, 'Queued'), ['In Review']);
  assert.deepEqual(await moves('ready_for_review', {}, 'Building'), ['In Review']);
  assert.deepEqual(await moves('converted_to_draft', { draft: true }, 'In Review'), ['Building']);
  assert.deepEqual(await moves('edited', {}, 'Building'), []);
  assert.deepEqual(await moves('merged', MERGED, 'In Review'), ['Awaiting Settlement']);
  assert.equal(of('merged', MERGED).event.action, 'closed', "GitHub's own word for a merge");
});

test('a merge that somebody moved first is silent, and nothing is written twice', async () => {
  for (const [base, state] of [['main', 'Awaiting Settlement'], ['train/2026-w43', 'On the Train'], ['project/a-slug', 'Done']]) assert.deepEqual(await moves('merged', { ...MERGED, base: { ref: base, repo: { full_name: REPO } } }, state), [], base);
});

test('the text counts only as one of our own authors left it', async () => {
  const by = (login, __typename = 'User') => textIsOurs({ lastEditedAt: 'x', editor: login && { __typename, login } });
  assert.deepEqual([textIsOurs({ lastEditedAt: null, editor: null }), by('bevel-starforge', 'Bot'), by('wright-starforge')], [true, true, true]);
  assert.deepEqual([by('somebody'), by(null), by('bevel-starforge'), by('wright-starforge', 'Bot'), by('somebody', 'Bot')], [false, false, false, false, false], 'a person who took an App\'s plain name is a stranger');
  // a stranger\'s pull request needs no second read; one of ours does, and both reads have to show the same text
  const asks = (bodies, edit = {}) => { let n = 0; const seen = []; return { seen, ask: async (url, o) => { seen.push(o.method ?? 'GET'); return { ok: true, status: 200, json: async () => (o.method ? { data: { repository: { pullRequest: { body: bodies[Math.min(n++, bodies.length - 1)], lastEditedAt: null, editor: null, ...edit } } } } : pr()) }; } }; };
  const a = asks(['older', 'closes WLD-51']); assert.equal((await readPr({ repo: REPO, number: 51 }, { ask: a.ask, env: {} })).ours, true); assert.deepEqual(a.seen, ['GET', 'POST', 'GET', 'POST']);
  await assert.rejects(readPr({ repo: REPO, number: 51 }, { ask: asks(['other']).ask, env: {} }), /its text changed while it was read/);
  const s = []; assert.equal((await readPr({ repo: REPO, number: 51 }, { env: {}, ask: async (_u, o) => { s.push(o.method); return { ok: true, json: async () => pr({ user: { login: 'somebody' } }) }; } })).ours, true); assert.deepEqual(s, [undefined]);
  await assert.rejects(readPr({ repo: REPO, number: 51 }, { env: {}, ask: async (_u, o) => (o.method ? { ok: true, status: 200, json: async () => ({ errors: [{}] }) } : { ok: true, json: async () => pr() }) }), /doesn't say who edited/);
});

test('a Project that joined a train is not taken: the handler would believe the text of every pull request inside it', () => {
  const p = (head, base, o = MERGED) => pr({ ...o, head: { ref: head, sha: 'a', repo: { full_name: REPO } }, base: { ref: base, repo: { full_name: REPO } } });
  assert.equal(joined(p('project/a-slug', 'train/2026-w43')), true);
  for (const q of [p('project/a-slug', 'main'), p('wld-51-fix', 'train/2026-w43'), p('wld-51-fix', 'project/a-slug'), p('project/a-slug', 'train/2026-w43', {})]) assert.equal(joined(q), false);
});

test('a start that comes late never undoes what came after it', () => {
  for (const [word, now, says] of [['converted_to_draft', {}, 'ready'], ['ready_for_review', { draft: true }, 'a draft'], ['ready_for_review', MERGED, 'merged'], ['opened', { state: 'closed' }, 'closed'], ['edited', MERGED, 'merged'], ['merged', {}, 'ready'], ['merged', { state: 'closed' }, 'closed']]) {
    const r = of(word, now);
    assert.equal(r.event, undefined, word); assert.match(r.overtaken, new RegExp(`is overtaken, it is ${says} now$`));
  }
});

test('a fork stays a stranger, and a pull request of another one, or a row of a list, is no answer', () => {
  assert.equal(prOf(of('opened', { head: { ref: 'x', sha: 'b', repo: { full_name: 'someone/postmark-world' } } }).event).author, null);
  assert.equal(prOf(of('opened', { head: { ref: 'x', sha: 'b', repo: null } }).event).author, null, 'a deleted fork');
  assert.throws(() => of('opened', { number: 52 }), /answered for/);
  assert.throws(() => of('opened', { base: { ref: 'main', repo: { full_name: 'a/b' } } }), /answered for/);
  assert.throws(() => of('opened', { merged: undefined }), /doesn't say whether/);
});

test('what the starter says is checked before it goes into an address', () => {
  const ok = { repo: REPO, number: '51', happened: 'merged' };
  assert.deepEqual(asked(ok), { repo: REPO, number: 51, happened: 'merged' });
  for (const bad of [{ repo: 'a' }, { repo: 'a/b/c' }, { repo: '../x' }, { repo: 'a/..' }, { repo: 'a/b?x' }, { repo: undefined }, { number: '51/files' }, { number: '0' }, { number: '-1' }, { number: '' }, { number: undefined }, { happened: 'closed' }, { happened: 'constructor' }, { happened: undefined }])
    assert.throws(() => asked({ ...ok, ...bad }), /needs/, JSON.stringify(bad));
});

test('run as the job runs it: the file and go=true, go=false when overtaken, and an error that stops the job', async () => {
  const answers = { 51: [200, pr(MERGED)], 52: [200, pr({ number: 52 })], 53: [500, {}], 55: [200, pr({ ...MERGED, number: 55 })], 56: [200, pr({ ...MERGED, number: 56, head: { ref: 'project/a-slug', sha: 'b', repo: { full_name: REPO } }, base: { ref: 'train/2026-w43', repo: { full_name: REPO } } })], graphql: [200, {}] }, seen = [];
  const server = createServer(async (q, s) => {
    let sent = ''; for await (const c of q) sent += c;
    const edited = sent && JSON.parse(sent).variables.n === 55 ? { lastEditedAt: 'x', editor: { __typename: 'User', login: 'somebody' } } : { lastEditedAt: null, editor: null };
    answers.graphql = [200, { data: { repository: { pullRequest: { body: 'closes WLD-51', ...edited } } } }];
    const [code, body] = answers[q.url.split('/').at(-1)] ?? [404, {}]; seen.push([q.url, q.headers.authorization]); s.writeHead(code, { 'content-type': 'application/json' }); s.end(JSON.stringify(body)); });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const dir = mkdtempSync(join(tmpdir(), 'event-from-pr-'));
  const run = (n) => new Promise((ok) => {
    const out = join(dir, `${n}.json`), output = join(dir, `${n}.out`);
    const c = spawn(process.execPath, [fileURLToPath(new URL('./event-from-pr.mjs', import.meta.url)), '--repo', REPO, '--pr', String(n), '--happened', 'merged', '--out', out], { env: { ...process.env, GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`, GITHUB_GRAPHQL_URL: `http://127.0.0.1:${server.address().port}/graphql`, GITHUB_TOKEN: 'made-up', GITHUB_OUTPUT: output } });
    let said = ''; c.stdout.on('data', (d) => { said += d; }); run.said = () => said;
    c.on('close', (code) => ok({ code, file: existsSync(out) ? JSON.parse(readFileSync(out, 'utf8')) : null, go: existsSync(output) ? readFileSync(output, 'utf8') : null }));
  });
  try {
    const good = await run(51);
    assert.deepEqual([good.code, good.go, good.file.action, good.file.repository.full_name, good.file.pull_request.merged_by.login], [0, 'go=true\n', 'closed', REPO, 'wright-starforge']);
    assert.deepEqual(seen[0], [`/repos/${REPO}/pulls/51`, 'Bearer made-up']);
    assert.deepEqual(await run(52), { code: 0, file: null, go: 'go=false\n' });
    assert.deepEqual(await run(55), { code: 0, file: null, go: 'go=false\n' }); assert.equal(run.said(), `${REPO}#55: nothing to take\n`, 'and the log names nobody');
    assert.deepEqual(await run(56), { code: 0, file: null, go: 'go=false\n' }); assert.equal(run.said(), `${REPO}#56: nothing to take\n`);
    for (const n of [53, 54]) assert.deepEqual(await run(n), { code: 2, file: null, go: null });
  } finally { server.close(); }
  await assert.rejects(readPr({ repo: REPO, number: 1 }, { ask: async () => { throw new Error('no line'); } }), /no line/);
  await assert.rejects(readPr({ repo: REPO, number: 1 }, { ask: async () => ({ ok: false, status: 403 }) }), /HTTP 403/);
});
