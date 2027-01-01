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
import { asked, eventOf, readPr, textIsOurs } from './event-from-pr.mjs';
import { handle, joinPrsWith, prOf, textIsOursIn } from './handler.mjs';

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

test('a Project that joined a train: each one inside counts only as one of ours left it; one that can\'t be read ends the run red, by its number, and a new start takes only that one', async () => {
  // #60 is ours and stands; #61 was edited last by a stranger, to another issue; GitHub doesn't say who edited #62 last, asked twice; #63 isn't ours, and nobody asks
  const inside = { 60: { body: 'closes WLD-60' }, 61: { body: 'closes WLD-99' }, 62: { body: 'closes WLD-62' }, 63: { body: 'closes WLD-63', user: { login: 'somebody' } } };
  const one = (n) => pr({ ...MERGED, number: n, ...inside[n], head: { ref: 'a-branch', sha: 'c', repo: { full_name: REPO } }, base: { ref: 'project/a-slug', repo: { full_name: REPO } } });
  const join = { ...MERGED, number: 51, body: 'no line of its own', head: { ref: 'project/a-slug', sha: 'hhh', repo: { full_name: REPO } }, base: { ref: 'train/2026-w43', repo: { full_name: REPO } }, merge_commit_sha: 'mmm' };
  const api = async (path) => (/git\/commits\//.test(path) ? { parents: [{ sha: 'ppp' }] } : /compare/.test(path) ? { ahead_by: 4, commits: Object.keys(inside).map((n) => ({ commit: { message: `Merge pull request #${n} from a/b` } })) } : one(Number(path.split('/').at(-1))));
  let down = Infinity; const asked_ = [], ask = async (url, o) => {
    if (!o.method) return { ok: true, json: async () => one(Number(url.split('/').at(-1))) };
    const n = JSON.parse(o.body).variables.n; asked_.push(n);
    return n === 62 && down-- > 0 ? { ok: false, status: 502 } : { ok: true, json: async () => ({ data: { repository: { pullRequest: { body: inside[n].body, ...(n === 61 ? { lastEditedAt: 'x', editor: { __typename: 'User', login: 'somebody' } } : { lastEditedAt: null, editor: null }) } } } }) };
  };
  const joinOf = async (ev, deps = {}) => { const L = linear('In Review'), read = [], log = []; await handle(ev, { linear: { ...L, issue: (k) => { read.push(k); return L.issue(k); } }, joinPrs: (p) => joinPrsWith(api, p), ...deps }, { log: (s) => log.push(s) }); return { read, log, moved: L.calls.filter((c) => c === 'On the Train').length }; };
  const ev = eventOf({ repo: REPO, number: 51, happened: 'merged' }, pr(join)).event, textOurs = (p) => textIsOursIn(p, { ask, env: {} });
  // Linear as it stays between two starts
  const kept = {}, writes = [], stays = { issue: async (key) => { kept[key] ??= { id: key, key, teamId: 't', state: 'In Review', delegateId: null, handlerNotes: [] }; return structuredClone(kept[key]); }, stateId: async (_t, n) => n,
    setState: async (k, s) => { kept[k].state = s; writes.push([k, s]); }, comment: async (k, b) => { kept[k].handlerNotes.push(b); writes.push([k, 'note']); }, setDelegate: async () => {} };
  const log = [], start = () => handle(ev, { linear: stays, joinPrs: (p) => joinPrsWith(api, p), textOurs }, { log: (s) => log.push(s) });
  await assert.rejects(start(), (e) => /#62 inside this join couldn't be read, so it moved nothing; start this run again \(.*HTTP 502\)/.test(e.message) && !/WLD-|#60|#61|#63|somebody/.test(e.message));
  assert.deepEqual([Object.keys(kept), writes, asked_], [['WLD-60'], [['WLD-60', 'On the Train'], ['WLD-60', 'note']], [60, 61, 62, 62]], 'the others went on; the stranger\'s issue and the unread one are not even looked up');
  assert.equal(log.filter((l) => l === 'nothing to take').length, 1); assert.doesNotMatch(log.join('\n'), /WLD-99|WLD-62|#61|somebody/);
  // started again, and still down: red again, and nothing is written. Then GitHub answers: only the one that was missing moves
  await assert.rejects(start(), /#62 inside/); assert.equal(writes.length, 2);
  down = 0; await start(); await start();
  assert.deepEqual(writes, [['WLD-60', 'On the Train'], ['WLD-60', 'note'], ['WLD-62', 'On the Train'], ['WLD-62', 'note']], 'each moved once and noted once, in four starts');
  // one bad answer alone is nothing anybody has to hear of
  down = 1; assert.equal((await joinOf(ev, { textOurs })).moved, 2);
  await assert.rejects(joinOf(ev), /nobody can say who left the texts/, 'told to ask, and with nobody to ask, it stops');
  // a repository that calls the handler itself goes on as before: nobody is asked
  asked_.length = 0; const { only_our_texts: _, ...own } = ev; const before = await joinOf(own, { textOurs });
  assert.deepEqual([before.read, before.moved, asked_], [['WLD-60', 'WLD-99', 'WLD-62'], 3, []]);
  // the words the handler read have to be the ones that were asked about
  await assert.rejects(textIsOursIn({ ...prOf({ action: 'closed', repository: { full_name: REPO }, pull_request: one(60) }), body: 'closes WLD-1' }, { ask, env: {} }), /#60: its text changed while it was read/);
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
  const answers = { 51: [200, pr(MERGED)], 52: [200, pr({ number: 52 })], 53: [500, {}], 55: [200, pr({ ...MERGED, number: 55 })], graphql: [200, {}] }, seen = [];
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
    assert.equal(good.file.only_our_texts, true, 'the handler is told to ask about those inside a join too');
    assert.deepEqual(seen[0], [`/repos/${REPO}/pulls/51`, 'Bearer made-up']);
    assert.deepEqual(await run(52), { code: 0, file: null, go: 'go=false\n' });
    assert.deepEqual(await run(55), { code: 0, file: null, go: 'go=false\n' }); assert.equal(run.said(), `${REPO}#55: nothing to take\n`, 'and the log names nobody');
    for (const n of [53, 54]) assert.deepEqual(await run(n), { code: 2, file: null, go: null });
  } finally { server.close(); }
  await assert.rejects(readPr({ repo: REPO, number: 1 }, { ask: async () => { throw new Error('no line'); } }), /no line/);
  await assert.rejects(readPr({ repo: REPO, number: 1 }, { ask: async () => ({ ok: false, status: 403 }) }), /HTTP 403/);
});
