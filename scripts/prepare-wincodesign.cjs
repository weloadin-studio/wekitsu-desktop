// CI helper (Windows runner): unpack electron-builder's winCodeSign tools into its cache
// ourselves. The runner service can't create symbolic links, and the archive holds two
// macOS-only symlinks, which makes electron-builder's own unpack fail.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const VERSION = 'winCodeSign-2.6.0';
const URL = `https://github.com/electron-userland/electron-builder-binaries/releases/download/${VERSION}/${VERSION}.7z`;

async function main() {
    const cache = process.env.ELECTRON_BUILDER_CACHE;
    if (!cache) throw new Error('ELECTRON_BUILDER_CACHE is not set');
    const dir = path.join(cache, 'winCodeSign', VERSION);
    const ready = () => fs.existsSync(path.join(dir, 'windows-10')) && fs.existsSync(path.join(dir, 'rcedit-x64.exe'));
    if (ready()) { console.log(`Already prepared: ${dir}`); return; }

    const zip = path.join(process.env.RUNNER_TEMP || require('os').tmpdir(), `${VERSION}.7z`);
    const res = await fetch(URL);
    if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
    fs.writeFileSync(zip, Buffer.from(await res.arrayBuffer()));

    fs.mkdirSync(dir, { recursive: true });
    const sevenZip = require('7zip-bin').path7za;
    const r = spawnSync(sevenZip, ['x', '-bd', '-y', zip, `-o${dir}`], { encoding: 'utf8' });
    console.log(r.stdout || '');
    // Exit code 2 is expected here (the two macOS symlinks); what matters is the Windows tools.
    if (!ready()) {
        fs.rmSync(dir, { recursive: true, force: true });
        throw new Error(`Unpack failed (7za exit ${r.status}): ${(r.stderr || '').replace(/\r?\n/g, ' | ')}`);
    }
    console.log(`Prepared ${dir} (7za exit ${r.status})`);
}

main().catch((e) => { console.log(`::error::${e.message}`); process.exit(1); });
