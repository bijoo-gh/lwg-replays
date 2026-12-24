// node tests/site/facets.test.mjs
// The site's filter engine (docs/js/facets.js): facet values, cascading
// counts, OR within a facet / AND across facets, search, date range.
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
const F = require('../../docs/js/facets.js');

let passed = 0;
function check(name, fn) { fn(); passed++; console.log('ok -', name); }

const R = (over) => Object.assign({
    filename: 'x.json', url: 'x.json.gz', file_date: '2026-11-20T10:00:00Z',
    file_size: 1000, stored_size: 100, map: 'Acadia',
    players: [{ name: 'A', clan: '' }, { name: 'B', clan: '' }],
    game_version: '5.13.0', duration_seconds: 600,
    tournament_info: { tournament_type: null, season: null },
}, over);

const rows = [
    R({ map: 'Acadia', players: [{ name: 'Haffey' }, { name: 'Sort' }], file_date: '2026-11-20T00:00:00Z',
        tournament_info: { tournament_type: 'Ranked Ladder', season: '3' }, filename: 'Haffey_v_Sort_on_Acadia_g4516.json' }),
    R({ map: 'Acadia', players: [{ name: 'LoveSosa' }, { name: 'Haffey' }], file_date: '2026-12-01T00:00:00Z',
        tournament_info: { tournament_type: 'Ranked Ladder', season: '3' } }),
    R({ map: 'Ravaged', players: [{ name: 'Sort' }, { name: 'Object' }], file_date: '2026-12-05T00:00:00Z',
        game_version: '5.9.0' }),
    R({ map: 'Xenos', players: [{ name: 'veni', clan: 'Div4' }, { name: 'Sort' }], file_date: '2025-01-15T00:00:00Z',
        game_version: '4.11.1', tournament_info: { tournament_type: 'Pro League', season: '9', week: 'Week2' } }),
    R({ map: 'Ravaged', players: [{ name: 'Haffey' }, { name: 'itzJ' }], file_date: '2024-06-15T00:00:00Z',
        game_version: '4.9.3', tournament_info: { tournament_type: 'Global League', season: '1', stage: 'Group Stage', group: 'Group a' } }),
];

const visibleIdx = (e) => [...e.visible.keys()].filter(i => e.visible[i] === 1);
const countOf = (e, facet, label) => e.counts[facet][e.facets[facet].index.get(label)];

check('labels: tournament, stage, version, map', () => {
    assert.equal(F.tournamentLabel(rows[0]), 'Ranked Ladder S3');
    assert.equal(F.tournamentLabel(rows[2]), 'Casual');
    assert.equal(F.tournamentLabel(rows[3]), 'Pro League S9');
    assert.equal(F.stageLabel(rows[3]), 'Week 2');
    assert.equal(F.stageLabel(rows[4]), 'Group Stage');
    assert.equal(F.stageLabel(R({ tournament_info: { group: 'group b' } })), 'Group B');
    assert.equal(F.stageLabel(rows[0]), '(none)');
    assert.equal(F.versionLabel(R({ game_version: '' })), '(none)');
    assert.equal(F.mapLabel(R({ map: '' })), '(none)');
});

check('totals per value; players counted once per game', () => {
    const e = new F.FacetEngine(rows);
    assert.equal(e.facets.map.labels.length, 3);
    assert.equal(e.facets.player.totals[e.facets.player.index.get('Haffey')], 3);
    assert.equal(e.facets.player.totals[e.facets.player.index.get('Sort')], 3);
    const dup = new F.FacetEngine([R({ players: [{ name: 'Z' }, { name: 'Z' }] })]);
    assert.equal(dup.facets.player.totals[0], 1);
});

check('no filters: every row visible, counts == totals', () => {
    const e = new F.FacetEngine(rows);
    e.compute();
    assert.deepEqual(visibleIdx(e), [0, 1, 2, 3, 4]);
    assert.equal(countOf(e, 'map', 'Acadia'), 2);
});

check('OR within a facet', () => {
    const e = new F.FacetEngine(rows);
    e.toggle('map', 'Acadia'); e.toggle('map', 'Xenos'); e.compute();
    assert.deepEqual(visibleIdx(e), [0, 1, 3]);
});

check('AND across facets', () => {
    const e = new F.FacetEngine(rows);
    e.toggle('map', 'Ravaged'); e.toggle('player', 'Sort'); e.compute();
    assert.deepEqual(visibleIdx(e), [2]);
});

check('cascading counts: other facets narrow, own facet does not', () => {
    const e = new F.FacetEngine(rows);
    e.toggle('map', 'Acadia'); e.compute();
    // Player counts only from Acadia games
    assert.equal(countOf(e, 'player', 'Haffey'), 2);
    assert.equal(countOf(e, 'player', 'Sort'), 1);
    assert.equal(countOf(e, 'player', 'Object'), 0);
    // Map's own counts ignore the Map selection, so Ravaged can still be added
    assert.equal(countOf(e, 'map', 'Ravaged'), 2);
    assert.equal(countOf(e, 'map', 'Acadia'), 2);
});

check('search: case-insensitive, every term must match, quotes keep phrases', () => {
    const e = new F.FacetEngine(rows);
    e.setSearch('haffey'); e.compute();
    assert.deepEqual(visibleIdx(e), [0, 1, 4]);
    e.setSearch('haffey ravaged'); e.compute();
    assert.deepEqual(visibleIdx(e), [4]);
    e.setSearch('"ranked ladder s3"'); e.compute();
    assert.deepEqual(visibleIdx(e), [0, 1]);
    e.setSearch('g4516'); e.compute();          // filename is searchable
    assert.deepEqual(visibleIdx(e), [0]);
    e.setSearch('div4'); e.compute();           // clan tag is searchable
    assert.deepEqual(visibleIdx(e), [3]);
    e.setSearch('   '); e.compute();
    assert.equal(e.visibleCount, 5);
});

check('search narrows every facet count', () => {
    const e = new F.FacetEngine(rows);
    e.setSearch('sort'); e.compute();
    assert.equal(countOf(e, 'map', 'Acadia'), 1);
    assert.equal(countOf(e, 'map', 'Xenos'), 1);
});

check('date range: inclusive YYYY-MM bounds', () => {
    const e = new F.FacetEngine(rows);
    e.setDateRange('2026-11', '2026-12'); e.compute();
    assert.deepEqual(visibleIdx(e), [0, 1, 2]);
    e.setDateRange('2026-12', '2026-12'); e.compute();
    assert.deepEqual(visibleIdx(e), [1, 2]);
    e.setDateRange(null, null); e.compute();
    assert.equal(e.visibleCount, 5);
});

check('option order: versions numeric (newest first), players by games then name', () => {
    const e = new F.FacetEngine([
        ...rows,
        R({ game_version: '5.10.1' }), R({ game_version: '5.0.0' }), R({ game_version: '' }),
    ]);
    assert.deepEqual(e.order('version'), ['5.13.0', '5.10.1', '5.9.0', '5.0.0', '4.11.1', '4.9.3', '(none)']);
    const players = e.order('player');
    assert.deepEqual(players.slice(0, 2), ['A', 'B']);     // 3 games each, by name
    assert.ok(players.indexOf('Haffey') < players.indexOf('itzJ'));
    assert.deepEqual(e.order('map'), ['Acadia', 'Ravaged', 'Xenos']);
});

check('tournament order is natural (S4 before S10), Casual first', () => {
    const e = new F.FacetEngine([
        R({ tournament_info: { tournament_type: 'Closed Event Cup', season: '10' } }),
        R({ tournament_info: { tournament_type: 'Closed Event Cup', season: '4' } }),
        R({}),
    ]);
    assert.deepEqual(e.order('tournament'), ['Casual', 'Closed Event Cup S4', 'Closed Event Cup S10']);
});

check('selection survives a data refresh by label; unknown labels are dropped', () => {
    const e = new F.FacetEngine(rows);
    e.toggle('map', 'Xenos'); e.toggle('player', 'Haffey');
    const saved = e.getSelection();
    assert.deepEqual(saved, { map: ['Xenos'], player: ['Haffey'] });
    const e2 = new F.FacetEngine(rows.slice(0, 3));     // Xenos gone
    e2.setSelection(saved); e2.compute();
    assert.deepEqual(e2.getSelection(), { player: ['Haffey'] });
    assert.deepEqual(visibleIdx(e2), [0, 1]);
});

check('clear one facet and clear all', () => {
    const e = new F.FacetEngine(rows);
    e.toggle('map', 'Xenos'); e.toggle('player', 'Haffey');
    e.clear('map'); assert.deepEqual(e.getSelection(), { player: ['Haffey'] });
    e.clear(); assert.deepEqual(e.getSelection(), {});
    assert.equal(e.activeCount(), 0);
});

check('fast enough: 3,000 rows recount in well under 20 ms', () => {
    const many = [];
    for (let i = 0; i < 3000; i++) {
        many.push(R({ map: `Map${i % 50}`, players: [{ name: `P${i % 300}` }, { name: `P${(i * 7) % 300}` }],
                      game_version: `5.${i % 14}.0`, file_date: `2025-${String(1 + i % 12).padStart(2, '0')}-01T00:00:00Z` }));
    }
    const e = new F.FacetEngine(many);
    e.toggle('map', 'Map3'); e.setSearch('p1');
    const t = performance.now();
    for (let k = 0; k < 10; k++) e.compute();
    const per = (performance.now() - t) / 10;
    assert.ok(per < 20, `compute took ${per.toFixed(1)} ms`);
});

console.log(`${passed} passed`);
