const GAME_URL = 'https://littlewargame.com/play/';
// First LWG Replay Loader version that unpacks gzipped replays.
const MIN_LOADER_VERSION = '0.2.0';
// Filters (search + facet selections) survive a reload.
const FILTER_STATE_KEY = 'lwg-filters-v1';
// Parallel fetches for "Download filtered replays".
const BULK_CONCURRENCY = 6;
// Only needed for bulk download, so it loads on first use.
const JSZIP_URL = 'https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js';

function loadScriptOnce(src) {
    loadScriptOnce.cache = loadScriptOnce.cache || {};
    if (!loadScriptOnce.cache[src]) {
        loadScriptOnce.cache[src] = new Promise((resolve, reject) => {
            const s = document.createElement('script');
            s.src = src;
            s.onload = resolve;
            s.onerror = () => { delete loadScriptOnce.cache[src]; reject(new Error(`could not load ${src}`)); };
            document.head.appendChild(s);
        });
    }
    return loadScriptOnce.cache[src];
}

class ReplayBrowser {
    constructor() {
        this.table = null;
        this.timeline = null;
        this.engine = null;             // LwgFacets.FacetEngine over the current index
        this.panel = null;              // FacetPanel
        this.dateRange = null;          // {a: 'YYYY-MM', b: 'YYYY-MM'} inclusive
        this.downloadQueue = [];
        this.isDownloading = false;
        this.totals = { count: 0, size: 0 };
        this.byUrl = new Map();         // url -> index entry (stored_size for the cache key)
        this.hasLoader = false;
        this.pendingWatchLink = null;
        this.indexVersion = '';
        this.timing = { start: performance.now() };
        window.__lwgTiming = this.timing;
        this.watchLoader();
        this.init();
    }

    // The game has no built-in way to open a replay from a link yet, so the
    // watch buttons need the LWG Replay Loader extension, which announces
    // itself on this page. Until then they explain themselves instead.
    watchLoader() {
        const mark = () => {
            // Replays are stored gzipped (.json.gz) since loader 0.2.0; an
            // older loader would fetch the compressed bytes and fail to parse
            // them, so it is treated as missing (the modal says to update).
            this.loaderVersion = document.documentElement.getAttribute('data-lwg-loader');
            this.hasLoader = ReplayBrowser.versionAtLeast(this.loaderVersion, MIN_LOADER_VERSION);
            document.documentElement.classList.toggle('has-lwg-loader', this.hasLoader);
        };
        mark();
        window.addEventListener('lwg-loader-ready', mark);
    }

    watchUrl(url) {
        const replay = new URL(`replays/${url}`, location.href).href;
        return `${GAME_URL}#replay=${encodeURIComponent(replay)}`;
    }

    onWatchClick(event, url) {
        if (this.hasLoader) return true;   // let the link open the game
        event.preventDefault();
        // The link itself is doubly encoded (a URL nested inside a URL), which
        // reads as line noise -- show the replay, keep the link for copying.
        this.pendingWatchLink = this.watchUrl(url);
        document.getElementById('watch-url').textContent = decodeURIComponent(url);
        const outdated = document.getElementById('loader-outdated');
        if (outdated) {
            outdated.classList.toggle('hidden', !this.loaderVersion);
            const v = document.getElementById('loader-installed-version');
            if (v) v.textContent = this.loaderVersion || '';
        }
        document.getElementById('watch-anyway').href = this.pendingWatchLink;
        document.getElementById('loader-modal').classList.remove('hidden');
        return false;
    }

    /*
     * Stale-while-revalidate: render the index cached in IndexedDB right away
     * (repeat visits), then ask the server. `cache: 'no-cache'` makes the
     * browser revalidate with the ETag, so an unchanged index costs a 304 and
     * no download. If the server's index is newer, the table refreshes in place.
     */
    async init() {
        let cached = null;
        try {
            cached = await LwgStore.getIndex();
            if (cached && cached.text) {
                const data = JSON.parse(cached.text);
                this.indexVersion = cached.version || LwgStore.indexVersion(data);
                this.timing.dataReady = performance.now();
                this.render(data, 'cache');
            }
        } catch (error) {
            console.warn('Ignoring unreadable cached index:', error);
            cached = null;
        }

        try {
            const response = await fetch('replays/index.json', { cache: 'no-cache' });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const text = await response.text();
            const data = JSON.parse(text);
            const version = LwgStore.indexVersion(data);
            if (!this.engine) {
                this.timing.dataReady = performance.now();
                this.render(data, 'network');
            } else if (version !== this.indexVersion) {
                this.refresh(data);
            }
            if (!cached || cached.version !== version) LwgStore.putIndex(text, version);
            this.indexVersion = version;
        } catch (error) {
            if (this.engine) {
                console.warn('Index revalidation failed; showing the cached copy:', error);
            } else {
                console.error('Failed to load replay data:', error);
                this.showError('Failed to load replay data. Please try again later.');
            }
        }
    }

    /** First render: engine, panes, table, timeline, listeners. */
    render(data, source) {
        this.setCollectionInfo(data);
        this.engine = new LwgFacets.FacetEngine(data.replays);
        this.restoreFilters();
        this.engine.compute();

        this.setupTableFilter();
        this.initializeDataTable(data.replays);
        this.timing.firstRows = performance.now();
        this.timing.source = source;
        performance.mark('lwg:first-rows');

        this.panel = new FacetPanel(document.getElementById('facet-panel'), this.engine, {
            onChange: () => this.apply(),
            initCollapsed: window.matchMedia('(max-width: 720px)').matches,
            badgeClass: (key, label) => key === 'tournament'
                ? this.getTournamentClassName(this.tournamentTypeOf(label)) : null,
        });
        this.setupTimeline(data.replays);
        this.setupEventListeners();
        this.timing.ready = performance.now();
    }

    /** A newer index arrived after rendering from cache: swap data in place. */
    refresh(data) {
        const selection = this.engine.getSelection();
        this.setCollectionInfo(data);
        this.engine = new LwgFacets.FacetEngine(data.replays);
        this.engine.setSelection(selection);
        this.engine.setSearch(this.searchInput ? this.searchInput.value : '');
        if (this.dateRange) this.engine.setDateRange(this.dateRange.a, this.dateRange.b);
        this.engine.compute();
        this.panel.setEngine(this.engine);
        this.timeline.setReplays(data.replays);
        this.table.clear().rows.add(data.replays).draw(false);
        this.updateFilteredStats();
        this.timing.refreshed = performance.now();
    }

    setCollectionInfo(data) {
        if (data.collection_info?.timestamp) {
            const collectionDate = new Date(data.collection_info.timestamp).toISOString().split('T')[0];
            document.getElementById('collection-date').textContent = collectionDate;
        }
        this.totals = {
            count: data.replays.length,
            size: data.replays.reduce((s, r) => s + (r.file_size || 0), 0),
        };
        this.byUrl = new Map(data.replays.map(r => [r.url, r]));
        this.tournamentTypes = new Map();
        for (const r of data.replays) {
            const label = LwgFacets.tournamentLabel(r);
            if (!this.tournamentTypes.has(label)) {
                this.tournamentTypes.set(label, (r.tournament_info && r.tournament_info.tournament_type) || '');
            }
        }
    }

    tournamentTypeOf(label) {
        return (this.tournamentTypes && this.tournamentTypes.get(label)) || '';
    }

    /** Filter change → recount, redraw the table, update panes, stats, saved state. */
    apply() {
        this.engine.compute();
        this.table.draw();
        this.panel.update();
        this.updateFilteredStats();
        this.saveFilters();
    }

    saveFilters() {
        try {
            localStorage.setItem(FILTER_STATE_KEY, JSON.stringify({
                search: this.searchInput ? this.searchInput.value : '',
                facets: this.engine.getSelection(),
            }));
        } catch (e) { /* storage full or blocked: filters just won't persist */ }
    }

    restoreFilters() {
        let saved = null;
        try {
            saved = JSON.parse(localStorage.getItem(FILTER_STATE_KEY) || 'null');
            // the old DataTables stateSave entry is no longer used
            Object.keys(localStorage)
                .filter(k => k.startsWith('DataTables_replays-table'))
                .forEach(k => localStorage.removeItem(k));
        } catch (e) { saved = null; }
        this.savedSearch = (saved && typeof saved.search === 'string') ? saved.search : '';
        if (saved && saved.facets) this.engine.setSelection(saved.facets);
        this.engine.setSearch(this.savedSearch);
    }

    /* The table shows exactly the rows the engine marks visible. */
    setupTableFilter() {
        if (this.filterInstalled) return;
        this.filterInstalled = true;
        $.fn.dataTable.ext.search.push((settings, data, dataIndex) => {
            if (settings.nTable.id !== 'replays-table') return true;
            return !this.engine || this.engine.visible[dataIndex] === 1;
        });
    }

    setupTimeline(replays) {
        const container = document.getElementById('timeline');
        this.timeline = new ActivityTimeline(container, replays, (a, b) => {
            this.dateRange = a ? { a, b } : null;
            this.engine.setDateRange(a, b);
            this.updateRangeIndicator();
            this.updateRangeHash();
            this.apply();
        });
        document.getElementById('range-clear').addEventListener('click', () => {
            this.timeline.clear();
        });

        // restore a shared link like #range=2025-01:2025-06
        const m = location.hash.match(/range=(\d{4}-\d{2}):(\d{4}-\d{2})/);
        if (m) this.timeline.setRange(m[1], m[2]);
    }

    updateRangeHash() {
        const url = this.dateRange
            ? `#range=${this.dateRange.a}:${this.dateRange.b}`
            : location.pathname + location.search;
        history.replaceState(null, '', url);
    }

    updateRangeIndicator() {
        const box = document.getElementById('range-indicator');
        const text = document.getElementById('range-text');
        if (!this.dateRange) {
            box.classList.add('hidden');
            return;
        }
        const label = ym => {
            const [y, m] = ym.split('-');
            return new Date(Number(y), Number(m) - 1, 1)
                .toLocaleString('en', { month: 'short' }) + ' ' + y;
        };
        text.textContent = this.dateRange.a === this.dateRange.b
            ? label(this.dateRange.a)
            : `${label(this.dateRange.a)} – ${label(this.dateRange.b)}`;
        box.classList.remove('hidden');
    }

    /* Our own search box (DataTables' built-in one can't feed the pane counts). */
    setupSearchBox() {
        const slot = document.querySelector('#replays-table_wrapper .lwg-search-slot');
        const label = document.createElement('label');
        label.className = 'lwg-search';
        label.textContent = 'Search: ';
        const input = document.createElement('input');
        input.type = 'search';
        input.id = 'replay-search';
        input.placeholder = 'player, map, version…';
        input.setAttribute('aria-controls', 'replays-table');
        input.value = this.savedSearch || '';
        label.appendChild(input);
        slot.appendChild(label);
        this.searchInput = input;
        let timer = null;
        input.addEventListener('input', () => {
            clearTimeout(timer);
            timer = setTimeout(() => {
                this.engine.setSearch(input.value);
                this.apply();
            }, 120);
        });
    }

    initializeDataTable(replays) {
        var that = this;
        this.table = $('#replays-table').DataTable({
            createdRow: function (row, data) {
                $(row).attr('title', data.filename);
            },
            data: replays,
            // only the rows on screen get DOM nodes
            deferRender: true,
            autoWidth: false,
            // l = page length, our search box, r/t/i/p = table, info, paging
            dom: '<"dt-top"l<"lwg-search-slot">>rtip',
            columns: [
                {
                    data: 'file_date',
                    className: 'col-date',
                    responsivePriority: 1,
                    render: {
                        _: data => (data || '').slice(0, 10),
                        sort: data => data || '',
                        filter: data => (data || '').slice(0, 10),
                    },
                    type: 'string'
                },
                {
                    data: 'map',
                    type: 'string',
                    responsivePriority: 5,
                },
                {
                    data: 'players',
                    type: 'string',
                    responsivePriority: 2,
                    render: function (data) {
                        return data.map(p =>
                            p.clan ? `${p.name} [${p.clan}]` : p.name
                        ).join(' vs ');
                    }
                },
                {
                    data: function (row) {
                        return (row.tournament_info && row.tournament_info.tournament_type) || '';
                    },
                    defaultContent: '',
                    type: 'string',
                    responsivePriority: 4,
                    render: function (data, type, row) {
                        // Casual games get a real label instead of a blank
                        if (!data) {
                            return (type === 'display')
                                ? '<span class="tournament-badge default">Casual</span>'
                                : 'Casual';
                        }
                        const className = that.getTournamentClassName(data);
                        const season = row.tournament_info && row.tournament_info.season
                            ? ` S${row.tournament_info.season}` : '';
                        if (type === 'display') {
                            return `<span class="tournament-badge ${className}">${data}${season}</span>`;
                        }
                        return data + season;
                    }
                },
                {
                    data: function (row) {
                        const label = LwgFacets.stageLabel(row);
                        return label === LwgFacets.NONE ? '' : label;
                    },
                    type: 'string',
                    responsivePriority: 6,
                },
                {
                    data: 'game_version',
                    type: 'string',
                    responsivePriority: 8,
                },
                {
                    data: 'duration_seconds',
                    className: 'col-duration',
                    defaultContent: '',
                    responsivePriority: 7,
                    render: {
                        _: (data) => this.formatDuration(data),
                        sort: (data) => data ?? -1,
                        filter: (data) => this.formatDuration(data)
                    },
                    type: 'num'
                },
                {
                    data: 'file_size',
                    className: 'col-size',
                    responsivePriority: 9,
                    render: {
                        _: (data) => this.formatFileSize(data),
                        sort: (data) => data,
                        filter: (data) => data
                    },
                    type: 'num'
                },
                {
                    data: 'url',
                    orderable: false,
                    searchable: false,
                    type: 'html',
                    responsivePriority: 3,
                    render: (data) => `
                        <a class="watch-button" href="${that.watchUrl(data)}"
                           target="_blank" rel="noopener noreferrer"
                           title="Watch this replay in Little War Game"
                           onclick="return browser.onWatchClick(event, '${data}')">
                            <svg fill="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                                <path d="M8 5v14l11-7z"/>
                            </svg>
                            watch
                        </a>
                        <button class="download-button" onclick="browser.downloadReplay('${data}')">
                            <svg fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2"
                                    d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"/>
                            </svg>
                            .lwg
                        </button>`
                }
            ],
            order: [[0, 'desc']],
            pageLength: 25,
            // Responsive (column collapsing) costs ~0.4 s at startup in Firefox.
            // Narrow screens need it before the first paint; wide ones get it
            // right after, so the first rows show sooner.
            responsive: ReplayBrowser.isNarrow(),
        });
        if (!ReplayBrowser.isNarrow()) {
            const later = window.requestIdleCallback || (fn => setTimeout(fn, 50));
            later(() => {
                // the API always has .responsive; the per-table instance is _responsive
                if (!this.table.settings()[0]._responsive) new $.fn.dataTable.Responsive(this.table);
            }, { timeout: 1000 });
        }
        this.setupSearchBox();
    }

    static isNarrow() {
        return window.matchMedia('(max-width: 1100px)').matches;
    }

    // Replays are stored gzipped (.json.gz). Decide by the gzip magic bytes,
    // not the extension: a server that sends Content-Encoding: gzip has the
    // browser unpack it already, and plain .json files may still appear.
    // Fetched bytes are kept in IndexedDB, so a second download is instant.
    async fetchReplayBytes(url) {
        const entry = this.byUrl.get(url);
        const storedSize = entry ? entry.stored_size : null;
        let raw = await LwgStore.getReplay(url, storedSize);
        if (!raw) {
            const response = await fetch(`replays/${url}`);
            if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
            raw = new Uint8Array(await response.arrayBuffer());
            LwgStore.putReplay(url, storedSize, raw);
        }
        return ReplayBrowser.gunzipIfNeeded(raw);
    }

    static async gunzipIfNeeded(bytes) {
        if (bytes.length < 2 || bytes[0] !== 0x1f || bytes[1] !== 0x8b) return bytes;
        if (typeof DecompressionStream === 'undefined') {
            throw new Error('this browser cannot unpack compressed replays (no DecompressionStream)');
        }
        const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
        return new Uint8Array(await new Response(stream).arrayBuffer());
    }

    // The name users get: X.json.gz -> X.json
    static plainName(url) {
        return url.split('/').pop().replace(/\.gz$/i, '');
    }

    static versionAtLeast(version, minimum) {
        if (!version) return false;
        const a = String(version).split('.').map(n => parseInt(n, 10) || 0);
        const b = String(minimum).split('.').map(n => parseInt(n, 10) || 0);
        for (let i = 0; i < Math.max(a.length, b.length); i++) {
            if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
        }
        return true;
    }

    getTournamentClassName(type) {
        const classMap = {
            'Pro League': 'pro-league',
            'Closed Event Cup': 'cup',
            'Global League': 'global-league',
            'LWG500': 'lwg500',
            'Ranked Ladder': 'ranked',
        };
        return classMap[type] || 'default';
    }

    formatFileSize(bytes) {
        if (!bytes) return '0 B';
        const k = 1024;
        const sizes = ['B', 'KB', 'MB', 'GB'];
        const i = Math.floor(Math.log(bytes) / Math.log(k));
        return `${parseFloat((bytes / Math.pow(k, i)).toFixed(1))} ${sizes[i]}`;
    }

    // Game length as the client shows it: m:ss, or h:mm:ss past an hour
    formatDuration(seconds) {
        return LwgFacets.formatDuration(seconds);
    }

    setupEventListeners() {
        document.getElementById('close-loader-modal')?.addEventListener('click', () => {
            document.getElementById('loader-modal').classList.add('hidden');
        });
        document.getElementById('copy-watch-link')?.addEventListener('click', async (event) => {
            const button = event.currentTarget;
            try {
                await navigator.clipboard.writeText(this.pendingWatchLink || '');
                button.textContent = 'Copied';
            } catch (error) {
                button.textContent = 'Copy failed';
            }
            setTimeout(() => { button.textContent = 'Copy watch link'; }, 2000);
        });
        document.getElementById('download-filtered').addEventListener('click', () => {
            this.downloadFilteredReplays();
        });
        document.getElementById('cancel-download')?.addEventListener('click', () => {
            this.cancelDownload();
        });
        this.updateFilteredStats();
    }

    /** Rows the filters let through, in index order. */
    filteredRows() {
        const out = [];
        const replays = this.engine.replays, visible = this.engine.visible;
        for (let i = 0; i < replays.length; i++) if (visible[i]) out.push(replays[i]);
        return out;
    }

    updateFilteredStats() {
        const filteredData = this.filteredRows();
        const totalSize = filteredData.reduce((sum, replay) => sum + replay.file_size, 0);
        const sizeMB = (totalSize / (1024 * 1024)).toFixed(1);

        document.getElementById('filtered-count').textContent = filteredData.length;
        document.getElementById('filtered-size').textContent = `${sizeMB} MB`;

        // stat tiles reflect the current filter slice
        const players = new Set();
        const maps = new Set();
        filteredData.forEach(r => {
            r.players.forEach(p => players.add(p.name));
            if (r.map) maps.add(r.map);
        });
        const filtered = filteredData.length !== this.totals.count;
        document.getElementById('stat-replays').textContent =
            filteredData.length.toLocaleString();
        document.getElementById('stat-replays-sub').textContent =
            filtered ? `of ${this.totals.count.toLocaleString()}` : '';
        document.getElementById('stat-size').textContent =
            totalSize >= 1024 * 1024 * 1024
                ? `${(totalSize / 1073741824).toFixed(2)} GB`
                : `${Math.round(totalSize / 1048576)} MB`;
        document.getElementById('stat-players').textContent =
            players.size.toLocaleString();
        document.getElementById('stat-maps').textContent =
            maps.size.toLocaleString();
    }

    async downloadFilteredReplays() {
        const filteredData = this.filteredRows();
        if (filteredData.length === 0) {
            this.showError('No replays match the current filters');
            return;
        }

        const totalSize = filteredData.reduce((sum, replay) => sum + replay.file_size, 0);
        const sizeMB = (totalSize / (1024 * 1024)).toFixed(1);

        if (!confirm(`Download ${filteredData.length} replays (${sizeMB} MB)?`)) {
            return;
        }

        this.downloadQueue = [...filteredData];
        this.showDownloadModal(filteredData.length, sizeMB);
        this.startDownload();
    }

    async startDownload() {
        if (this.isDownloading || this.downloadQueue.length === 0) return;

        this.isDownloading = true;
        try {
            if (typeof JSZip === 'undefined') await loadScriptOnce(JSZIP_URL);
        } catch (error) {
            this.isDownloading = false;
            this.hideDownloadModal();
            this.showError('Could not load the zip library. Please try again.');
            return;
        }
        const zip = new JSZip();
        const total = this.downloadQueue.length;
        let processed = 0;

        // a few fetches in flight at once; each worker takes the next replay
        const worker = async () => {
            while (this.downloadQueue.length > 0 && this.isDownloading) {
                const replay = this.downloadQueue.shift();
                const bytes = await this.fetchReplayBytes(replay.url);
                if (!this.isDownloading) return;
                const pathParts = replay.url.split('/');
                pathParts.pop();
                const filename = ReplayBrowser.plainName(replay.url);
                const folderPath = pathParts.join('/');
                zip.file(folderPath ? `${folderPath}/${filename}` : filename, bytes);
                processed++;
                this.updateDownloadProgress(processed, total);
            }
        };

        try {
            await Promise.all(Array.from({ length: Math.min(BULK_CONCURRENCY, total) }, worker));

            if (this.isDownloading) {
                const content = await zip.generateAsync({ type: 'blob' });
                const downloadUrl = URL.createObjectURL(content);
                const link = document.createElement('a');
                link.href = downloadUrl;
                link.download = `lwg-replays-${new Date().toISOString().split('T')[0]}.zip`;
                document.body.appendChild(link);
                link.click();
                document.body.removeChild(link);
                URL.revokeObjectURL(downloadUrl);
            }
        } catch (error) {
            console.error('Download failed:', error);
            this.showError('Failed to download replays. Please try again.');
        } finally {
            this.isDownloading = false;
            this.downloadQueue = [];
            this.hideDownloadModal();
        }
    }

    cancelDownload() {
        this.isDownloading = false;
        this.downloadQueue = [];
        this.hideDownloadModal();
    }

    async downloadReplay(url) {
        try {
            const bytes = await this.fetchReplayBytes(url);
            const blob = new Blob([bytes], { type: 'application/json' });
            const downloadUrl = URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.href = downloadUrl;
            link.download = ReplayBrowser.plainName(url);
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);
            URL.revokeObjectURL(downloadUrl);
        } catch (error) {
            console.error('Download failed:', error);
            this.showError('Failed to download replay. Please try again.');
        }
    }

    showDownloadModal(count, size) {
        const modal = document.getElementById('download-modal');
        document.getElementById('download-count').textContent = count;
        document.getElementById('download-size').textContent = size;
        document.getElementById('download-total').textContent = count;
        document.getElementById('download-current').textContent = '0';
        modal.classList.remove('hidden');
    }

    hideDownloadModal() {
        document.getElementById('download-modal').classList.add('hidden');
    }

    updateDownloadProgress(current, total) {
        document.getElementById('download-current').textContent = current;
        const percentage = (current / total) * 100;
        document.querySelector('#download-progress .progress-fill').style.width = `${percentage}%`;
    }

    showError(message) {
        alert(message);
    }
}
