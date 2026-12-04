import { dialog, Notification } from "electron";
import { autoUpdater } from "electron-updater";
import { appState } from "./state.cjs";

// Updates download quietly in the background (only the changed blocks, thanks to the
// .blockmap) and install silently when the app is closed. Nobody is asked to run an
// installer: at most they see a small "restart to update" notice they can ignore.
let manualCheck = false;
let downloadedVersion: string | null = null;

const notifyReady = (version: string) => {
    if (!Notification.isSupported()) return;
    const n = new Notification({
        title: 'Wekitsu Desktop update ready',
        body: `Version ${version} installs automatically when you close Wekitsu. Click to restart now.`,
        silent: true,
    });
    n.on('click', () => installNow());
    n.show();
};

export function installNow() {
    if (!downloadedVersion) return;
    // isSilent = true (no installer window), isForceRunAfter = true (reopen afterwards)
    autoUpdater.quitAndInstall(true, true);
}

export function checkForUpdatesManually() {
    if (downloadedVersion) {
        const targetWindow = appState.mainWindow || appState.settingsWindow;
        const opts = {
            type: 'info' as const,
            title: 'Update Ready',
            message: `Version ${downloadedVersion} is ready.`,
            detail: 'It installs automatically when you close Wekitsu, or you can restart now.',
            buttons: ['Restart Now', 'Later'],
            defaultId: 0,
        };
        (targetWindow ? dialog.showMessageBox(targetWindow, opts) : dialog.showMessageBox(opts))
            .then(({ response }) => { if (response === 0) installNow(); });
        return;
    }
    manualCheck = true;
    autoUpdater.checkForUpdates().catch((err) => console.error('[Updater] Manual check failed:', err));
}

export function setupAutoUpdaterHandlers() {
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;

    autoUpdater.on('checking-for-update', () => {
        console.log('[Updater] Checking for updates...');
        appState.isCheckingForUpdate = true;
    });

    autoUpdater.on('update-available', (info) => {
        console.log('[Updater] Update available, downloading in the background:', info.version);
        appState.isCheckingForUpdate = false;
        if (manualCheck) {
            manualCheck = false;
            const targetWindow = appState.mainWindow || appState.settingsWindow;
            const opts = {
                type: 'info' as const,
                title: 'Update Available',
                message: `Version ${info.version} is downloading in the background.`,
                detail: 'You can keep working. It installs when you close Wekitsu.',
            };
            if (targetWindow) dialog.showMessageBox(targetWindow, opts); else dialog.showMessageBox(opts);
        }
    });

    autoUpdater.on('update-not-available', (info) => {
        console.log('[Updater] Update not available. Current version:', info.version);
        appState.isCheckingForUpdate = false;
        if (manualCheck) {
            manualCheck = false;
            const targetWindow = appState.mainWindow || appState.settingsWindow;
            const opts = { type: 'info' as const, title: 'No Updates', message: 'You are running the latest version.' };
            if (targetWindow) dialog.showMessageBox(targetWindow, opts); else dialog.showMessageBox(opts);
        }
    });

    autoUpdater.on('error', (err) => {
        console.error('[Updater] Update error:', err);
        appState.isCheckingForUpdate = false;
        // Background checks fail quietly (offline, VPN, server restart); only a manual check reports it
        if (manualCheck) {
            manualCheck = false;
            const targetWindow = appState.mainWindow || appState.settingsWindow;
            const opts = {
                type: 'error' as const,
                title: 'Update Error',
                message: 'Could not check for updates.',
                detail: err == null ? 'unknown error' : (err.message || String(err)),
            };
            if (targetWindow) dialog.showMessageBox(targetWindow, opts); else dialog.showMessageBox(opts);
        }
    });

    autoUpdater.on('download-progress', (progressObj) => {
        console.log(`[Updater] Download progress: ${Math.floor(progressObj.percent)}%`);
    });

    autoUpdater.on('update-downloaded', (info) => {
        console.log('[Updater] Update downloaded, will install on quit:', info.version);
        downloadedVersion = info.version;
        notifyReady(info.version);
    });
}

export function startUpdateLoop() {
    // Initial check after 30 seconds
    setTimeout(() => {
        console.log('[Updater] Running initial startup update check');
        autoUpdater.checkForUpdates().catch(err => {
            console.error('[Updater] Initial check failed:', err);
        });
    }, 30000);

    // Periodic check every hour
    const ONE_HOUR = 60 * 60 * 1000;
    setInterval(() => {
        console.log('[Updater] Running periodic 1-hour update check');
        autoUpdater.checkForUpdates().catch(err => {
            console.error('[Updater] Periodic check failed:', err);
        });
    }, ONE_HOUR);
}
