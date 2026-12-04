// CI helper: tag the commit being built as v<version> before electron-builder publishes,
// so the GitHub release points at the code it was built from (electron-builder would
// otherwise create the tag on the default branch).
const { execSync } = require('child_process');
const version = require('../package.json').version;
const tag = `v${version}`;
const sh = (cmd) => execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const remote = sh(`git ls-remote --tags origin refs/tags/${tag}`);
if (remote) {
    const remoteSha = remote.split(/\s+/)[0];
    const head = sh('git rev-parse HEAD');
    if (remoteSha !== head) {
        console.log(`::error::${tag} already exists at ${remoteSha.slice(0, 7)}, not this build (${head.slice(0, 7)}). Bump the version in package.json.`);
        process.exit(1);
    }
    console.log(`${tag} already points at this commit`);
} else {
    sh(`git tag ${tag}`);
    sh(`git push origin refs/tags/${tag}`);
    console.log(`Tagged ${tag}`);
}
