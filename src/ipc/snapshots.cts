import { ipcMain, dialog, app, BrowserWindow } from "electron";
import path from "path";
import fs from "fs";
import archiver from "archiver";
import { appState, store, WEKITSU_API_URL } from "../core/state.cjs";
import { apiFetch, readJson, postMultipartStreaming, MultipartFile, downloadToFile, replaceFolderFromZip } from "../core/http.cjs";

export function setupSnapshotsIPC() {
    ipcMain.handle('api-snapshot', async (event, payload: {
        taskId: string, type: string, message: string, username?: string, userId?: string, bypassZip?: boolean,
        thumbnailPath?: string, previewPath?: string
    }) => {
        console.log(`[Desktop IPC] api-snapshot called for Task: ${payload.taskId}, Type: ${payload.type}`);
        console.log(`[Desktop IPC] Snapshot message: "${payload.message}" | bypassZip: ${payload.bypassZip}`);
        let tempZipPath: string | null = null;
        try {
            const fields: Record<string, string> = {
                taskId: payload.taskId,
                type: payload.type,
                message: payload.message,
                // Bypass API processing since we already did it locally
                bypassProcessing: 'true',
            };
            if (payload.username) fields.username = payload.username;
            if (payload.userId) fields.userId = payload.userId;
            if (payload.bypassZip !== undefined) fields.bypassZip = payload.bypassZip.toString();
            const files: MultipartFile[] = [];

            if (payload.thumbnailPath && fs.existsSync(payload.thumbnailPath)) {
                console.log(`[Desktop IPC]   -> Adding thumbnail to stream`);
                files.push({ field: 'thumbnail', path: payload.thumbnailPath, filename: 'thumbnail.png', contentType: 'image/png' });
            }

            if (payload.previewPath && fs.existsSync(payload.previewPath)) {
                console.log(`[Desktop IPC]   -> Adding preview video to stream`);
                files.push({ field: 'preview', path: payload.previewPath, filename: 'preview.mp4', contentType: 'video/mp4' });
            }

            if (!payload.bypassZip) {
                const workspacePath = store.get("workspacePath") as string | undefined;
                const linkedTasks = store.get("linkedTasks", {}) as Record<string, string>;
                const relativePath = linkedTasks[payload.taskId];

                // Without a local folder the server would snapshot its own placeholder copy
                // (just sample.txt), which looks like a real snapshot but restores nothing.
                if (!workspacePath || !relativePath) {
                    return { success: false, error: 'This task is not linked to a folder on this computer. Link it to your workspace first, then take the snapshot.' };
                }
                const localDir = path.join(workspacePath, relativePath, payload.type);
                if (!fs.existsSync(localDir)) {
                    return { success: false, error: `Nothing to snapshot: the folder ${localDir} does not exist on this computer.` };
                }

                if (workspacePath && relativePath) {
                    const targetDir = localDir;
                    if (fs.existsSync(targetDir)) {
                        console.log(`[Desktop IPC]   -> Bundling workspace folder: ${targetDir}`);
                        tempZipPath = path.join(app.getPath('temp'), `snapshot-${Date.now()}.zip`);

                        await new Promise<void>((resolve, reject) => {
                            const output = fs.createWriteStream(tempZipPath!);
                            const archive = archiver('zip', { zlib: { level: 9 } });

                            output.on('close', () => resolve());
                            archive.on('error', (err) => reject(err));

                            archive.pipe(output);
                            archive.directory(targetDir, false);
                            archive.finalize();
                        });

                        // Streamed from disk during upload instead of loaded into memory
                        // (fs.readFile fails outright above 2 GB).
                        files.push({ field: 'contentsZip', path: tempZipPath, filename: 'contents.zip', contentType: 'application/zip' });
                        console.log(`[Desktop IPC]   -> Bundle created successfully`);
                    }
                }
            }

            console.log(`[Desktop IPC] Sending payload to remote Wekitsu API...`);
            const response = await postMultipartStreaming(`${WEKITSU_API_URL}/snapshot`, fields, files);
            const data = await readJson(response);

            // Clean up temporary files
            if (payload.thumbnailPath && fs.existsSync(payload.thumbnailPath)) {
                await fs.promises.unlink(payload.thumbnailPath).catch(() => { });
            }
            if (payload.previewPath && fs.existsSync(payload.previewPath)) {
                await fs.promises.unlink(payload.previewPath).catch(() => { });
            }

            console.log(`[Desktop IPC] api-snapshot responded with status: ${response.status}`);
            if (!response.ok) {
                // Surface the server's own message (e.g. "Task not found: ...") to the UI
                const error = (data && data.error) || `Snapshot failed: ${response.status} ${response.statusText}`;
                console.error(`[Desktop IPC] api-snapshot failed: ${error}`);
                return { success: false, data, status: response.status, error };
            }
            return { success: true, data, status: response.status };
        } catch (error: any) {
            console.error('[Desktop IPC] API snapshot error:', error);
            return { success: false, error: error.message };
        } finally {
            // The bundled zip can be large; never leave it behind in the temp folder
            if (tempZipPath) {
                await fs.promises.unlink(tempZipPath).catch(() => { });
            }
        }
    });

    ipcMain.handle('api-get-snapshots', async (event, taskId: string) => {
        try {
            const response = await apiFetch(`${WEKITSU_API_URL}/snapshots/${taskId}`);
            const data = await readJson(response);
            return { success: response.ok, data, status: response.status };
        } catch (error: any) {
            console.error('API get-snapshots error:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('api-delete-snapshot', async (event, { taskId, commitId }: { taskId: string, commitId: string }) => {
        try {
            const response = await apiFetch(`${WEKITSU_API_URL}/snapshots/${taskId}/${commitId}`, {
                method: 'DELETE'
            });
            // DELETE usually returns 204 No Content
            if (response.status === 204) {
                return { success: true, status: response.status };
            }
            const data = await readJson(response);
            return { success: response.ok, data, status: response.status };
        } catch (error: any) {
            console.error('API delete-snapshot error:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('api-rollback-snapshot', async (event, { taskId, commitId }: { taskId: string, commitId: string }) => {
        console.log(`[Desktop IPC] api-rollback-snapshot called for Task: ${taskId}, Commit: ${commitId}`);
        try {
            const workspacePath = store.get("workspacePath") as string | undefined;
            const linkedTasks = store.get("linkedTasks", {}) as Record<string, string>;
            const relativePath = linkedTasks[taskId];

            if (workspacePath && relativePath) {
                const targetWorkspaceDir = path.join(workspacePath, relativePath);

                let currentWindow = appState.mainWindow;
                if (!currentWindow || currentWindow.isDestroyed()) {
                    const windows = BrowserWindow.getAllWindows();
                    currentWindow = windows.length > 0 ? windows[0] : null;
                }

                const dialogOpts = {
                    type: 'warning' as const,
                    buttons: ['Yes, Rollback', 'Cancel'],
                    defaultId: 1,
                    title: 'Confirm Rollback',
                    message: 'Are you sure you want to rollback to this snapshot?',
                    detail: `This will clear the existing workspace folder for this task: ${targetWorkspaceDir}. ANY UNSAVED LOCAL CHANGES WILL BE LOST!`
                };

                const { response } = currentWindow
                    ? await dialog.showMessageBox(currentWindow, dialogOpts)
                    : await dialog.showMessageBox(dialogOpts);

                if (response !== 0) {
                    console.log(`[Desktop IPC] Rollback cancelled by user for Task: ${taskId}`);
                    return { success: false, cancelled: true };
                }
            }

            console.log(`[Desktop IPC] Sending rollback request to Wekitsu API for commit: ${commitId}`);

            // Determine snapshot type to properly extract it at the local path
            let snapType = 'source';
            try {
                const snapshotRes = await apiFetch(`${WEKITSU_API_URL}/snapshots/${taskId}`);
                if (snapshotRes.ok) {
                    const snapshots = await readJson(snapshotRes);
                    const snap = snapshots.find((s: any) => s.commitId === commitId);
                    if (snap) {
                        snapType = snap.type;
                    }
                }
            } catch (e) {
                console.error("[Desktop IPC] Failed to fetch snapshot details for type", e);
            }

            const response = await apiFetch(`${WEKITSU_API_URL}/snapshots/${taskId}/${commitId}/rollback`, {
                method: 'POST'
            });
            const data = await readJson(response);
            console.log(`[Desktop IPC] api-rollback-snapshot responded with status: ${response.status}`);

            if (response.ok && workspacePath && relativePath) {
                const targetWorkspaceDir = path.join(workspacePath, relativePath, snapType);
                const tempZipPath = path.join(app.getPath('temp'), `contents-${snapType}-${taskId}-${Date.now()}.zip`);
                try {
                    // Download and extract BEFORE touching the artist's folder; only swap on success.
                    console.log(`[Desktop IPC] Downloading snapshot ${commitId} for local rollback...`);
                    await downloadToFile(`${WEKITSU_API_URL}/assets/${taskId}/${commitId}/contents.zip`, tempZipPath);
                    console.log(`[Desktop IPC] Replacing ${targetWorkspaceDir} with snapshot contents`);
                    await replaceFolderFromZip(tempZipPath, targetWorkspaceDir);
                    console.log(`[Desktop IPC] Rollback complete.`);
                } catch (e: any) {
                    console.error("[Desktop IPC] Local rollback failed, workspace left unchanged", e);
                    return { success: false, data, status: response.status, error: `Server rolled back, but your local folder was not changed: ${e?.message || e}` };
                } finally {
                    await fs.promises.unlink(tempZipPath).catch(() => { });
                }
            }

            return { success: response.ok, data, status: response.status };
        } catch (error: any) {
            console.error('[Desktop IPC] API rollback-snapshot error:', error);
            return { success: false, error: error.message };
        }
    });

}
