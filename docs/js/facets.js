/**
 * Filter engine for the replay table: five facets (Map, Tournament, Stage,
 * Version, Player), a text search and the timeline's month range.
 *
 * Semantics (same as the old DataTables SearchPanes with cascadePanes):
 *  - OR within a facet, AND across facets, search and date range.
 *  - Each facet's counts reflect every OTHER active filter, so you can still
 *    add more values to a facet you already filtered on.
 *
 * Everything per row is precomputed once (value ids, month, search text), so
 * a recount is a few plain loops over typed arrays: ~1 ms for 1,400 rows.
 * Works as a browser global (window.LwgFacets) and as a Node module (tests).
 */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.LwgFacets = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    const NONE = '(none)';

    function tournamentLabel(r) {
        const t = r.tournament_info || {};
        if (!t.tournament_type) return 'Casual';
        return t.season ? `${t.tournament_type} S${t.season}` : t.tournament_type;
    }

    function stageLabel(r) {
        const t = r.tournament_info || {};
        if (t.week) {
            const m = String(t.week).match(/week\s*(\d+)/i);
            return m ? `Week ${m[1]}` : `Week ${t.week}`;
        }
        if (t.stage) return t.stage;
        if (t.group) {
            const m = String(t.group).match(/group\s*([a-d])/i);
            return m ? `Group ${m[1].toUpperCase()}` : t.group;
        }
        return NONE;
    }

    const mapLabel = r => r.map || NONE;
    const versionLabel = r => r.game_version || NONE;
    const playerNames = r => (r.players || []).map(p => p.name).filter(Boolean);

    function formatDuration(seconds) {
        if (seconds == null) return '';
        const h = Math.floor(seconds / 3600);
        const m = Math.floor((seconds % 3600) / 60);
        const s = String(seconds % 60).padStart(2, '0');
        return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
    }

    // What the search box looks through, lower-cased once per row.
    function searchText(r) {
        const players = (r.players || []).map(p => p.clan ? `${p.name} [${p.clan}]` : p.name).join(' vs ');
        const stage = stageLabel(r);
        return [
            (r.file_date || '').slice(0, 10), r.map || '', players, tournamentLabel(r),
            stage === NONE ? '' : stage, r.game_version || '', formatDuration(r.duration_seconds),
            r.filename || '',
        ].join('\u0001').toLowerCase();
    }

    // "a b" → ['a','b']; '"ranked ladder" s3' → ['ranked ladder','s3']
    function searchTerms(q) {
        const terms = [];
        const re = /"([^"]*)"|(\S+)/g;
        let m;
        while ((m = re.exec(String(q || '').toLowerCase())) !== null) {
            const t = (m[1] !== undefined ? m[1] : m[2]).trim();
            if (t) terms.push(t);
        }
        return terms;
    }

    const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
    const byName = (a, b) => collator.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
    const noneLast = (cmp) => (a, b) => (a === NONE) - (b === NONE) || cmp(a, b);

    function versionCompareDesc(a, b) {
        const pa = a.split('.').map(n => parseInt(n, 10) || 0);
        const pb = b.split('.').map(n => parseInt(n, 10) || 0);
        for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
            if ((pa[i] || 0) !== (pb[i] || 0)) return (pb[i] || 0) - (pa[i] || 0);
        }
        return byName(a, b);
    }

    // The five facets, in panel order.
    const FACETS = [
        { key: 'map', title: 'Map', values: r => [mapLabel(r)], sort: 'name' },
        { key: 'tournament', title: 'Tournament', values: r => [tournamentLabel(r)], sort: 'name' },
        { key: 'stage', title: 'Stage', values: r => [stageLabel(r)], sort: 'name' },
        { key: 'version', title: 'Version', values: r => [versionLabel(r)], sort: 'version' },
        { key: 'player', title: 'Player', values: playerNames, sort: 'games' },
    ];

    class FacetEngine {
        constructor(replays, defs) {
            this.replays = replays;
            this.defs = defs || FACETS;
            const n = replays.length;
            this.n = n;
            this.months = new Array(n);
            this.text = new Array(n);
            for (let i = 0; i < n; i++) {
                this.months[i] = (replays[i].file_date || '').slice(0, 7);
                this.text[i] = searchText(replays[i]);
            }
            this.facets = {};
            this.defs.forEach((def, fi) => {
                const index = new Map();
                const labels = [];
                const offsets = new Int32Array(n + 1);
                const flat = [];
                for (let i = 0; i < n; i++) {
                    offsets[i] = flat.length;
                    const seen = new Set();
                    for (const label of def.values(replays[i])) {
                        if (seen.has(label)) continue;
                        seen.add(label);
                        let id = index.get(label);
                        if (id === undefined) { id = labels.length; labels.push(label); index.set(label, id); }
                        flat.push(id);
                    }
                }
                offsets[n] = flat.length;
                const vals = Int32Array.from(flat);
                const totals = new Int32Array(labels.length);
                for (let k = 0; k < vals.length; k++) totals[vals[k]]++;
                this.facets[def.key] = {
                    def, bit: 1 << (fi + 2), index, labels, offsets, vals, totals,
                    selected: new Uint8Array(labels.length), selectedCount: 0,
                };
            });
            this.terms = [];
            this.range = null;
            this.failMask = new Uint8Array(n);
            this.visible = new Uint8Array(n).fill(1);
            this.visibleCount = n;
            this.counts = {};
            for (const key in this.facets) this.counts[key] = Int32Array.from(this.facets[key].totals);
        }

        /** Labels of a facet in display order. */
        order(key) {
            const f = this.facets[key];
            const labels = f.labels.slice();
            if (f.def.sort === 'version') return labels.sort(noneLast(versionCompareDesc));
            if (f.def.sort === 'games') {
                return labels.sort((a, b) =>
                    f.totals[f.index.get(b)] - f.totals[f.index.get(a)] || byName(a, b));
            }
            return labels.sort(byName);
        }

        toggle(key, label) {
            const f = this.facets[key];
            const id = f && f.index.get(label);
            if (id === undefined) return;
            f.selected[id] = f.selected[id] ? 0 : 1;
            f.selectedCount += f.selected[id] ? 1 : -1;
        }

        isSelected(key, label) {
            const f = this.facets[key];
            const id = f && f.index.get(label);
            return id !== undefined && f.selected[id] === 1;
        }

        clear(key) {
            for (const k of key ? [key] : Object.keys(this.facets)) {
                const f = this.facets[k];
                if (!f) continue;
                f.selected.fill(0);
                f.selectedCount = 0;
            }
        }

        activeCount() {
            let c = 0;
            for (const k in this.facets) c += this.facets[k].selectedCount;
            return c;
        }

        /** {facetKey: [labels]} for facets with a selection. */
        getSelection() {
            const out = {};
            for (const k in this.facets) {
                const f = this.facets[k];
                if (!f.selectedCount) continue;
                out[k] = f.labels.filter((_, id) => f.selected[id]);
            }
            return out;
        }

        setSelection(sel) {
            this.clear();
            for (const k in (sel || {})) {
                if (!this.facets[k] || !Array.isArray(sel[k])) continue;
                for (const label of sel[k]) if (!this.isSelected(k, label)) this.toggle(k, label);
            }
        }

        setSearch(q) { this.terms = searchTerms(q); }

        setDateRange(a, b) { this.range = a ? { a, b: b || a } : null; }

        compute() {
            const n = this.n, terms = this.terms, range = this.range;
            const keys = Object.keys(this.facets);
            const mask = this.failMask;
            let visibleCount = 0;
            for (let i = 0; i < n; i++) {
                let m = 0;
                if (terms.length) {
                    const t = this.text[i];
                    for (let k = 0; k < terms.length; k++) {
                        if (t.indexOf(terms[k]) === -1) { m |= 1; break; }
                    }
                }
                if (range) {
                    const ym = this.months[i];
                    if (!(ym >= range.a && ym <= range.b)) m |= 2;
                }
                for (let k = 0; k < keys.length; k++) {
                    const f = this.facets[keys[k]];
                    if (!f.selectedCount) continue;
                    let hit = false;
                    for (let j = f.offsets[i]; j < f.offsets[i + 1]; j++) {
                        if (f.selected[f.vals[j]]) { hit = true; break; }
                    }
                    if (!hit) m |= f.bit;
                }
                mask[i] = m;
                this.visible[i] = m === 0 ? 1 : 0;
                if (m === 0) visibleCount++;
            }
            this.visibleCount = visibleCount;
            for (let k = 0; k < keys.length; k++) {
                const f = this.facets[keys[k]];
                const counts = this.counts[keys[k]];
                counts.fill(0);
                const others = ~f.bit;
                for (let i = 0; i < n; i++) {
                    if (mask[i] & others) continue;
                    for (let j = f.offsets[i]; j < f.offsets[i + 1]; j++) counts[f.vals[j]]++;
                }
            }
            return this;
        }
    }

    return {
        FacetEngine, FACETS, NONE,
        tournamentLabel, stageLabel, mapLabel, versionLabel, playerNames,
        formatDuration, searchText, searchTerms, versionCompareDesc,
    };
});
