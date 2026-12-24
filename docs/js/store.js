/**
 * Browser cache for repeat visits (IndexedDB).
 *
 *  - meta/index: the last index.json (raw text + its version), so the table
 *    can render before the network answers (stale-while-revalidate).
 *  - replays: replay files as fetched (still gzipped, ~45 KB each), keyed by
 *    url + stored size, least-recently-used eviction above MAX_BYTES.
 *
 * Every call fails soft: no IndexedDB (private mode, old browser, blocked
 * storage) just means no cache, never a broken page.
 * Works as a browser global (window.LwgStore) and as a Node module (tests;
 * only the pure helpers are usable there).
 */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.LwgStore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    const DB_NAME = 'lwg-replays';
    const DB_VERSION = 1;
    const MAX_BYTES = 64 * 1024 * 1024;   // ~1,400 gzipped replays
    const MAX_ENTRIES = 3000;

    /** Which cached replays to drop: least recently used first, to 90% of the caps. */
    function planEviction(entries, maxBytes, maxEntries) {
        let bytes = 0;
        for (const e of entries) bytes += e.size || 0;
        if (bytes <= maxBytes && entries.length <= maxEntries) return [];
        // bytes: leave 10% headroom so a burst of downloads doesn't evict on every put;
        // entries: just get back under the cap
        const targetBytes = maxBytes * 0.9;
        const oldest = entries.slice().sort((a, b) => (a.used - b.used) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
        const drop = [];
        let count = entries.length;
        for (const e of oldest) {
            if (bytes <= targetBytes && count <= maxEntries) break;
            drop.push(e.key);
            bytes -= e.size || 0;
            count -= 1;
        }
        return drop;
    }

    /** A fetched index is "new" when its collection_info differs. */
    function indexVersion(data) {
        const c = (data && data.collection_info) || {};
        if (!c.timestamp && c.total_replays == null) return '';
        return [c.timestamp, c.total_replays, c.total_size, c.stored_size].join('|');
    }

    const replayKey = (url, storedSize) => `${url}|${storedSize == null ? '' : storedSize}`;

    let dbPromise = null;
    function open() {
        if (dbPromise) return dbPromise;
        dbPromise = new Promise(resolve => {
            try {
                if (typeof indexedDB === 'undefined') return resolve(null);
                const rq = indexedDB.open(DB_NAME, DB_VERSION);
                rq.onupgradeneeded = () => {
                    const db = rq.result;
                    if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta');
                    if (!db.objectStoreNames.contains('replays')) {
                        db.createObjectStore('replays', { keyPath: 'key' }).createIndex('used', 'used');
                    }
                };
                rq.onsuccess = () => resolve(rq.result);
                rq.onerror = () => resolve(null);
                rq.onblocked = () => resolve(null);
            } catch (e) {
                resolve(null);
            }
        });
        return dbPromise;
    }

    function request(storeName, mode, fn) {
        return open().then(db => new Promise(resolve => {
            if (!db) return resolve(undefined);
            try {
                const tx = db.transaction(storeName, mode);
                const rq = fn(tx.objectStore(storeName));
                let value;
                if (rq) rq.onsuccess = () => { value = rq.result; };
                tx.oncomplete = () => resolve(value);
                tx.onerror = () => resolve(undefined);
                tx.onabort = () => resolve(undefined);
            } catch (e) {
                resolve(undefined);
            }
        }));
    }

    const getIndex = () => request('meta', 'readonly', s => s.get('index'));
    const putIndex = (text, version) =>
        request('meta', 'readwrite', s => s.put({ text, version, saved: Date.now() }, 'index'));

    async function getReplay(url, storedSize) {
        const key = replayKey(url, storedSize);
        const hit = await request('replays', 'readonly', s => s.get(key));
        if (!hit) return null;
        // touch for LRU; not awaited
        request('replays', 'readwrite', s => s.put(Object.assign({}, hit, { used: Date.now() })));
        return hit.bytes instanceof Uint8Array ? hit.bytes : new Uint8Array(hit.bytes);
    }

    let evictTimer = null;
    async function putReplay(url, storedSize, bytes) {
        if (!bytes || bytes.length > MAX_BYTES / 8) return;
        await request('replays', 'readwrite', s => s.put({
            key: replayKey(url, storedSize), bytes, size: bytes.length, used: Date.now(),
        }));
        // batch eviction checks during bulk downloads
        clearTimeout(evictTimer);
        evictTimer = setTimeout(evict, 2000);
    }

    async function evict() {
        const db = await open();
        if (!db) return;
        const entries = await new Promise(resolve => {
            const out = [];
            try {
                const tx = db.transaction('replays', 'readonly');
                const cur = tx.objectStore('replays').openCursor();
                cur.onsuccess = () => {
                    const c = cur.result;
                    if (!c) return;
                    out.push({ key: c.value.key, size: c.value.size, used: c.value.used });
                    c.continue();
                };
                tx.oncomplete = () => resolve(out);
                tx.onerror = () => resolve(out);
            } catch (e) {
                resolve(out);
            }
        });
        const drop = planEviction(entries, MAX_BYTES, MAX_ENTRIES);
        if (drop.length) await request('replays', 'readwrite', s => { drop.forEach(k => s.delete(k)); return null; });
    }

    /** Drop the whole cache (used by tests and the cold-load measurement). */
    function wipe() {
        return new Promise(resolve => {
            try {
                const go = () => {
                    const rq = indexedDB.deleteDatabase(DB_NAME);
                    rq.onsuccess = rq.onerror = rq.onblocked = () => resolve();
                };
                if (dbPromise) dbPromise.then(db => { if (db) db.close(); dbPromise = null; go(); });
                else go();
            } catch (e) {
                resolve();
            }
        });
    }

    return {
        planEviction, indexVersion, replayKey,
        getIndex, putIndex, getReplay, putReplay, evict, wipe,
        MAX_BYTES, MAX_ENTRIES,
    };
});
