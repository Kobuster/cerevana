// Server sync for a self-hosted Cerevana (fork addition, Kobuster/cerevana).
//
// Active only when the page is served by the companion server (Scripts
// cerevana/server.py): there GET api/state answers with JSON. On cerevana.com
// or a plain static server the request fails or 404s and this file does
// nothing.
//
// Model: the server holds ONE state (the same shape as an "Export data" file,
// v7) and a revision number. The server always wins:
// - page load: if the server's revision differs from the one this browser
//   last synced, the server state replaces everything local (history,
//   profiles, settings, appearance), then the page reloads once.
// - while open: every PUSH_EVERY_MS and when the page goes to the background,
//   the local state is pushed if it changed. The push names the revision it
//   is based on; if the server has moved on (another device saved since this
//   page loaded), the server refuses it and this page reloads from the server.
//   Unpushed changes of such a stale page are dropped.
// Not synced: the custom background image (the export leaves it out too).
// Needs history-transfer.js and db.js loaded before it.
(() => {
    const REV_KEY = 'cerevana-sync-rev';
    const HASH_KEY = 'cerevana-sync-hash';
    const PUSH_EVERY_MS = 20000;
    let rev = 0;
    let active = false;
    let busy = false;

    // ids are per-device autoIncrement keys; the importers drop them anyway,
    // and leaving them out keeps a pulled state byte-identical when re-read
    const stripIds = rows => rows.map(({ id, ...row }) => row);

    async function snapshot() {
        const [rrtHistory, quadboxGames, cctHistory, testScores] = await Promise.all(
            [getAllRRTProgress(), getAllQuadBoxGames(), getAllCctSessions(), getAllTestScores()]);
        const app = getLocalStorageObj(appStateKey) || {};
        return {
            exportVersion: 7,
            score: app.score ?? 0, questions: app.questions ?? [],
            rrtHistory: stripIds(rrtHistory), quadboxGames: stripIds(quadboxGames),
            cctHistory: stripIds(cctHistory), testScores: stripIds(testScores),
            appState: app,
            rrtProfiles: getLocalStorageObj(profilesKey), rrtSelectedProfile: getLocalStorageObj(selectedProfileKey),
            nbackProfiles: getLocalStorageObj('sllgms-v3-nback-profiles'), nbackSelectedProfile: getLocalStorageObj('sllgms-v3-nback-selected-profile'),
            cctProfiles: getLocalStorageObj('sllgms-v3-cct-profiles'), cctSelectedProfile: getLocalStorageObj('sllgms-v3-cct-selected-profile'),
            nbackSettings: getLocalStorageObj('quad-box-settings'), cctSettings: getLocalStorageObj('cct-settings'),
        };
    }

    // FNV-1a over the JSON text: change detection only, no crypto needed
    function hash(text) {
        let h = 0x811c9dc5;
        for (let i = 0; i < text.length; i++) {
            h ^= text.charCodeAt(i);
            h = Math.imul(h, 0x01000193);
        }
        return `${text.length}:${(h >>> 0).toString(16)}`;
    }

    function overlay(message) {
        let el = document.getElementById('server-sync-overlay');
        if (!el) {
            el = document.createElement('div');
            el.id = 'server-sync-overlay';
            el.style.cssText = 'position:fixed;inset:0;z-index:99999;display:flex;align-items:center;'
                + 'justify-content:center;background:rgba(0,0,0,.75);color:#fff;font:16px sans-serif;'
                + 'padding:2em;text-align:center';
            document.body.appendChild(el);
        }
        el.textContent = message;
    }

    // the overwrite branch of handleHistoryImport, without dialogs, and
    // without save(): on rrt.html save() would write the page's in-memory
    // profiles over the ones just restored
    async function apply(data) {
        await importRRTRows(Array.isArray(data.rrtHistory) ? data.rrtHistory : [], true);
        await importQuadBoxGames(Array.isArray(data.quadboxGames) ? data.quadboxGames : [], true);
        await importCctRows(Array.isArray(data.cctHistory) ? data.cctHistory : [], true);
        await importTestScoreRows(Array.isArray(data.testScores) ? data.testScores : [], true);
        const put = (key, value) => (value === undefined || value === null)
            ? localStorage.removeItem(key) : setLocalStorageObj(key, value);
        put(profilesKey, data.rrtProfiles);
        put(selectedProfileKey, data.rrtSelectedProfile);
        put('sllgms-v3-nback-profiles', data.nbackProfiles);
        put('sllgms-v3-nback-selected-profile', data.nbackSelectedProfile);
        put('sllgms-v3-cct-profiles', data.cctProfiles);
        put('sllgms-v3-cct-selected-profile', data.cctSelectedProfile);
        put('quad-box-settings', data.nbackSettings);
        put('cct-settings', data.cctSettings);
        const app = { ...(data.appState || {}) };
        app.questions = Array.isArray(data.questions) ? data.questions : [];
        app.score = typeof data.score === 'number' ? data.score : 0;
        setLocalStorageObj(appStateKey, app);
    }

    async function pull(server) {
        overlay('Loading your data from the server…');
        await apply(server.data);
        localStorage.setItem(REV_KEY, String(server.rev));
        localStorage.setItem(HASH_KEY, hash(JSON.stringify(await snapshot())));
        location.reload();
    }

    async function pushIfChanged() {
        if (!active || busy) return;
        busy = true;
        try {
            const body = JSON.stringify(await snapshot());
            const h = hash(body);
            if (h === localStorage.getItem(HASH_KEY) && String(rev) === localStorage.getItem(REV_KEY)) return;
            const res = await fetch(`api/state?base=${rev}`, {
                method: 'PUT', credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body, keepalive: body.length < 60000,
            });
            if (res.status === 409) {
                active = false;
                overlay('Another device saved newer data. Reloading…');
                setTimeout(() => location.reload(), 1500);
                return;
            }
            if (!res.ok) return; // next tick tries again
            rev = (await res.json()).rev;
            localStorage.setItem(REV_KEY, String(rev));
            localStorage.setItem(HASH_KEY, h);
        } catch (e) {
            // offline or server down: next tick tries again
        } finally {
            busy = false;
        }
    }

    async function start() {
        let server;
        try {
            const res = await fetch('api/state', { cache: 'no-store', credentials: 'same-origin' });
            if (!res.ok || !(res.headers.get('Content-Type') || '').includes('application/json')) return;
            server = await res.json();
        } catch (e) {
            return; // not served by the sync server
        }
        if (typeof server?.rev !== 'number') return;
        const localRev = Number(localStorage.getItem(REV_KEY) || 0);
        if (server.rev > 0 && server.data && server.rev !== localRev) {
            try { await pull(server); } catch (e) { overlay('Loading from the server failed: ' + e); }
            return;
        }
        rev = server.rev;
        active = true;
        await pushIfChanged();
        setInterval(pushIfChanged, PUSH_EVERY_MS);
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'hidden') pushIfChanged();
        });
    }

    start();
})();
