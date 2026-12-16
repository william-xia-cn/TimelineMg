import assert from 'node:assert/strict';
import test from 'node:test';
import { checkCatalog, checkSnapshotVersion, readOnlyCall } from './pilot-smoke-contract.mjs';

const annotated = readOnlyHint => ({ annotations: { readOnlyHint } });
const readOnly = Object.fromEntries(['space_status', 'spaces_list', 'task_get', 'tasks_list']
    .map(name => ['timewhere_' + name, annotated(true)]));
const writable = { ...readOnly, timewhere_plans_list: annotated(true),
    ...Object.fromEntries(['create', 'update', 'delete', 'start', 'complete', 'reopen']
        .map(name => ['timewhere_task_' + name, annotated(false)])) };

test('smoke expectations reject missing, surprising or misannotated tools', () => {
    assert.deepEqual(checkCatalog(readOnly, false), { readOnlyTools: 4, writeTools: 0 });
    assert.deepEqual(checkCatalog(writable, true), { readOnlyTools: 5, writeTools: 6 });
    assert.throws(() => checkCatalog(readOnly, true));
    assert.throws(() => checkCatalog(writable, false));
    assert.throws(() => checkCatalog({ ...writable, timewhere_task_delete: annotated(true) }, true));
    assert.throws(() => checkCatalog({ ...readOnly, timewhere_unknown: annotated(true) }, false));
    checkSnapshotVersion({ snapshot_version: 'A'.repeat(43) }, true);
    checkSnapshotVersion({}, false);
    assert.throws(() => checkSnapshotVersion({}, true));
    assert.throws(() => checkSnapshotVersion({ snapshot_version: 'A'.repeat(43) }, false));
});

test('smoke invokes only known read tools even if a write tool is discovered', async () => {
    const calls = [];
    const call = readOnlyCall(async (...args) => calls.push(args));
    await call('timewhere_plans_list', { space_id: 'pilot-b' });
    for (const name of ['timewhere_task_create', 'timewhere_task_update', 'timewhere_task_delete', 'unexpected']) {
        await assert.rejects(call(name), /smoke_refuses_write/);
    }
    assert.deepEqual(calls, [['timewhere_plans_list', { space_id: 'pilot-b' }]]);
});
