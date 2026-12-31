// The handler's address stands in two files that nothing else holds together: the caller names where the workflow is, and the
// workflow names where the code it runs is. If they differ, a caller pinned here runs another repository's code (CORE-435).
// Run: node --test address.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (f) => readFileSync(new URL(f, import.meta.url), 'utf8');
const HOME = 'postmark-town/postmark-linear';

test('the workflow runs the code of the repository the caller names, at the commit the caller pins', () => {
  const caller = read('./caller/linear-handler.yml'), workflow = read('./.github/workflows/linear-handler.yml');
  assert.deepEqual([...caller.matchAll(/uses: (\S+?)\/\.github\/workflows\/linear-handler\.yml@/g)].map((m) => m[1]), [HOME]);
  assert.deepEqual([...workflow.matchAll(/^ +repository: (\S+)/gm)].map((m) => m[1]), [HOME]);
  assert.match(workflow, /^ +ref: \$\{\{ inputs\.handler-ref \}\}/m);
});

test('the workflow gets the one key it is handed, by name, and may write nothing on GitHub', () => {
  const caller = read('./caller/linear-handler.yml'), workflow = read('./.github/workflows/linear-handler.yml');
  assert.match(caller, /secrets:\r?\n +LINEAR_APP: \$\{\{ secrets\.LINEAR_HANDLER_APP \}\}/);
  assert.doesNotMatch(caller, /secrets: inherit/);
  for (const f of [caller, workflow]) assert.doesNotMatch(f, /: write\b/);
});
