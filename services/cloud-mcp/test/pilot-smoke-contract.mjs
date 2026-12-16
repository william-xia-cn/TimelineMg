import assert from 'node:assert/strict';

const reads = ['timewhere_space_status', 'timewhere_spaces_list', 'timewhere_task_get', 'timewhere_tasks_list'];
const planList = 'timewhere_plans_list';
const writes = ['create', 'update', 'delete', 'start', 'complete', 'reopen'].map(verb => 'timewhere_task_' + verb);

export function checkCatalog(tools, writable) {
    const readTools = writable ? [...reads, planList] : reads;
    const writeTools = writable ? writes : [];
    assert.deepEqual(Object.keys(tools).sort(), [...readTools, ...writeTools].sort());
    assert.ok(readTools.every(name => tools[name].annotations?.readOnlyHint === true));
    assert.ok(writeTools.every(name => tools[name].annotations?.readOnlyHint === false));
    return { readOnlyTools: readTools.length, writeTools: writeTools.length };
}

export function readOnlyCall(invoke) {
    return async (tool, args = {}) => {
        if (![...reads, planList].includes(tool)) throw Error('smoke_refuses_write');
        return await invoke(tool, args);
    };
}

export function checkSnapshotVersion(data, writable) {
    if (writable) assert.match(data.snapshot_version ?? '', /^[A-Za-z0-9_-]{43}$/);
    else assert.equal(data.snapshot_version, undefined);
}
