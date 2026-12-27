// The EU session API lives in the fork. Ship its build and MIT notice with
// the node so installing the tarball never depends on a local path or Git.
const { copyFileSync, cpSync, existsSync, rmSync, writeFileSync } = require('node:fs');
const { join, resolve } = require('node:path');
const plugin = require('../package.json');
const source = resolve(__dirname, '../../bluelinky');
const target = resolve(__dirname, '../vendor/bluelinky');

if (!existsSync(join(source, 'dist/index.cjs'))) {
	throw new Error('Build the sibling bluelinky fork first. See README.md → Development.');
}
const { name, version, license, main, types, dependencies } = require(join(source, 'package.json'));
for (const [dependency, range] of Object.entries(dependencies)) {
	// The node's public types expose only n8n interfaces. BlueLinky's own
	// declaration dependencies are needed only while compiling the node.
	const declared = dependency.startsWith('@types/') ? plugin.devDependencies : plugin.dependencies;
	if (declared[dependency] !== range) {
		throw new Error(`Update the node's dependency ${dependency} to ${range} to match BlueLinky.`);
	}
}

rmSync(target, { recursive: true, force: true });
cpSync(join(source, 'dist'), join(target, 'dist'), { recursive: true });
copyFileSync(join(source, 'LICENSE'), join(target, 'LICENSE'));
writeFileSync(join(target, 'package.json'), JSON.stringify({ name, version, license, main, types }, null, 2));
