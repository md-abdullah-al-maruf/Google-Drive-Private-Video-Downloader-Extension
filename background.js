let capturedRequests = {};
let pollingTimers = {};
let autoPopupCount = {};
let extensionEnabled = false;
let downloadProgress = {};
const pendingTabs = new Set();
const attachedTabs = new Set();

const MAX_CONCURRENT_DOWNLOADS = 3;
const DEFAULT_PARALLEL_CONNECTIONS = 16;
let parallelConnections = DEFAULT_PARALLEL_CONNECTIONS;

const STORAGE_KEY_REQUESTS = 'capturedRequests';
const STORAGE_KEY_PROGRESS = 'downloadProgress';

function countActiveDownloads() {
    let count = 0;
    for (const rid in downloadProgress) {
        const st = downloadProgress[rid] && downloadProgress[rid].status;
        if (st === 'starting' || st === 'downloading' || st === 'paused') {
            count++;
        }
    }
    return count;
}

function persistState() {
    try {
        chrome.storage.local.set({
            [STORAGE_KEY_REQUESTS]: capturedRequests,
            [STORAGE_KEY_PROGRESS]: downloadProgress
        });
    } catch (e) {}
}

function loadPersistedState(callback) {
    chrome.storage.local.get([STORAGE_KEY_REQUESTS, STORAGE_KEY_PROGRESS], (result) => {
        if (result[STORAGE_KEY_REQUESTS]) {
            capturedRequests = result[STORAGE_KEY_REQUESTS];
        }
        if (result[STORAGE_KEY_PROGRESS]) {
            const now = Date.now();
            Object.keys(result[STORAGE_KEY_PROGRESS]).forEach(rid => {
                const p = result[STORAGE_KEY_PROGRESS][rid];
                if (p && (p.status === 'starting' || p.status === 'downloading' || p.status === 'paused')) {
                    if (p.lastUpdated && (now - p.lastUpdated) < 24 * 60 * 60 * 1000) {
                        p.status = 'interrupted';
                        p.error = 'Service worker restarted during download. Click Retry to restart.';
                    }
                }
                downloadProgress[rid] = p;
            });
        }

        dedupePersistedRequests();

        if (callback) callback();
    });
}

function dedupePersistedRequests() {
    const seen = {};
    const toDelete = [];
    for (const rid in capturedRequests) {
        const req = capturedRequests[rid];
        if (!req.videoTitle || !req.lastItagUrl) continue;
        const key = req.videoTitle + '||' + req.lastItagUrl;
        if (seen[key]) {
            const keepRid = seen[key];
            const keepProgress = downloadProgress[keepRid];
            const dropProgress = downloadProgress[rid];
            const keepActive = keepProgress && (
                keepProgress.status === 'starting' ||
                keepProgress.status === 'downloading' ||
                keepProgress.status === 'paused' ||
                keepProgress.status === 'completed'
            );
            if (keepActive) {
                toDelete.push(rid);
                if (dropProgress) delete downloadProgress[rid];
            } else if (dropProgress && !keepProgress) {
                downloadProgress[keepRid] = dropProgress;
                delete downloadProgress[rid];
                toDelete.push(rid);
            } else {
                toDelete.push(rid);
                if (dropProgress) delete downloadProgress[rid];
            }
        } else {
            seen[key] = rid;
        }
    }
    toDelete.forEach(rid => delete capturedRequests[rid]);
    if (toDelete.length > 0) {
        persistState();
    }
}

chrome.storage.local.get(['extensionEnabled', 'parallelConnections'], (result) => {
    extensionEnabled = result.extensionEnabled || false;
    if (result.parallelConnections > 0) parallelConnections = result.parallelConnections;
    loadPersistedState();
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.type === "setEnabled") {
        extensionEnabled = message.enabled;
        chrome.storage.local.set({ extensionEnabled: extensionEnabled });

        if (message.enabled) {
            chrome.tabs.get(message.tabId, (tab) => {
                if (chrome.runtime.lastError || !tab) {
                    sendResponse({ success: false });
                    return;
                }
                if (tab.url && tab.url.includes("drive.google.com")) {
                    startAutoCaptureForTab(message.tabId);
                    pendingTabs.add(message.tabId);
                    sendResponse({ success: true, isDriveTab: true });
                } else {
                    sendResponse({ success: true, isDriveTab: false });
                }
            });
            return true;
        } else {
            autoPopupCount = {};
            pendingTabs.clear();
            Object.keys(pollingTimers).forEach(tabId => {
                cleanupTabDebugger(Number(tabId));
            });
            sendResponse({ success: true });
        }
        return true;
    }

    if (message.type === "setParallelConnections") {
        const n = parseInt(message.value, 10);
        if (n > 0 && n <= 64) {
            parallelConnections = n;
            chrome.storage.local.set({ parallelConnections: n });
        }
        sendResponse({ success: true, value: parallelConnections });
        return;
    }

    if (message.type === "getParallelConnections") {
        sendResponse({ value: parallelConnections });
        return;
    }

    if (message.type === "getRequests") {
        sendResponse({ requests: capturedRequests });
        return;
    }

    if (message.type === "getProgress") {
        sendResponse({ progress: downloadProgress });
        return;
    }

    if (message.type === "startDownload") {
        const requestId = message.requestId;
        const req = capturedRequests[requestId];
        if (!req || !req.lastItagUrl) {
            sendResponse({ success: false, error: 'No URL captured for this request.' });
            return;
        }

        const existing = downloadProgress[requestId];
        if (existing && (existing.status === 'starting' || existing.status === 'downloading' || existing.status === 'paused')) {
            sendResponse({ success: false, error: 'Download already in progress.' });
            return;
        }

        const activeCount = countActiveDownloads();
        if (activeCount >= MAX_CONCURRENT_DOWNLOADS) {
            sendResponse({
                success: false,
                error: 'Maximum ' + MAX_CONCURRENT_DOWNLOADS + ' concurrent downloads. Please wait for one to finish.',
                limitReached: true
            });
            return;
        }

        downloadProgress[requestId] = {
            status: 'starting',
            completed: 0,
            total: 0,
            percent: 0,
            error: null,
            title: req.videoTitle,
            quality: req.quality || '',
            lastUpdated: Date.now()
        };
        persistState();

        chrome.scripting.executeScript({
            target: { tabId: req.tabId },
            func: chunkedDownloadFn,
            args: [req.lastItagUrl, req.videoTitle, requestId, {
                connections: parallelConnections,
                knownSize: req.contentLength || 0
            }]
        }).catch(err => {
            const p = downloadProgress[requestId] || {};
            p.status = 'error';
            p.error = (err && err.message) ? err.message : String(err);
            p.lastUpdated = Date.now();
            downloadProgress[requestId] = p;
            persistState();
        });

        sendResponse({ success: true });
        return;
    }

    if (message.type === 'pauseDownload' ||
        message.type === 'resumeDownload' ||
        message.type === 'cancelDownload') {

        const rid = message.requestId;
        const req = capturedRequests[rid];

        if (downloadProgress[rid]) {
            if (message.type === 'pauseDownload') {
                downloadProgress[rid].status = 'paused';
            } else if (message.type === 'resumeDownload') {
                downloadProgress[rid].status = 'downloading';
            } else if (message.type === 'cancelDownload') {
                downloadProgress[rid].status = 'cancelled';
            }
            downloadProgress[rid].lastUpdated = Date.now();
            persistState();
        }

        if (req && req.tabId) {
            try {
                chrome.tabs.sendMessage(req.tabId, {
                    type: message.type,
                    requestId: rid
                }, () => { void chrome.runtime.lastError; });
            } catch (e) {}
        }
        sendResponse({ success: true });
        return;
    }

    if (message.type === "clearHistory") {
        const activeRequestIds = new Set();
        Object.keys(downloadProgress).forEach(rid => {
            const st = downloadProgress[rid] && downloadProgress[rid].status;
            if (st === 'starting' || st === 'downloading' || st === 'paused') {
                activeRequestIds.add(rid);
            } else {
                delete downloadProgress[rid];
            }
        });

        Object.keys(capturedRequests).forEach(rid => {
            if (!activeRequestIds.has(rid)) {
                delete capturedRequests[rid];
            }
        });

        persistState();
        sendResponse({ success: true });
        return;
    }

    if (message.type === "downloadProgressUpdate") {
        const rid = message.requestId;
        if (!downloadProgress[rid]) {
            downloadProgress[rid] = { status: 'starting', completed: 0, total: 0, percent: 0, error: null };
        }
        if (message.status)  downloadProgress[rid].status    = message.status;
        if (typeof message.completed === 'number') downloadProgress[rid].completed = message.completed;
        if (typeof message.total     === 'number') downloadProgress[rid].total     = message.total;
        if (typeof message.percent   === 'number') downloadProgress[rid].percent   = message.percent;
        if (message.error !== undefined)            downloadProgress[rid].error     = message.error;
        if (typeof message.speed === 'number')       downloadProgress[rid].speed     = message.speed;
        if (message.mode !== undefined)              downloadProgress[rid].mode      = message.mode;
        if (typeof message.connections === 'number') downloadProgress[rid].connections = message.connections;
        downloadProgress[rid].lastUpdated = Date.now();
        persistState();
        return;
    }

    if (message.type === "showPopup") {
        safeOpenPopup();
        return;
    }
});

function safeOpenPopup() {
    try {
        const result = chrome.action.openPopup();
        if (result && typeof result.then === 'function') {
            result.catch(() => {});
        } else if (typeof result === 'undefined') {
            try {
                chrome.action.openPopup(() => {
                    void chrome.runtime.lastError;
                });
            } catch (e) {}
        }
    } catch (e) {}
}

function cleanupTabDebugger(tabId) {
    if (pollingTimers[tabId]) {
        clearInterval(pollingTimers[tabId]);
        delete pollingTimers[tabId];
    }
    const debuggee = { tabId: tabId };
    chrome.debugger.detach(debuggee, () => {
        if (chrome.runtime.lastError) return;
    });
    pendingTabs.delete(tabId);
    attachedTabs.delete(tabId);
}

function cleanupTabResources(tabId) {
    cleanupTabDebugger(tabId);
    const closedTabRequestIds = new Set();
    Object.keys(capturedRequests).forEach(requestId => {
        if (capturedRequests[requestId].tabId === tabId) {
            closedTabRequestIds.add(requestId);
            delete capturedRequests[requestId];
        }
    });
    Object.keys(downloadProgress).forEach(rid => {
        if (!closedTabRequestIds.has(rid)) return;
        const p = downloadProgress[rid];
        const st = p && p.status;
        if (st === 'starting' || st === 'downloading' || st === 'paused') {
            p.status = 'interrupted';
            p.error = 'Tab was closed during download. Click Retry to restart.';
            p.lastUpdated = Date.now();
        }
    });
    delete autoPopupCount[tabId];
    persistState();
}

function startAutoCaptureForTab(tabId) {
    cleanupTabDebugger(tabId);

    const debuggee = { tabId: tabId };
    chrome.debugger.attach(debuggee, "1.3", () => {
        if (chrome.runtime.lastError) return;
        attachedTabs.add(tabId);

        chrome.debugger.sendCommand(debuggee, "Network.enable", {}, () => {
            pollingTimers[tabId] = setInterval(() => {
                if (!attachedTabs.has(tabId)) return;

                let validRequests = [];
                for (const requestId in capturedRequests) {
                    const req = capturedRequests[requestId];
                    if (req.tabId === tabId && req.lastItagUrl && req.videoTitle) {
                        validRequests.push(req);
                    }
                }

                let currentCount = validRequests.length;
                if (!autoPopupCount[tabId]) autoPopupCount[tabId] = 0;

                if (currentCount > autoPopupCount[tabId]) {
                    autoPopupCount[tabId] = currentCount;
                    safeOpenPopup();
                }
            }, 1000);
        });
    });
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (changeInfo.status === "complete" && tab.url && tab.url.startsWith("https://drive.google.com/")) {
        if (extensionEnabled || pendingTabs.has(tabId)) {
            if (!pollingTimers[tabId]) {
                startAutoCaptureForTab(tabId);
            }
            pendingTabs.delete(tabId);
        }
    } else if (changeInfo.url && !changeInfo.url.startsWith("https://drive.google.com/")) {
        if (pollingTimers[tabId]) {
            cleanupTabDebugger(tabId);
        }
    }
});

chrome.tabs.onRemoved.addListener((tabId) => {
    cleanupTabResources(tabId);
});

function findDuplicateRequest(videoTitle, lastItagUrl, excludeRequestId) {
    if (!videoTitle || !lastItagUrl) return null;
    for (const rid in capturedRequests) {
        if (rid === excludeRequestId) continue;
        const req = capturedRequests[rid];
        if (req.videoTitle === videoTitle && req.lastItagUrl === lastItagUrl) {
            return rid;
        }
    }
    return null;
}

function findDuplicateByTitle(videoTitle, excludeRequestId) {
    if (!videoTitle) return null;
    for (const rid in capturedRequests) {
        if (rid === excludeRequestId) continue;
        const req = capturedRequests[rid];
        if (req.videoTitle === videoTitle) {
            return rid;
        }
    }
    return null;
}

chrome.debugger.onEvent.addListener((debuggeeId, method, params) => {
    const tabId = debuggeeId.tabId;
    if (!extensionEnabled && !pendingTabs.has(tabId)) return;
    if (!attachedTabs.has(tabId)) return;

    if (method === "Network.requestWillBeSent") {
        if (params.request.url.startsWith("https://workspacevideo-pa.clients6.google.com")) {
            const requestId = params.requestId;
            capturedRequests[requestId] = {
                url: params.request.url,
                method: params.request.method,
                timestamp: params.timestamp,
                tabId: tabId,
                capturedAt: Date.now()
            };
            persistState();
        }
    } else if (method === "Network.responseReceived") {
        const requestId = params.requestId;
        if (capturedRequests[requestId]) {
            chrome.debugger.sendCommand(
                { tabId: tabId },
                "Network.getResponseBody",
                { requestId: requestId },
                (result) => {
                    if (chrome.runtime.lastError || !result || !result.body) return;
                    capturedRequests[requestId].responseBody = result.body;
                    capturedRequests[requestId].base64Encoded = result.base64Encoded;

                    let newTitle = null;
                    let newUrl = null;
                    let newQuality = null;
                    let newBitrate = null;
                    let newContentLength = 0;

                    try {
                        const data = JSON.parse(result.body);
                        const fsd = data.mediaStreamingData && data.mediaStreamingData.formatStreamingData;
                        if (fsd && fsd.progressiveTranscodes && fsd.progressiveTranscodes.length > 0) {
                            const transcodes = fsd.progressiveTranscodes;
                            const last = transcodes[transcodes.length - 1];
                            newUrl = last.url;

                            const meta = last.transcodeMetadata || {};
                            const mimeType = meta.mimeType || '';
                            if (mimeType.startsWith('audio/')) {
                                newQuality = 'AUDIO';
                            } else if (meta.height) {
                                newQuality = meta.height + 'p';
                            } else if (meta.width) {
                                newQuality = meta.width + 'p';
                            } else {
                                newQuality = '';
                            }
                            if (meta.maxContainerBitrate) {
                                newBitrate = meta.maxContainerBitrate;
                            }
                            const cl = parseInt(last.contentLength || meta.contentLength || meta.contentLengthBytes || 0, 10);
                            if (cl > 0) newContentLength = cl;
                        }
                        if (data.mediaMetadata && data.mediaMetadata.title) {
                            newTitle = data.mediaMetadata.title;
                        }
                    } catch (e) {}

                    if (newTitle && newUrl) {
                        const dupId = findDuplicateRequest(newTitle, newUrl, requestId);
                        if (dupId) {
                            const oldReq = capturedRequests[dupId];
                            if (oldReq) {
                                oldReq.lastItagUrl = newUrl;
                                if (newQuality !== null) oldReq.quality = newQuality;
                                if (newBitrate) oldReq.bitrate = newBitrate;
                                oldReq.contentLength = newContentLength;
                                oldReq.videoTitle = newTitle;
                            }
                            delete capturedRequests[requestId];
                            if (downloadProgress[requestId]) {
                                if (!downloadProgress[dupId]) {
                                    downloadProgress[dupId] = downloadProgress[requestId];
                                    downloadProgress[dupId].title = newTitle;
                                } else {
                                    const existingStatus = downloadProgress[dupId].status;
                                    const incomingStatus = downloadProgress[requestId].status;
                                    if (existingStatus === 'completed' && incomingStatus !== 'completed') {
                                    } else if (existingStatus !== 'starting' && existingStatus !== 'downloading' && existingStatus !== 'paused') {
                                        downloadProgress[dupId] = Object.assign(
                                            {},
                                            downloadProgress[dupId],
                                            downloadProgress[requestId],
                                            { title: newTitle }
                                        );
                                    }
                                }
                                delete downloadProgress[requestId];
                            }
                            persistState();
                            return;
                        }

                        const dupTitleId = findDuplicateByTitle(newTitle, requestId);
                        if (dupTitleId) {
                            const existingProgress = downloadProgress[dupTitleId];
                            const keepDupProgress = existingProgress && (
                                existingProgress.status === 'starting' ||
                                existingProgress.status === 'downloading' ||
                                existingProgress.status === 'paused' ||
                                existingProgress.status === 'completed'
                            );

                            if (keepDupProgress) {
                                const oldReq = capturedRequests[dupTitleId];
                                if (oldReq) {
                                    oldReq.lastItagUrl = newUrl;
                                    if (newQuality !== null) oldReq.quality = newQuality;
                                    if (newBitrate) oldReq.bitrate = newBitrate;
                                oldReq.contentLength = newContentLength;
                                    oldReq.videoTitle = newTitle;
                                }
                                delete capturedRequests[requestId];
                                persistState();
                                return;
                            }

                            delete capturedRequests[dupTitleId];
                            if (downloadProgress[dupTitleId] && !downloadProgress[requestId]) {
                                downloadProgress[requestId] = downloadProgress[dupTitleId];
                                downloadProgress[requestId].title = newTitle;
                                delete downloadProgress[dupTitleId];
                            } else if (downloadProgress[dupTitleId]) {
                                delete downloadProgress[dupTitleId];
                            }
                        }
                    }

                    if (newUrl) capturedRequests[requestId].lastItagUrl = newUrl;
                    if (newQuality !== null) capturedRequests[requestId].quality = newQuality;
                    if (newBitrate) capturedRequests[requestId].bitrate = newBitrate;
                    capturedRequests[requestId].contentLength = newContentLength;
                    if (newTitle) capturedRequests[requestId].videoTitle = newTitle;

                    persistState();
                }
            );
        }
    }
});

function chunkedDownloadFn(url, videoTitle, requestId, options) {
    options = options || {};
    const CHUNK_SIZE  = Math.max(256 * 1024, options.chunkSize || 1024 * 1024);
    const CONCURRENCY = Math.max(1, Math.min(64, options.connections || 16));
    const KNOWN_SIZE  = options.knownSize > 0 ? options.knownSize : 0;
    const MAX_RETRIES = 6;
    const STREAMING_MAX_RETRIES = 3;

    let isPaused    = false;
    let isCancelled = false;
    let messageListener = null;

    const abortController = (typeof AbortController !== 'undefined')
        ? new AbortController() : null;

    const sanitizeTitle = (raw) => {
        let t = (raw || 'video')
            .replace(/[\\/:*?"<>|]/g, '_')
            .replace(/\s+/g, ' ')
            .replace(/^[\s.]+|[\s.]+$/g, '')
            .replace(/\.mp4$/i, '');
        if (t.length > 200) t = t.substring(0, 200);
        return t + '.mp4';
    };

    const safeTitle = sanitizeTitle(videoTitle);

    // ---- speed tracking (sliding window) ----
    let currentMode = '';
    let currentConnections = 0;
    const speedSamples = [];
    const pushSpeedSample = (bytes) => {
        const now = Date.now();
        speedSamples.push({ t: now, b: bytes });
        while (speedSamples.length > 2 && now - speedSamples[0].t > 5000) speedSamples.shift();
    };
    const currentSpeed = () => {
        if (speedSamples.length < 2) return 0;
        const a = speedSamples[0], b = speedSamples[speedSamples.length - 1];
        const dt = (b.t - a.t) / 1000;
        return dt > 0 ? Math.max(0, Math.round((b.b - a.b) / dt)) : 0;
    };

    const report = (status, completedBytes, totalBytes, percent, error) => {
        if (status === 'downloading') pushSpeedSample(completedBytes || 0);
        try {
            chrome.runtime.sendMessage({
                type: 'downloadProgressUpdate',
                requestId: requestId,
                status: status,
                completed: completedBytes,
                total: totalBytes,
                percent: percent,
                error: error,
                speed: status === 'downloading' ? currentSpeed() : 0,
                mode: currentMode,
                connections: currentConnections
            }, () => { void chrome.runtime.lastError; });
        } catch (e) {}
    };

    const sleep = (ms) => new Promise(r => setTimeout(r, ms));

    const waitIfPaused = async () => {
        while (isPaused && !isCancelled) {
            await sleep(100);
        }
    };

    messageListener = (msg) => {
        if (!msg || msg.requestId !== requestId) return;
        if (msg.type === 'pauseDownload') {
            isPaused = true;
        } else if (msg.type === 'resumeDownload') {
            isPaused = false;
        } else if (msg.type === 'cancelDownload') {
            isCancelled = true;
            isPaused = false;
            if (abortController) {
                try { abortController.abort(); } catch (e) {}
            }
        }
    };
    try {
        chrome.runtime.onMessage.addListener(messageListener);
    } catch (e) {}

    const beforeUnloadHandler = (event) => {
        event.preventDefault();
        event.returnValue = 'A video download is still in progress. Are you sure you want to leave?';
        try {
            chrome.runtime.sendMessage({
                type: 'showPopup',
                requestId: requestId
            }, () => { void chrome.runtime.lastError; });
        } catch (e) {}
        return 'A video download is still in progress. Are you sure you want to leave?';
    };
    try {
        window.addEventListener('beforeunload', beforeUnloadHandler);
    } catch (e) {}

    const cleanup = () => {
        try {
            chrome.runtime.onMessage.removeListener(messageListener);
        } catch (e) {}
        try {
            window.removeEventListener('beforeunload', beforeUnloadHandler);
        } catch (e) {}
    };

    // Walk the top-level MP4 boxes and make sure none of them runs past the
    // end of the data. Catches truncated downloads (e.g. a file that stops in
    // the middle of 'moov') before they are saved as "completed".
    const assertCompleteMp4 = async (blob) => {
        const size = blob.size;
        const readAt = async (off, len) =>
            new DataView(await blob.slice(off, Math.min(size, off + len)).arrayBuffer());
        const head = await readAt(0, 8);
        if (head.byteLength < 8) throw new Error('Incomplete download: file is only ' + size + ' bytes');
        const t0 = String.fromCharCode(head.getUint8(4), head.getUint8(5), head.getUint8(6), head.getUint8(7));
        if (t0 !== 'ftyp' && t0 !== 'moov' && t0 !== 'mdat' && t0 !== 'free' && t0 !== 'skip') {
            return; // not a plain MP4 layout we can check: don't block the save
        }
        let off = 0, sawMoov = false, sawMdat = false, boxes = 0;
        while (off < size) {
            if (size - off < 8) throw new Error('Incomplete download: stray ' + (size - off) + ' bytes at end');
            const v = await readAt(off, 16);
            let boxSize = v.getUint32(0);
            const type = String.fromCharCode(v.getUint8(4), v.getUint8(5), v.getUint8(6), v.getUint8(7));
            if (boxSize === 1) {
                if (v.byteLength < 16) throw new Error('Incomplete download: truncated box header');
                boxSize = v.getUint32(8) * 4294967296 + v.getUint32(12);
            } else if (boxSize === 0) {
                boxSize = size - off;
            }
            if (boxSize < 8) return; // unknown layout, don't block
            if (off + boxSize > size) {
                throw new Error('Incomplete download: \'' + type + '\' box needs ' + (off + boxSize) +
                                ' bytes but only ' + size + ' were received. Please retry.');
            }
            if (type === 'moov') sawMoov = true;
            if (type === 'mdat') sawMdat = true;
            off += boxSize;
            if (++boxes > 10000) return;
        }
        if (!sawMoov || !sawMdat) {
            throw new Error('Incomplete download: missing ' + (!sawMoov ? 'moov' : 'mdat') + ' box (' + size + ' bytes). Please retry.');
        }
    };

    const triggerDownload = (blob) => {
        const downloadURL = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = downloadURL;
        a.download = safeTitle;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => { try { URL.revokeObjectURL(downloadURL); } catch (e) {} }, 60000);
    };

    const isUrlExpired = (response) => {
        if (!response) return false;
        return response.status === 403 || response.status === 410;
    };

    const isAbortError = (e) => {
        if (!e) return false;
        if (e.name === 'AbortError') return true;
        if (e.name === 'TimeoutError') return false;
        const msg = (e.message || '').toLowerCase();
        return msg.includes('abort') || msg.includes('signal is aborted');
    };

    const discardBody = (response, controller) => {
        // Never read a body we don't need: if the server ignored Range this
        // would silently download the whole file.
        try { if (response && response.body) response.body.cancel(); } catch (e) {}
        try { if (controller) controller.abort(); } catch (e) {}
    };

    const parseTotalFromContentRange = (response) => {
        const cr = response && response.headers.get('Content-Range');
        if (!cr) return 0;
        const m = cr.match(/\/(\d+)\s*$/);
        return m ? parseInt(m[1], 10) : 0;
    };

    const getContentLength = (response) => {
        const cl = response && response.headers.get('Content-Length');
        const n = cl ? parseInt(cl, 10) : NaN;
        return isFinite(n) && n >= 0 ? n : -1;
    };

    const sizeFromUrl = () => {
        try {
            const u = new URL(url);
            const clen = u.searchParams.get('clen');
            const n = clen ? parseInt(clen, 10) : 0;
            return n > 0 ? n : 0;
        } catch (e) { return 0; }
    };

    const withCacheBuster = (base, tag) =>
        base + (base.indexOf('?') >= 0 ? '&' : '?') + 'rn=' + tag;

    // Only the Range header is sent: extra headers (Cache-Control, Pragma...)
    // turn every chunk into a CORS-preflighted request.
    const rangeFetch = (chunkUrl, start, end) => {
        const localController = (typeof AbortController !== 'undefined') ? new AbortController() : null;
        const onCancel = () => { try { localController && localController.abort(); } catch (e) {} };
        if (abortController) abortController.signal.addEventListener('abort', onCancel);
        const done = () => {
            if (abortController) abortController.signal.removeEventListener('abort', onCancel);
        };
        return fetch(chunkUrl, {
            credentials: 'include',
            cache: 'no-store',
            headers: { Range: 'bytes=' + start + '-' + end },
            signal: localController ? localController.signal : undefined
        }).then(response => ({ response, controller: localController, done }),
                err => { done(); throw err; });
    };

    (async () => {
        try {
            report('starting', 0, 0, 0, null);

            if (isCancelled) {
                report('cancelled', 0, 0, 0, null);
                cleanup();
                return;
            }

            let totalSize = 0;
            let rangeSupported = false;

            // 1) Probe with a 1-byte range request.
            try {
                const { response: probe, controller, done } =
                    await rangeFetch(withCacheBuster(url, 'probe.' + Date.now()), 0, 0);
                done();

                if (isUrlExpired(probe)) {
                    discardBody(probe, controller);
                    report('error', 0, 0, 0, 'Video URL has expired. Reload the Drive tab to recapture a fresh URL.');
                    cleanup();
                    return;
                }

                if (probe.status === 206) {
                    rangeSupported = true;
                    // Content-Range is often NOT exposed to cross-origin JS,
                    // so this may be 0; we fall back to other sources below.
                    totalSize = parseTotalFromContentRange(probe);
                    try { await probe.arrayBuffer(); } catch (e) {}
                } else if (probe.ok) {
                    // 200 to a Range request: the server ignored Range.
                    const cl = getContentLength(probe);
                    if (cl > 1) totalSize = cl;
                    discardBody(probe, controller);
                } else {
                    discardBody(probe, controller);
                }
            } catch (probeErr) {
                if (isCancelled) {
                    report('cancelled', 0, 0, 0, null);
                    cleanup();
                    return;
                }
            }

            // 2) Other places the size may be available.
            if (!totalSize) totalSize = sizeFromUrl();
            if (!totalSize && KNOWN_SIZE) totalSize = KNOWN_SIZE;

            // 3) Plain GET: Content-Length is CORS-safelisted, read it and abort.
            if (!totalSize && rangeSupported && !isCancelled) {
                const ctl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
                try {
                    const r = await fetch(withCacheBuster(url, 'len.' + Date.now()), {
                        credentials: 'include',
                        cache: 'no-store',
                        signal: ctl ? ctl.signal : undefined
                    });
                    if (r.ok) {
                        const cl = getContentLength(r);
                        if (cl > 1) totalSize = cl;
                    }
                    discardBody(r, ctl);
                } catch (e) {
                    discardBody(null, ctl);
                }
            }

            if (isCancelled) {
                report('cancelled', 0, 0, 0, null);
                cleanup();
                return;
            }

            if (rangeSupported) {
                // Parallel download. If the size is still unknown, workers keep
                // pulling chunks until the server reports the end of the file.
                const result = await chunkedDownload(totalSize);
                if (result !== 'rangeIgnored') return;
            }

            await streamingDownload();
        } catch (err) {
            if (isCancelled) {
                report('cancelled', 0, 0, 0, null);
            } else {
                report('error', 0, 0, 0, err && err.message ? err.message : String(err));
            }
            cleanup();
        }
    })();

    async function streamingDownload() {
        currentMode = 'single';
        currentConnections = 1;
        let lastErr = null;

        for (let attempt = 1; attempt <= STREAMING_MAX_RETRIES; attempt++) {
            if (isCancelled) {
                report('cancelled', 0, 0, 0, null);
                cleanup();
                return;
            }

            let response;
            try {
                response = await fetch(url, {
                    credentials: 'include',
                    signal: abortController ? abortController.signal : undefined
                });
            } catch (e) {
                lastErr = e;
                if (isCancelled) {
                    report('cancelled', 0, 0, 0, null);
                    cleanup();
                    return;
                }
                if (attempt < STREAMING_MAX_RETRIES) {
                    await sleep(500 * attempt);
                    continue;
                }
                break;
            }

            if (isUrlExpired(response)) {
                report('error', 0, 0, 0, 'Video URL has expired. Reload the Drive tab to recapture a fresh URL.');
                cleanup();
                return;
            }

            if (!response.ok && response.status !== 206) {
                lastErr = new Error('HTTP ' + response.status);
                if (attempt < STREAMING_MAX_RETRIES) {
                    await sleep(500 * attempt);
                    continue;
                }
                break;
            }

            const contentLength = parseInt(response.headers.get('Content-Length') || '0', 10);
            const reader = response.body ? response.body.getReader() : null;
            const chunks = [];
            let received = 0;
            let lastReportTime = 0;

            if (!reader) {
                try {
                    const blob = await response.blob();
                    triggerDownload(blob);
                    report('completed', blob.size, blob.size, 100, null);
                } catch (e) {
                    report('error', 0, 0, 0, e && e.message ? e.message : String(e));
                }
                cleanup();
                return;
            }

            try {
                while (true) {
                    if (isCancelled) {
                        try { reader.cancel(); } catch (e) {}
                        report('cancelled', received, contentLength, 0, null);
                        cleanup();
                        return;
                    }
                    if (isPaused) {
                        report('paused', received, contentLength,
                               contentLength > 0 ? Math.round((received / contentLength) * 100) : 0, null);
                        await waitIfPaused();
                        if (isCancelled) {
                            try { reader.cancel(); } catch (e) {}
                            report('cancelled', received, contentLength, 0, null);
                            cleanup();
                            return;
                        }
                        report('downloading', received, contentLength,
                               contentLength > 0 ? Math.round((received / contentLength) * 100) : 0, null);
                    }

                    const { done, value } = await reader.read();
                    if (done) break;
                    chunks.push(value);
                    received += value.byteLength;

                    const now = Date.now();
                    if (now - lastReportTime > 250) {
                        lastReportTime = now;
                        const percent = contentLength > 0
                            ? Math.min(100, Math.round((received / contentLength) * 100))
                            : 0;
                        report('downloading', received, contentLength, percent, null);
                    }
                }

                // The connection may close before the whole file arrived:
                // resume the remainder with Range requests instead of
                // saving a truncated (unplayable) file.
                while (contentLength > 0 && received < contentLength) {
                    if (isCancelled) {
                        report('cancelled', received, contentLength, 0, null);
                        cleanup();
                        return;
                    }
                    let got = 0;
                    for (let ra = 1; ra <= MAX_RETRIES && !got; ra++) {
                        try {
                            const r = await rangeFetch(
                                withCacheBuster(url, 'resume.' + received + '.' + ra), received, contentLength - 1);
                            if (r.response.status !== 206) {
                                discardBody(r.response, r.controller); r.done();
                                if (ra < MAX_RETRIES) { await sleep(500 * ra); continue; }
                                throw new Error('Connection closed at ' + received + '/' + contentLength +
                                                ' bytes and the server refused to resume (HTTP ' + r.response.status + ')');
                            }
                            let buf;
                            try { buf = await r.response.arrayBuffer(); } finally { r.done(); }
                            if (buf.byteLength === 0) throw new Error('empty resume response');
                            chunks.push(new Uint8Array(buf));
                            received += buf.byteLength;
                            got = buf.byteLength;
                            report('downloading', received, contentLength,
                                   Math.min(99, Math.floor((received / contentLength) * 100)), null);
                        } catch (re) {
                            if (isCancelled) break;
                            if (ra >= MAX_RETRIES) throw re;
                            await sleep(500 * ra);
                        }
                    }
                }

                const blob = new Blob(chunks, { type: 'video/mp4' });
                if (contentLength > 0 && blob.size < contentLength) {
                    throw new Error('Incomplete download: ' + blob.size + '/' + contentLength);
                }
                await assertCompleteMp4(blob);
                triggerDownload(blob);
                report('completed', blob.size, blob.size, 100, null);
                cleanup();
                return;
            } catch (e) {
                if (isCancelled) {
                    report('cancelled', received, contentLength, 0, null);
                    cleanup();
                    return;
                }
                lastErr = e;
                if (attempt < STREAMING_MAX_RETRIES) {
                    await sleep(500 * attempt);
                    continue;
                }
                report('error', received, contentLength, 0,
                       e && e.message ? e.message : String(e));
                cleanup();
                return;
            }
        }

        if (lastErr) {
            if (isCancelled) {
                report('cancelled', 0, 0, 0, null);
            } else {
                report('error', 0, 0, 0, lastErr && lastErr.message ? lastErr.message : String(lastErr));
            }
        }
        cleanup();
    }

    // Returns 'rangeIgnored' if the caller should fall back to streaming.
    //
    // sizeHint is used only for progress and for sizing the worker pool. The
    // end of the file is decided solely by the server: a 416, an empty 206,
    // or a Content-Range total. Short 206 responses are treated as "the
    // server sent less than asked" and the remainder is requested again,
    // never as end-of-file.
    async function chunkedDownload(sizeHint) {
        let trueTotal = 0;          // from Content-Range, if ever readable
        let eofOffset = Infinity;   // byte offset where the file ends, once confirmed
        let endIndex  = Infinity;   // first chunk index at/after EOF

        const setEof = (offset) => {
            if (offset < eofOffset) {
                eofOffset = offset;
                endIndex = Math.ceil(offset / CHUNK_SIZE);
            }
        };

        let mp4Total = 0;           // estimated from the MP4 box layout (UI only)
        // A hint smaller than what we've already received is obviously wrong.
        const usableHint = () => (sizeHint > bytesDownloaded ? sizeHint : 0);
        const totalForUi = () =>
            trueTotal || (isFinite(eofOffset) ? eofOffset : 0) || (mp4Total > 0 ? mp4Total : 0) || usableHint() || 0;

        currentMode = 'parallel';
        currentConnections = sizeHint > 0
            ? Math.max(1, Math.min(CONCURRENCY, Math.ceil(sizeHint / CHUNK_SIZE) + 1))
            : CONCURRENCY;
        report('downloading', 0, sizeHint || 0, 0, null);

        const chunks = [];
        const chunkLens = [];
        let nextIndex = 0;
        let bytesDownloaded = 0;
        let lastReportTime = 0;
        let rangeIgnored = false;
        let fatalError = null;

        const percentNow = () => {
            const t = totalForUi();
            return t > 0 ? Math.min(99, Math.floor((bytesDownloaded / t) * 100)) : 0;
        };

        const reportProgress = () => {
            const now = Date.now();
            if (now - lastReportTime < 250) return;
            lastReportTime = now;
            report('downloading', bytesDownloaded, totalForUi(), percentNow(), null);
        };

        const backoff = async (ms) => {
            const steps = Math.max(1, Math.floor(ms / 50));
            for (let i = 0; i < steps; i++) {
                if (isCancelled || fatalError || rangeIgnored) return;
                await sleep(50);
            }
        };

        const stop = () => isCancelled || fatalError || rangeIgnored;

        // Fetch [start, end] once. Returns {kind:'data', start, bytes} | {kind:'eof'} | null (stopped).
        async function fetchRangeOnce(index, start, end) {
            for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
                if (stop()) return null;
                if (isPaused) {
                    await waitIfPaused();
                    if (isCancelled) return null;
                }
                try {
                    const r = await rangeFetch(
                        withCacheBuster(url, index + '.' + start + '.' + attempt + '.' + Date.now()), start, end);
                    const response = r.response;

                    if (response.status === 416) {
                        discardBody(response, r.controller); r.done();
                        const t = parseTotalFromContentRange(response);
                        if (t > 0) trueTotal = t;
                        return { kind: 'eof' };
                    }
                    if (isUrlExpired(response)) {
                        discardBody(response, r.controller); r.done();
                        fatalError = new Error('Video URL has expired. Reload the Drive tab to recapture a fresh URL.');
                        return null;
                    }
                    if (response.status === 200) {
                        discardBody(response, r.controller); r.done();
                        rangeIgnored = true;
                        return null;
                    }
                    if (response.status !== 206) {
                        const st = response.status;
                        discardBody(response, r.controller); r.done();
                        const wait = (st === 429 || st === 503) ? 1000 * attempt : 300 * attempt;
                        if (attempt < MAX_RETRIES) { await backoff(wait); continue; }
                        throw new Error('Chunk ' + (index + 1) + ' failed: HTTP ' + st);
                    }

                    // If Content-Range is readable, trust it for offsets and total.
                    let respStart = start;
                    const cr = response.headers.get('Content-Range');
                    if (cr) {
                        const m = cr.match(/bytes\s+(\d+)-(\d+)\/(\d+|\*)/i);
                        if (m) {
                            respStart = parseInt(m[1], 10);
                            if (m[3] !== '*') {
                                trueTotal = parseInt(m[3], 10);
                                setEof(trueTotal);
                            }
                        }
                    }
                    const declared = getContentLength(response);

                    let data;
                    try {
                        data = await response.arrayBuffer();
                    } finally {
                        r.done();
                    }
                    if (isCancelled) return null;

                    if (declared >= 0 && data.byteLength !== declared) {
                        throw new Error('truncated response');
                    }
                    if (respStart !== start) {
                        throw new Error('unexpected range start ' + respStart + ' (wanted ' + start + ')');
                    }
                    if (data.byteLength === 0) return { kind: 'eof' };
                    if (data.byteLength > end - start + 1) data = data.slice(0, end - start + 1);
                    return { kind: 'data', bytes: data };
                } catch (e) {
                    if (isCancelled) return null;
                    if (isPaused) {
                        await waitIfPaused();
                        if (isCancelled) return null;
                        attempt--;
                        continue;
                    }
                    if (attempt < MAX_RETRIES) {
                        await backoff(300 * attempt);
                        continue;
                    }
                    throw (e && e.message && e.message.indexOf('Chunk ') === 0)
                        ? e
                        : new Error('Chunk ' + (index + 1) + ' failed after ' + MAX_RETRIES + ' retries' +
                                    (e && e.message ? ' (' + e.message + ')' : ''));
                }
            }
            return null;
        }

        // Read `len` bytes at `off` from the chunks downloaded so far, or null
        // if they are not all present yet.
        const readPrefix = (off, len) => {
            const out = new Uint8Array(len);
            let filled = 0;
            while (filled < len) {
                const abs = off + filled;
                const ci = Math.floor(abs / CHUNK_SIZE);
                const c = chunks[ci];
                if (!c) return null;
                const within = abs - ci * CHUNK_SIZE;
                const take = Math.min(len - filled, chunkLens[ci] - within);
                if (take <= 0) return null;
                out.set(new Uint8Array(c, within, take), filled);
                filled += take;
            }
            return new DataView(out.buffer);
        };

        // Walk top-level MP4 boxes (ftyp, moov, mdat, ...) to estimate the file
        // size for the progress bar. The server's EOF stays authoritative.
        let mp4ScanOff = 0;
        const detectMp4Total = () => {
            try {
                for (let n = 0; n < 64; n++) {
                    const v = readPrefix(mp4ScanOff, 16);
                    if (!v) return;
                    let sz = v.getUint32(0);
                    const type = String.fromCharCode(v.getUint8(4), v.getUint8(5), v.getUint8(6), v.getUint8(7));
                    if (!/^[\x20-\x7e]{4}$/.test(type)) { mp4Total = -1; return; }
                    if (sz === 1) sz = v.getUint32(8) * 4294967296 + v.getUint32(12);
                    else if (sz === 0) { mp4Total = -1; return; }
                    if (sz < 8) { mp4Total = -1; return; }
                    mp4ScanOff += sz;
                    if (type === 'mdat') {
                        // mdat is normally the last box; good enough for progress.
                        mp4Total = mp4ScanOff;
                        return;
                    }
                }
            } catch (e) { mp4Total = -1; }
        };

        // Fill chunk `index` completely, re-requesting the remainder after short
        // responses, until it is full or EOF is confirmed inside it.
        async function fetchChunk(index) {
            const chunkStart = index * CHUNK_SIZE;
            const chunkEnd   = chunkStart + CHUNK_SIZE - 1;
            const parts = [];
            let pos = chunkStart;

            while (pos <= chunkEnd) {
                if (stop()) return;
                if (pos >= eofOffset) break;
                const end = Math.min(chunkEnd, isFinite(eofOffset) ? eofOffset - 1 : chunkEnd);
                const res = await fetchRangeOnce(index, pos, end);
                if (!res) return;
                if (res.kind === 'eof') {
                    setEof(pos);
                    break;
                }
                parts.push(res.bytes);
                pos += res.bytes.byteLength;
                bytesDownloaded += res.bytes.byteLength;
                reportProgress();
            }

            if (pos === chunkStart) return; // chunk entirely past EOF
            if (parts.length === 1) {
                chunks[index] = parts[0];
            } else {
                const merged = new Uint8Array(pos - chunkStart);
                let o = 0;
                for (const p of parts) { merged.set(new Uint8Array(p), o); o += p.byteLength; }
                chunks[index] = merged.buffer;
            }
            chunkLens[index] = pos - chunkStart;
            if (!mp4Total) detectMp4Total();
        }

        async function worker() {
            while (true) {
                if (stop()) return;
                if (isPaused) {
                    await waitIfPaused();
                    if (isCancelled) return;
                }
                const index = nextIndex++;
                if (index >= endIndex) return;
                try {
                    await fetchChunk(index);
                } catch (e) {
                    if (!fatalError) fatalError = e;
                    return;
                }
            }
        }

        try {
            await Promise.all(
                Array.from({ length: currentConnections }, () => worker())
            );

            if (isCancelled) {
                report('cancelled', bytesDownloaded, totalForUi(), percentNow(), null);
                cleanup();
                return;
            }

            if (rangeIgnored) {
                // Server answered a Range request with the whole file:
                // start over as a single stream.
                return 'rangeIgnored';
            }
            if (fatalError) throw fatalError;
            if (!isFinite(eofOffset)) {
                throw new Error('Could not determine the end of the file.');
            }

            const count = endIndex;
            let sum = 0;
            for (let i = 0; i < count; i++) {
                if (!chunks[i]) throw new Error('Missing chunk ' + (i + 1));
                const len = chunkLens[i];
                if (i < count - 1 && len !== CHUNK_SIZE) {
                    throw new Error('Chunk ' + (i + 1) + ' incomplete: ' + len + '/' + CHUNK_SIZE);
                }
                sum += len;
            }
            if (sum !== eofOffset) {
                throw new Error('Final size mismatch: ' + sum + '/' + eofOffset);
            }
            if (trueTotal && sum !== trueTotal) {
                throw new Error('Final size mismatch: ' + sum + '/' + trueTotal);
            }
            if (sizeHint && sum !== sizeHint) {
                try { console.warn('[DriveDL] size hint ' + sizeHint + ' differed from actual ' + sum); } catch (e) {}
            }

            const blob = new Blob(chunks.slice(0, count), { type: 'video/mp4' });
            await assertCompleteMp4(blob);
            triggerDownload(blob);
            report('completed', blob.size, blob.size, 100, null);
            cleanup();
        } catch (err) {
            if (isCancelled) {
                report('cancelled', bytesDownloaded, totalForUi(), percentNow(), null);
            } else {
                report('error', bytesDownloaded, totalForUi(), percentNow(),
                       err && err.message ? err.message : String(err));
            }
            cleanup();
        }
    }
}
