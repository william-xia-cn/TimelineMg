/**
 * Chrome pages own foreground checks; the MV3 worker owns the shared
 * write timer and the periodic alarm when there is no visible page.
 */
(function(global) {
    'use strict';

    let runtimeApi = global.TimeWhereSyncRuntimeService;
    if (!runtimeApi && typeof require === 'function') {
        try {
            runtimeApi = require('./sync-runtime-service.js');
            global.TimeWhereSyncRuntimeService = runtimeApi;
        } catch (_) {}
    }

    function isChromeExtension() {
        return global.TimeWherePlatform?.name === 'chrome-extension';
    }

    function createChromeSyncService(options = {}) {
        if (!runtimeApi?.createSyncRuntimeService) {
            throw new Error('TimeWhere sync runtime service is required');
        }
        const { alarms, runtime } = global.chrome || {};
        return runtimeApi.createSyncRuntimeService({
            resetAlarm: alarms && (() => alarms.create(runtimeApi.CHROME_ALARM, {
                periodInMinutes: runtimeApi.CHROME_BACKGROUND_MS / 60000
            })),
            handOffWrite: global.document && runtime?.sendMessage && (() =>
                runtime.sendMessage({ type: runtimeApi.CHROME_WRITE_MESSAGE })),
            ...options,
            platform_scope: 'chrome_page_runtime',
            status_event_name: 'timewhere-chrome-sync-status',
            sync_trigger_prefix: 'chrome_page_runtime',
            unsupported_reason: 'chrome_page_only',
            isSupported: isChromeExtension
        });
    }

    const service = global.TimeWhereChromeSyncService || createChromeSyncService();
    global.TimeWhereChromeSyncService = service;

    function startWhenReady() {
        if (!isChromeExtension()) return;
        global.setTimeout(() => service.start({ reason: 'page_startup' }), 1000);
    }

    if (!global.document && isChromeExtension() && global.chrome?.alarms) {
        const { CHROME_ALARM, CHROME_BACKGROUND_MS, CHROME_WRITE_MESSAGE } = runtimeApi;
        const { alarms, runtime } = global.chrome;
        alarms.get(CHROME_ALARM).then(alarm => {
            if (!alarm) return alarms.create(CHROME_ALARM, { periodInMinutes: CHROME_BACKGROUND_MS / 60000 });
        }).catch(() => console.warn('TimeWhere: sync alarm unavailable'));
        alarms.onAlarm.addListener(async alarm => {
            if (alarm.name !== CHROME_ALARM) return;
            // Never initialize or migrate an unopened installation on an alarm.
            const databases = await global.indexedDB.databases();
            if (!databases.some(db => db.name === 'TimeWhere' && db.version === global.TimeWhereDB.db.verno * 10)) return;
            await service.requestRun({ reason: 'background_alarm' });
        });
        runtime.onMessage.addListener((message, sender, respond) => {
            if (message?.type !== CHROME_WRITE_MESSAGE || sender.id !== runtime.id ||
                !sender.url?.startsWith(runtime.getURL(''))) return;
            service.scheduleRun({ reason: 'local_write' });
            respond({ scheduled: true });
        });
    } else if (global.document?.readyState === 'loading') {
        global.document.addEventListener('DOMContentLoaded', startWhenReady, { once: true });
    } else {
        startWhenReady();
    }

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = { createChromeSyncService };
    }
})(typeof globalThis !== 'undefined' ? globalThis : window);
