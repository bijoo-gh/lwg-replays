// node tests/site/store.test.mjs
// Pure parts of the browser cache (docs/js/store.js): which cached replays to
// evict, and when a fetched index counts as new.
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
const S = require('../../docs/js/store.js');

let passed = 0;
function check(name, fn) { fn(); passed++; console.log('ok -', name); }

check('under the cap: evict nothing', () => {
    const entries = [{ key: 'a', size: 10, used: 1 }, { key: 'b', size: 10, used: 2 }];
    assert.deepEqual(S.planEviction(entries, 100, 10), []);
});

check('over the byte cap: least recently used go first, down to 90% of the cap', () => {
    const entries = [
        { key: 'new', size: 40, used: 30 },
        { key: 'old', size: 40, used: 10 },
        { key: 'mid', size: 40, used: 20 },
    ];
    // 120 > 100 → drop 'old' (80 ≤ 90) and stop
    assert.deepEqual(S.planEviction(entries, 100, 10), ['old']);
});

check('over the entry cap', () => {
    const entries = [1, 2, 3, 4].map(i => ({ key: `k${i}`, size: 1, used: i }));
    assert.deepEqual(S.planEviction(entries, 1e9, 2), ['k1', 'k2']);
});

check('ties on last-used break by key, so the plan is stable', () => {
    const entries = [{ key: 'b', size: 60, used: 5 }, { key: 'a', size: 60, used: 5 }];
    assert.deepEqual(S.planEviction(entries, 100, 10), ['a']);
});

check('index version: same collection_info → same version; any change → new', () => {
    const a = { collection_info: { timestamp: 't1', total_replays: 3, total_size: 9, stored_size: 2 } };
    const b = JSON.parse(JSON.stringify(a));
    assert.equal(S.indexVersion(a), S.indexVersion(b));
    b.collection_info.total_replays = 4;
    assert.notEqual(S.indexVersion(a), S.indexVersion(b));
    assert.equal(S.indexVersion({}), '');
});

check('replay cache key changes when the stored file changes size', () => {
    assert.notEqual(S.replayKey('a.json.gz', 100), S.replayKey('a.json.gz', 101));
    assert.equal(S.replayKey('a.json.gz', 100), S.replayKey('a.json.gz', 100));
});

console.log(`${passed} passed`);
