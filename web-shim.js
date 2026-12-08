// web-shim.js: lets WebToEpub's extension code run as an ordinary web page (GitHub Pages).
// Loaded before WebToEpub's own scripts. It stands in for the chrome.* extension APIs:
//   i18n -> English messages (web-messages.js), storage.local -> IndexedDB, downloads -> a normal file download,
//   tabs.create -> new browser tab. Other sites' pages are fetched through the relay Worker (worker/),
//   because browsers don't let a web page read another site's pages directly (CORS).
"use strict";

const WEB_RELAY = (location.hostname === "localhost" && new URLSearchParams(location.search).get("relay"))
    || (location.hostname === "localhost" ? "http://localhost:8787/" : "https://webtoepub-fetch.yszcb4vfmh.workers.dev/");

(function () {
    const messages = window.WEB_MESSAGES || {};

    function getMessage(key, subs) {
        let name = String(key).replace(/^__MSG_/, "").replace(/__$/, "");
        // messages.json keys look like "__MSG_label_Title__"
        let full = "__MSG_" + name + "__";
        let entry = messages[full] ?? messages[name]
            ?? messages[Object.keys(messages).find(k => k.toLowerCase() === full.toLowerCase())];
        if (!entry) return "";
        let text = entry.message;
        if (entry.placeholders) {
            for (let [ph, def] of Object.entries(entry.placeholders)) {
                text = text.replace(new RegExp("\\$" + ph + "\\$", "gi"), def.content);
            }
        }
        if (subs != null) {
            if (!Array.isArray(subs)) subs = [subs];
            text = text.replace(/\$(\d)/g, (m, n) => subs[n - 1] ?? "");
        }
        return text.replace(/\$\$/g, "$");
    }

    // ---- storage.local on IndexedDB (the Library keeps whole EPUBs here) ----
    let dbPromise = null;
    function db() {
        dbPromise ??= new Promise((resolve, reject) => {
            let req = indexedDB.open("webtoepub", 1);
            req.onupgradeneeded = () => req.result.createObjectStore("kv");
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
        return dbPromise;
    }
    async function tx(mode, work) {
        let d = await db();
        return new Promise((resolve, reject) => {
            let t = d.transaction("kv", mode);
            let store = t.objectStore("kv");
            let result = work(store);
            t.oncomplete = () => resolve(result?.value ?? result);
            t.onerror = () => reject(t.error);
        });
    }
    function keysOf(arg) {
        if (arg == null) return null;
        if (typeof arg === "string") return [arg];
        if (Array.isArray(arg)) return arg;
        return Object.keys(arg);
    }
    async function storageGet(arg) {
        let wanted = keysOf(arg);
        let out = {};
        await tx("readonly", store => {
            let req = store.openCursor();
            req.onsuccess = () => {
                let c = req.result;
                if (!c) return;
                if (wanted == null || wanted.includes(c.key)) out[c.key] = c.value;
                c.continue();
            };
        });
        if (arg && typeof arg === "object" && !Array.isArray(arg)) {
            for (let [k, v] of Object.entries(arg)) if (!(k in out)) out[k] = v;
        }
        return out;
    }
    const withCallback = fn => (...args) => {
        let cb = typeof args[args.length - 1] === "function" ? args.pop() : null;
        let p = fn(...args);
        if (cb) p.then(cb, e => { console.error(e); });
        return p;
    };
    const storageLocal = {
        get: withCallback(storageGet),
        set: withCallback(items => tx("readwrite", store => { for (let [k, v] of Object.entries(items)) store.put(v, k); })),
        remove: withCallback(arg => tx("readwrite", store => { for (let k of keysOf(arg)) store.delete(k); })),
        clear: withCallback(() => tx("readwrite", store => { store.clear(); })),
        getBytesInUse: withCallback(async () => {
            let all = await storageGet(null);
            let n = 0;
            for (let [k, v] of Object.entries(all)) n += k.length + (typeof v === "string" ? v.length : JSON.stringify(v ?? "").length);
            return n;
        }),
    };

    let downloadId = 0;
    const listeners = () => {
        let set = new Set();
        return { addListener: f => set.add(f), removeListener: f => set.delete(f), hasListener: f => set.has(f), fire: (...a) => set.forEach(f => f(...a)) };
    };
    const downloadsChanged = listeners();

    window.chrome = {
        runtime: {
            getURL: path => new URL(path || "", location.href.replace(/[?#].*$/, "").replace(/[^/]*$/, "")).href,
            getManifest: () => ({ version: window.WEB_VERSION || "web" }),
            onMessage: listeners(),
            lastError: undefined,
            sendMessage() {},
        },
        i18n: { getMessage, getUILanguage: () => "en" },
        storage: { local: storageLocal },
        downloads: {
            onChanged: downloadsChanged,
            download(options, cb) {
                webSaveFile(options.url, (options.filename || "book.epub").split("/").pop());
                let id = ++downloadId;
                setTimeout(() => {
                    cb?.(id);
                    downloadsChanged.fire({ id, state: { current: "complete" } });   // lets Download.js finish up
                }, 0);
                return Promise.resolve(id);
            },
        },
        tabs: {
            create(opts, cb) { window.open(opts.url, "_blank", "noopener"); cb?.({ id: -1 }); },
            query(q, cb) { cb?.([]); return Promise.resolve([]); },
            remove(id, cb) { cb?.(); },
            get(id, cb) { cb?.(undefined); },
            update() { return Promise.reject(new Error("Not available in the web version")); },
            onUpdated: listeners(),
        },
        scripting: { executeScript() { return Promise.reject(new Error("Not available in the web version")); } },
        cookies: { getAll: async () => [], set: async () => {} },
        declarativeNetRequest: { getSessionRules: async () => [], updateSessionRules: async () => {} },
    };

    // Save a finished EPUB. Packing can take minutes, and iPhone Safari (especially the home-screen app)
    // ignores a download that doesn't come straight from a tap. So: copy the file before WebToEpub revokes
    // its blob URL (~10 s), try an automatic download where that works (computers, Android), and always
    // show a "Save EPUB" bar whose buttons the user taps (download, or the share sheet: Files / Books).
    const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    // Remember the Blob behind each blob: URL, so saving a big book doesn't copy it (63 MB books exist).
    const blobsByUrl = new Map();
    const realCreateObjectURL = URL.createObjectURL.bind(URL);
    URL.createObjectURL = obj => {
        let u = realCreateObjectURL(obj);
        if (obj instanceof Blob && obj.type === "application/epub+zip") {
            blobsByUrl.clear();   // only the latest book matters
            blobsByUrl.set(u, obj);
        }
        return u;
    };
    async function webSaveFile(url, filename) {
        let blob = blobsByUrl.get(url) ?? await (await realFetch(url)).blob();
        let file = new File([blob], filename, { type: "application/epub+zip" });
        if (!isIOS) downloadFile(file);
        showSaveBar(file);
        lastEpub = file;
        updateDownloadRow();
        // Keep it for the Download EPUB button. Store the Blob itself (no copy); Safari refuses Blobs in some
        // modes (e.g. private browsing), so then fall back to bytes, but only for books small enough to copy.
        tx("readwrite", store => { store.put({ name: file.name, blob }, "webLastEpub"); })
            .catch(async () => {
                if (blob.size > 25e6) return;
                let bytes = await blob.arrayBuffer();
                await tx("readwrite", store => { store.put({ name: file.name, bytes }, "webLastEpub"); });
            })
            .catch(e => console.warn("couldn't keep the EPUB", e));
    }

    // Permanent "Download EPUB" / "Send to Books / Files" buttons under Pack EPUB, for the last packed book
    // (kept in IndexedDB, so they still work after a reload or reopening the app).
    let lastEpub = null;
    function updateDownloadRow() {
        let row = document.getElementById("webDownloadRow");
        if (!row) return;
        row.querySelectorAll("button").forEach(b => { b.disabled = !lastEpub; });
        row.querySelector("span").textContent = lastEpub
            ? "Last packed: " + lastEpub.name + " (" + Math.max(1, Math.round(lastEpub.size / 1024)) + " KB)"
            : "Pack a book first; it will be ready to download here.";
    }
    window.addEventListener("load", async () => {
        let after = document.querySelector(".progressSection");
        if (!after) return;
        let row = document.createElement("div");
        row.id = "webDownloadRow";
        let dl = document.createElement("button");
        dl.id = "webDownloadButton";
        dl.textContent = "⬇ Download EPUB";
        dl.onclick = () => lastEpub && downloadFile(lastEpub);
        let share = document.createElement("button");
        share.id = "webSendButton";
        share.textContent = "Send to Books / Files";
        share.onclick = () => {
            if (!lastEpub) return;
            if (navigator.canShare?.({ files: [lastEpub] })) {
                navigator.share({ files: [lastEpub], title: lastEpub.name }).catch(() => {});
            } else {
                downloadFile(lastEpub);
            }
        };
        row.append(dl, share, document.createElement("span"));
        after.after(row);
        try {
            let saved = (await storageGet("webLastEpub")).webLastEpub;
            let data = saved?.blob ?? saved?.bytes;
            if (data && !lastEpub) lastEpub = new File([data], saved.name, { type: "application/epub+zip" });
        } catch {}
        updateDownloadRow();
    });
    function downloadFile(file) {
        let href = URL.createObjectURL(file);
        let a = document.createElement("a");
        a.href = href;
        a.download = file.name;
        a.rel = "noopener";
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(href), 60000);
    }
    function showSaveBar(file) {
        document.getElementById("webSaveBar")?.remove();
        let bar = document.createElement("div");
        bar.id = "webSaveBar";
        let name = document.createElement("span");
        name.textContent = "Ready: " + file.name + " (" + Math.max(1, Math.round(file.size / 1024)) + " KB)";
        let save = document.createElement("button");
        save.id = "webSaveButton";
        save.textContent = "Save EPUB";
        save.onclick = () => downloadFile(file);
        bar.append(name, save);
        if (navigator.canShare?.({ files: [file] })) {
            let share = document.createElement("button");
            share.id = "webShareButton";
            share.textContent = isIOS ? "Share / Open in Books" : "Share…";
            share.onclick = () => navigator.share({ files: [file], title: file.name }).catch(() => {});
            bar.append(share);
        }
        let close = document.createElement("button");
        close.textContent = "✕";
        close.setAttribute("aria-label", "Close");
        close.onclick = () => bar.remove();
        bar.append(close);
        document.body.appendChild(bar);
    }

    // ---- debug mode: ?debug=1 turns it on (remembered), ?debug=0 off. Sends progress and errors to the relay's log. ----
    let dbg = new URLSearchParams(location.search).get("debug");
    try { if (dbg === "1") localStorage.webDebug = "1"; if (dbg === "0") localStorage.removeItem("webDebug"); } catch {}
    let debugOn = false;
    try { debugOn = localStorage.webDebug === "1"; } catch {}
    const debugId = Math.random().toString(36).slice(2, 6);
    const debugStart = Date.now();
    function webLog(kind, data) {
        if (!debugOn) return;
        let msg = JSON.stringify({ id: debugId, s: Math.round((Date.now() - debugStart) / 1000), kind, ...data });
        try {
            if (kind === "pagehide" && navigator.sendBeacon) { navigator.sendBeacon(WEB_RELAY + "log", msg); return; }
            (window.webRealFetch || fetch)(WEB_RELAY + "log", { method: "POST", body: msg, keepalive: true, credentials: "omit" }).catch(() => {});
        } catch {}
    }
    window.webLog = webLog;
    if (debugOn) {
        webLog("start", { ua: navigator.userAgent, url: location.href, build: document.getElementById?.("webBuild")?.textContent });
        addEventListener("error", e => webLog("error", { msg: String(e.message), src: e.filename, line: e.lineno, stack: e.error?.stack?.slice(0, 1500) }));
        addEventListener("unhandledrejection", e => webLog("rejection", { msg: String(e.reason?.message ?? e.reason), stack: e.reason?.stack?.slice(0, 1500) }));
        let ce = console.error.bind(console);
        console.error = (...a) => { webLog("console.error", { msg: a.map(x => x?.stack || x?.message || String(x)).join(" ").slice(0, 1500) }); ce(...a); };
        document.addEventListener("visibilitychange", () => webLog("visibility", { state: document.visibilityState }));
        addEventListener("pagehide", e => webLog("pagehide", { persisted: e.persisted }));
        addEventListener("pageshow", e => webLog("pageshow", { persisted: e.persisted }));
        setInterval(() => {
            let rows = [...document.querySelectorAll("#chapterUrlsTable tr")];
            let imgs = {};
            rows.forEach(r => { let i = r.querySelector("img"); let k = i ? (i.getAttribute("src") || "").split("/").pop() : "none"; imgs[k] = (imgs[k] || 0) + 1; });
            let bar = document.querySelector("progress");
            webLog("tick", { vis: document.visibilityState, rows: rows.length, states: imgs,
                progress: bar ? bar.value + "/" + bar.max : null, mem: performance.memory?.usedJSHeapSize });
        }, 15000);
    }

    // ---- fetch other sites through the relay ----
    // Give up on any page or picture after 60 s (e.g. a slow image host), so packing can never hang;
    // WebToEpub then skips that picture or offers Retry.
    function withTimeout(signal) {
        if (!AbortSignal.timeout) return signal;
        let t = AbortSignal.timeout(60000);
        return signal && AbortSignal.any ? AbortSignal.any([signal, t]) : (signal ?? t);
    }
    const realFetch = window.fetch.bind(window);
    window.webRealFetch = realFetch;
    window.fetch = async function (input, init = {}) {
        let req = input instanceof Request ? input : null;
        let url = new URL(req ? req.url : String(input), location.href);
        if (!/^https?:$/.test(url.protocol) || url.origin === location.origin || url.href.startsWith(WEB_RELAY)) {
            return realFetch(input, init);
        }
        let method = (init.method || req?.method || "GET").toUpperCase();
        let headers = new Headers(init.headers || req?.headers || {});
        let fwd = {};
        headers.forEach((v, k) => { fwd[k] = v; });
        let body = init.body ?? (req && method !== "GET" && method !== "HEAD" ? await req.arrayBuffer() : undefined);
        let relayHeaders = { "X-Fwd-Headers": JSON.stringify(fwd) };
        if (headers.get("content-type")) relayHeaders["Content-Type"] = headers.get("content-type");
        let t0 = Date.now();
        let res;
        try {
        res = await realFetch(WEB_RELAY + "?url=" + encodeURIComponent(url.href), {
            method: method === "GET" || method === "HEAD" ? "GET" : "POST",
            headers: relayHeaders,
            body: method === "GET" || method === "HEAD" ? undefined : body,
            credentials: "omit",
            signal: withTimeout(init.signal),
        });
        } catch (e) {
            webLog("fetch-fail", { url: url.href, ms: Date.now() - t0, err: String(e?.name + ": " + e?.message) });
            throw e;
        }
        let status = Number(res.headers.get("X-Status") || res.status);
        let hs = new Headers();
        hs.set("content-type", res.headers.get("content-type") || "application/octet-stream");
        let nullBody = [101, 204, 205, 304].includes(status);
        let buf;
        try { buf = nullBody ? null : await res.arrayBuffer(); }
        catch (e) { webLog("body-fail", { url: url.href, ms: Date.now() - t0, err: String(e?.name + ": " + e?.message) }); throw e; }
        webLog("fetch", { url: url.href.slice(0, 120), st: status, ms: Date.now() - t0, kb: buf ? Math.round(buf.byteLength / 1024) : 0 });
        let out = new Response(buf, {
            status: status >= 200 && status <= 599 ? status : 502,
            statusText: res.statusText,
            headers: hs,
        });
        Object.defineProperty(out, "url", { value: res.headers.get("X-Final-Url") || url.href });
        return out;
    };
})();
