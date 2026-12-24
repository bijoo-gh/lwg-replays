/**
 * The filter panes above the table (replaces DataTables SearchPanes).
 *
 * Renders one pane per facet from a LwgFacets.FacetEngine, keeps one DOM node
 * per value, and on every change only rewrites counts and hidden flags — no
 * rebuild, no per-pane DataTables. Values whose count drops to 0 under the
 * other filters are hidden unless selected (same as cascadePanes).
 */
class FacetPanel {
    constructor(container, engine, { onChange, initCollapsed = false, badgeClass = null } = {}) {
        this.container = container;
        this.onChange = onChange || (() => {});
        this.badgeClass = badgeClass;
        this.collapsed = new Set(initCollapsed ? engine.defs.map(d => d.key) : []);
        this.paneSearch = {};
        this.container.addEventListener('click', e => this._onClick(e));
        this.container.addEventListener('input', e => this._onInput(e));
        this.setEngine(engine);
    }

    setEngine(engine) {
        this.engine = engine;
        this._build();
        this.update();
    }

    _el(tag, cls, text) {
        const n = document.createElement(tag);
        if (cls) n.className = cls;
        if (text != null) n.textContent = text;
        return n;
    }

    _build() {
        const root = this._el('div', 'fp');
        const head = this._el('div', 'fp-head');
        const title = this._el('div', 'fp-title', 'Filters Active - ');
        this.activeEl = this._el('span', 'fp-active', '0');
        title.appendChild(this.activeEl);
        const actions = this._el('div', 'fp-actions');
        for (const [act, label] of [['collapse', 'Collapse All'], ['show', 'Show All'], ['clear', 'Clear All']]) {
            const b = this._el('button', 'fp-action', label);
            b.type = 'button';
            b.dataset.act = act;
            actions.appendChild(b);
        }
        head.append(title, actions);

        const panes = this._el('div', 'fp-panes');
        this.panes = {};
        for (const def of this.engine.defs) {
            const pane = this._el('section', 'fp-pane');
            pane.dataset.key = def.key;
            pane.classList.toggle('collapsed', this.collapsed.has(def.key));

            const ph = this._el('div', 'fp-pane-head');
            const toggle = this._el('button', 'fp-pane-toggle');
            toggle.type = 'button';
            toggle.dataset.act = 'toggle-pane';
            toggle.setAttribute('aria-expanded', String(!this.collapsed.has(def.key)));
            const tt = this._el('span', 'fp-pane-title', def.title);
            const sel = this._el('span', 'fp-pane-sel');
            toggle.append(tt, sel);
            const clear = this._el('button', 'fp-pane-clear', '×');
            clear.type = 'button';
            clear.dataset.act = 'clear-pane';
            clear.title = `Clear ${def.title}`;
            clear.setAttribute('aria-label', `Clear ${def.title} filter`);
            ph.append(toggle, clear);

            const search = this._el('input', 'fp-pane-search');
            search.type = 'search';
            search.placeholder = `Search ${def.title}`;
            search.setAttribute('aria-label', `Search ${def.title} values`);
            search.value = this.paneSearch[def.key] || '';

            const list = this._el('ul', 'fp-list');
            const nodes = [];
            for (const label of this.engine.order(def.key)) {
                const li = this._el('li');
                const b = this._el('button', 'fp-opt');
                b.type = 'button';
                b.dataset.label = label;
                b.setAttribute('aria-pressed', 'false');
                const cls = this.badgeClass && this.badgeClass(def.key, label);
                const name = cls
                    ? this._el('span', `fp-label tournament-badge ${cls}`, label)
                    : this._el('span', 'fp-label', label);
                const count = this._el('span', 'fp-count');
                b.append(name, count);
                li.appendChild(b);
                list.appendChild(li);
                nodes.push({
                    li, button: b, countEl: count, label, lower: label.toLowerCase(),
                    id: this.engine.facets[def.key].index.get(label), shown: '', hidden: null, pressed: null,
                });
            }
            pane.append(ph, search, list);
            panes.appendChild(pane);
            this.panes[def.key] = { pane, sel, clear, search, nodes };
        }
        root.append(head, panes);
        this.container.replaceChildren(root);
    }

    /** Rewrite counts, pressed state and visibility from the engine. */
    update() {
        const e = this.engine;
        this.activeEl.textContent = String(e.activeCount());
        for (const key in this.panes) {
            const p = this.panes[key];
            const f = e.facets[key];
            const counts = e.counts[key];
            const q = (this.paneSearch[key] || '').trim().toLowerCase();
            for (const n of p.nodes) {
                const c = counts[n.id], total = f.totals[n.id];
                const pressed = f.selected[n.id] === 1;
                const text = c === total ? String(total) : `${c} / ${total}`;
                if (n.shown !== text) { n.countEl.textContent = text; n.shown = text; }
                if (n.pressed !== pressed) {
                    n.button.setAttribute('aria-pressed', String(pressed));
                    n.button.classList.toggle('selected', pressed);
                    n.pressed = pressed;
                }
                const hidden = (c === 0 && !pressed) || (q !== '' && n.lower.indexOf(q) === -1);
                if (n.hidden !== hidden) { n.li.hidden = hidden; n.hidden = hidden; }
            }
            p.sel.textContent = f.selectedCount ? ` (${f.selectedCount})` : '';
            p.clear.hidden = !f.selectedCount;
            p.pane.classList.toggle('has-selection', f.selectedCount > 0);
        }
    }

    _onClick(ev) {
        const opt = ev.target.closest('.fp-opt');
        if (opt) {
            const key = opt.closest('.fp-pane').dataset.key;
            this.engine.toggle(key, opt.dataset.label);
            this.onChange();
            return;
        }
        const btn = ev.target.closest('[data-act]');
        if (!btn) return;
        const act = btn.dataset.act;
        if (act === 'clear') { this.engine.clear(); this.onChange(); }
        else if (act === 'collapse') this._setCollapsed(this.engine.defs.map(d => d.key), true);
        else if (act === 'show') this._setCollapsed(this.engine.defs.map(d => d.key), false);
        else if (act === 'toggle-pane') {
            const key = btn.closest('.fp-pane').dataset.key;
            this._setCollapsed([key], !this.collapsed.has(key));
        } else if (act === 'clear-pane') {
            this.engine.clear(btn.closest('.fp-pane').dataset.key);
            this.onChange();
        }
    }

    _onInput(ev) {
        if (!ev.target.classList.contains('fp-pane-search')) return;
        const key = ev.target.closest('.fp-pane').dataset.key;
        this.paneSearch[key] = ev.target.value;
        this.update();
    }

    _setCollapsed(keys, collapsed) {
        for (const key of keys) {
            if (collapsed) this.collapsed.add(key); else this.collapsed.delete(key);
            const p = this.panes[key];
            if (!p) continue;
            p.pane.classList.toggle('collapsed', collapsed);
            p.pane.querySelector('.fp-pane-toggle').setAttribute('aria-expanded', String(!collapsed));
        }
    }
}
