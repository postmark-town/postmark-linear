#!/usr/bin/env node
// event-from-pr.mjs: writes the event file handler.mjs takes, for a pull request of a repository that doesn't call the handler itself.
//
//   node event-from-pr.mjs --repo <owner/name> --pr <number> --happened <word> --out <file>
//
// The word is what happened: opened, ready_for_review, converted_to_draft, edited or merged. (A pull request closed without a
// merge means nothing to the handler, so nobody needs to say it.) Everything else comes from GitHub, never from the caller.
//
// THE PULL REQUEST IS READ AS IT STANDS NOW, which may be later than what happened. When it no longer stands that way ("turned
// back to draft", and it is ready again), nothing is written: acting on it would undo the newer move, which has its own start.
//
// THE TEXT IS TAKEN ONLY AS ONE OF OUR OWN AUTHORS LEFT IT (handler-core.mjs § AUTHORS). Whoever may write in a repository may edit
// anybody's pull request there, and the done line decides which issue moves. So the last edit has to be ours too.
// A PROJECT THAT JOINED A TRAIN IS NOT TAKEN. The handler would then read the text of every pull request inside it, and nobody
// has asked who left those. A hand moves their issues.
//
// Env: GITHUB_TOKEN (the job's own). GITHUB_OUTPUT when present: `go` is true or false.
// Exit: 0 written, or nothing to take (go=false); 2 it couldn't be read, or the words are wrong.
import { appendFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isJoin, rungOf } from './handler-core.mjs';

const ACTION = { opened: 'opened', ready_for_review: 'ready_for_review', converted_to_draft: 'converted_to_draft', edited: 'edited', merged: 'closed' };
/** Whether the pull request still stands as the word says. */
const STANDS = {
  opened: (p) => p.state === 'open',
  ready_for_review: (p) => p.state === 'open' && p.draft === false,
  converted_to_draft: (p) => p.state === 'open' && p.draft === true,
  edited: (p) => p.state === 'open',
  merged: (p) => p.merged === true,
};

/** What was asked, checked: these come from whoever started the job, and two of them go into an address. Throws. Pure. */
export function asked({ repo, number, happened }) {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/.test(repo ?? '') || /\/\.+$/.test(repo)) throw new Error('--repo needs owner/name');
  if (!/^[1-9]\d{0,7}$/.test(String(number ?? ''))) throw new Error('--pr needs a number');
  if (!Object.hasOwn(ACTION, happened ?? '')) throw new Error(`--happened needs one of ${Object.keys(ACTION).join(', ')}`);
  return { repo, number: Number(number), happened };
}

/** GitHub's single read of a pull request as the event the handler takes: { event }, or { overtaken: why }. Pure. */
export function eventOf({ repo, number, happened }, p) {
  if (p?.number !== number || p.base?.repo?.full_name !== repo) throw new Error(`GitHub answered for ${p?.base?.repo?.full_name}#${p?.number}, not for ${repo}#${number}`);
  if (typeof p.merged !== 'boolean' || typeof p.draft !== 'boolean') throw new Error("GitHub's answer doesn't say whether it is merged or a draft"); // a list's row, not the single read
  if (!STANDS[happened](p)) return { overtaken: `${repo}#${number}: "${happened}" is overtaken, it is ${p.merged ? 'merged' : p.state === 'closed' ? 'closed' : p.draft ? 'a draft' : 'ready'} now` };
  return { event: { action: ACTION[happened], repository: { full_name: repo }, pull_request: p } };
}

const TEXT = 'query($o:String!,$r:String!,$n:Int!){ repository(owner:$o,name:$r){ pullRequest(number:$n){ body lastEditedAt editor{ __typename login } } } }';
/** Whether the text stands as one of ours left it: never edited since our author wrote it, or edited last by one of ours. An editor
 *  GitHub no longer names is nobody's. `t` is GraphQL's answer, which writes an App without its "[bot]". Pure. */
export const textIsOurs = (t) => t.lastEditedAt == null || rungOf(t.editor?.__typename === 'Bot' ? `${t.editor.login}[bot]` : t.editor?.login) !== null;

/** A Project's branch that was merged into a train. Pure. */
export const joined = (p) => p.merged === true && isJoin({ headRef: p.head?.ref, base: p.base?.ref });

/** The read itself: GitHub's single answer, with `textIsOurs` beside it. Both reads have to show the same text. `ask` is fetch. */
export async function readPr({ repo, number }, { ask = fetch, env = process.env, tries = 3 } = {}) {
  for (let i = 1; ; i++) {
    const p = await readOnce({ repo, number }, { ask, env });
    if (!rungOf(p.user?.login)) return { p, ours: true }; // not our author's: the handler leaves it alone whatever it says
    const [o, name] = repo.split('/');
    const r = await ask(env.GITHUB_GRAPHQL_URL || 'https://api.github.com/graphql', { method: 'POST', signal: AbortSignal.timeout(30_000),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${env.GITHUB_TOKEN}` }, body: JSON.stringify({ query: TEXT, variables: { o, r: name, n: number } }) });
    const t = r.ok ? (await r.json()).data?.repository?.pullRequest : null;
    if (!t) throw new Error(`GitHub doesn't say who edited ${repo}#${number} last (HTTP ${r.status})`);
    if ((t.body ?? '') === (p.body ?? '')) return { p, ours: textIsOurs(t) };
    if (i >= tries) throw new Error(`${repo}#${number}: its text changed while it was read`);
  }
}
async function readOnce({ repo, number }, { ask, env }) {
  const r = await ask(`${env.GITHUB_API_URL || 'https://api.github.com'}/repos/${repo}/pulls/${number}`, {
    headers: { accept: 'application/vnd.github+json', ...(env.GITHUB_TOKEN ? { authorization: `Bearer ${env.GITHUB_TOKEN}` } : {}) }, signal: AbortSignal.timeout(30_000),
  });
  if (!r.ok) throw new Error(`GitHub ${repo}#${number}: HTTP ${r.status}`);
  return r.json();
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
if (isMain) {
  const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined; };
  const go = (v) => { if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `go=${v}\n`); };
  try {
    const what = asked({ repo: arg('--repo'), number: arg('--pr'), happened: arg('--happened') }), out = arg('--out');
    if (!out) throw new Error('--out needs a file');
    const { p, ours } = await readPr(what), { event: whole, overtaken } = eventOf(what, p), event = ours && !joined(p) ? whole : null;
    if (event) writeFileSync(out, JSON.stringify(event));
    console.log(overtaken ?? `${what.repo}#${what.number}: ${event ? what.happened : 'nothing to take'}`);
    go(Boolean(event));
  } catch (e) { console.error(`event-from-pr: ${e.message}`); process.exitCode = 2; }
}
