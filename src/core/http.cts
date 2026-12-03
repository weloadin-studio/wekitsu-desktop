import { store, WEKITSU_URL, updateWekitsuUrl } from "./state.cjs";

/**
 * The signed-in artist's Kitsu token, read from the window's login cookie, so the
 * Wekitsu API can check who is calling (and record the real author of a snapshot).
 * Returns {} when not signed in or outside Electron.
 */
export async function authHeaders(): Promise<Record<string, string>> {
    try {
        const { session } = require("electron");
        const cookies = await session.defaultSession.cookies.get({ url: WEKITSU_URL, name: "access_token_cookie" });
        const token = cookies[0]?.value;
        return token ? { Authorization: `Bearer ${token}` } : {};
    } catch {
        return {};
    }
}

const withAuth = async (init: RequestInit = {}): Promise<RequestInit> => {
    const headers = new Headers(init.headers || {});
    if (!headers.has("authorization")) {
        for (const [k, v] of Object.entries(await authHeaders())) headers.set(k, v);
    }
    return { ...init, headers };
};

const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);

/**
 * fetch() wrapper for calls to the Wekitsu API.
 *
 * Node's fetch silently turns a POST into a GET when it follows a 301/302/303
 * redirect, dropping the request body. That is how snapshots broke when the
 * server started redirecting http -> https. For anything other than GET/HEAD
 * we therefore refuse to follow redirects and fail with a clear message.
 */
export async function apiFetch(url: string, init: RequestInit = {}): Promise<Response> {
    init = await withAuth(init);
    const method = (init.method || "GET").toUpperCase();
    if (method === "GET" || method === "HEAD") {
        return fetch(url, init);
    }

    const res = await fetch(url, { ...init, redirect: "manual" });
    if (REDIRECT_CODES.has(res.status)) {
        const location = res.headers.get("location") || "another address";
        throw new Error(
            `The server redirected ${method} ${url} to ${location}. ` +
            `Update the Wekitsu URL in Settings to the address it redirects to (usually https://).`
        );
    }
    return res;
}

/**
 * Parse a JSON response. When the server returns something else (for example an
 * nginx HTML error page for 413/502/504) throw an error that says what actually
 * happened instead of "Unexpected token <".
 */
export async function readJson(res: Response): Promise<any> {
    const text = await res.text();
    if (!text) return null;
    try {
        return JSON.parse(text);
    } catch {
        const snippet = text.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 160);
        throw new Error(`Server returned ${res.status} ${res.statusText} (not JSON): ${snippet}`);
    }
}

/**
 * If the configured Wekitsu URL is http:// and the server redirects it to
 * https:// on the same host, switch the stored URL to https so every request
 * (including uploads) goes straight to the right place.
 */
export async function upgradeWekitsuUrlIfRedirected(): Promise<void> {
    let current: URL;
    try {
        current = new URL(WEKITSU_URL);
    } catch {
        return;
    }
    if (current.protocol !== "http:") return;

    try {
        const res = await fetch(`${current.origin}/wekitsu-api/`, {
            method: "GET",
            redirect: "manual",
            signal: AbortSignal.timeout(5000),
        });
        if (!REDIRECT_CODES.has(res.status)) return;

        const location = res.headers.get("location");
        if (!location) return;
        const target = new URL(location, current);
        if (target.protocol !== "https:" || target.hostname !== current.hostname) return;

        const upgraded = `https://${target.host}${current.pathname.replace(/\/+$/, "")}`;
        console.log(`[Desktop] Wekitsu URL redirects to https, switching ${WEKITSU_URL} -> ${upgraded}`);
        store.set("wekitsuUrl", upgraded);
        updateWekitsuUrl(upgraded);
    } catch (e: any) {
        // Offline or server down: keep the configured URL, requests will report their own errors.
        console.error(`[Desktop] Could not check Wekitsu URL for https redirect: ${e?.message || e}`);
    }
}

export type MultipartFile = { field: string; path: string; filename: string; contentType: string };

/**
 * POST multipart/form-data, streaming files from disk.
 *
 * Node's fetch() buffers request bodies in memory (measured: ~1 GB RSS for a 1 GB
 * upload, with either FormData or a ReadableStream body), which breaks large
 * snapshots. node:http(s) with stream.pipe applies real backpressure (~90 MB for
 * the same upload). Like apiFetch, redirects are never followed: a 3xx is an error.
 * Returns a standard Response so callers can use readJson().
 */
export async function postMultipartStreaming(url: string, fields: Record<string, string>, files: MultipartFile[]): Promise<Response> {
    const fs = await import("fs");
    const crypto = await import("crypto");
    const { Readable } = await import("stream");
    const target = new URL(url);
    const transport = target.protocol === "https:" ? await import("https") : await import("http");

    const boundary = `----wekitsu${crypto.randomBytes(12).toString("hex")}`;
    const esc = (v: string) => v.replace(/"/g, "%22").replace(/\r|\n/g, " ");

    const parts: (Buffer | { path: string })[] = [];
    for (const [name, value] of Object.entries(fields)) {
        parts.push(Buffer.from(
            `--${boundary}\r\nContent-Disposition: form-data; name="${esc(name)}"\r\n\r\n${value}\r\n`, "utf8"));
    }
    let length = 0;
    for (const f of files) {
        parts.push(Buffer.from(
            `--${boundary}\r\nContent-Disposition: form-data; name="${esc(f.field)}"; filename="${esc(f.filename)}"\r\n` +
            `Content-Type: ${f.contentType}\r\n\r\n`, "utf8"));
        parts.push({ path: f.path });
        length += (await fs.promises.stat(f.path)).size;
        parts.push(Buffer.from("\r\n", "utf8"));
    }
    parts.push(Buffer.from(`--${boundary}--\r\n`, "utf8"));
    for (const p of parts) if (Buffer.isBuffer(p)) length += p.length;

    async function* generate() {
        for (const p of parts) {
            if (Buffer.isBuffer(p)) {
                yield p;
            } else {
                for await (const chunk of fs.createReadStream(p.path, { highWaterMark: 1024 * 1024 })) yield chunk as Buffer;
            }
        }
    }

    const auth = await authHeaders();
    return new Promise<Response>((resolve, reject) => {
        const req = transport.request(target, {
            method: "POST",
            headers: {
                ...auth,
                "Content-Type": `multipart/form-data; boundary=${boundary}`,
                "Content-Length": String(length),
            },
        }, (res) => {
            const status = res.statusCode || 0;
            if (REDIRECT_CODES.has(status)) {
                res.resume();
                reject(new Error(
                    `The server redirected POST ${url} to ${res.headers.location || "another address"}. ` +
                    `Update the Wekitsu URL in Settings to the address it redirects to (usually https://).`));
                req.destroy();
                return;
            }
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("error", reject);
            res.on("end", () => {
                const headers = new Headers();
                for (const [k, v] of Object.entries(res.headers)) {
                    if (typeof v === "string") headers.set(k, v);
                    else if (Array.isArray(v)) v.forEach((x) => headers.append(k, x));
                }
                const nullBody = status === 204 || status === 304;
                resolve(new Response(nullBody ? null : Buffer.concat(chunks), { status, statusText: res.statusMessage || "", headers }));
            });
        });
        req.on("error", reject);
        const body = Readable.from(generate());
        body.on("error", (e) => req.destroy(e));
        body.pipe(req);
    });
}

/**
 * Download a URL straight to a file without holding it in memory.
 * Throws on a non-2xx response; a partial file is removed.
 */
export async function downloadToFile(url: string, destPath: string): Promise<void> {
    const fs = await import("fs");
    const { Readable } = await import("stream");
    const { pipeline } = await import("stream/promises");
    const res = await fetch(url, await withAuth());
    if (!res.ok || !res.body) {
        throw new Error(`Download failed: ${res.status} ${res.statusText} (${url})`);
    }
    try {
        await pipeline(Readable.fromWeb(res.body as any), fs.createWriteStream(destPath));
    } catch (e) {
        await fs.promises.unlink(destPath).catch(() => { });
        throw e;
    }
}

/**
 * Replace a folder with the contents of a zip, safely:
 * extract into a staging folder next to it first, then swap with renames.
 * If anything fails (bad zip, files locked by Maya/Photoshop on Windows, ...)
 * the original folder is left exactly as it was.
 */
export async function replaceFolderFromZip(zipPath: string, targetDir: string): Promise<void> {
    const fs = await import("fs");
    const path = await import("path");
    const extract = require("extract-zip");
    const stamp = Date.now();
    const stagingDir = `${targetDir}.incoming-${stamp}`;
    const previousDir = `${targetDir}.previous-${stamp}`;

    await fs.promises.mkdir(path.dirname(targetDir), { recursive: true });
    try {
        await fs.promises.mkdir(stagingDir, { recursive: true });
        await extract(zipPath, { dir: path.resolve(stagingDir) });
    } catch (e: any) {
        await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(() => { });
        throw new Error(`Could not extract snapshot: ${e?.message || e}`);
    }

    const hadPrevious = fs.existsSync(targetDir);
    try {
        if (hadPrevious) await fs.promises.rename(targetDir, previousDir);
    } catch (e: any) {
        await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(() => { });
        const hint = ["EPERM", "EBUSY", "EACCES"].includes(e?.code) ? " Close any programs using files in that folder and try again." : "";
        throw new Error(`Could not replace ${targetDir}: ${e?.message || e}.${hint}`);
    }
    try {
        await fs.promises.rename(stagingDir, targetDir);
    } catch (e: any) {
        if (hadPrevious) await fs.promises.rename(previousDir, targetDir).catch(() => { });
        await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(() => { });
        throw new Error(`Could not move snapshot into ${targetDir}: ${e?.message || e}`);
    }
    if (hadPrevious) {
        await fs.promises.rm(previousDir, { recursive: true, force: true }).catch((e) =>
            console.error(`[Desktop] Rolled back, but could not remove old copy ${previousDir}`, e));
    }
}
