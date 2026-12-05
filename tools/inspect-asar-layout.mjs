#!/usr/bin/env node
/**
 * inspect-asar-layout — read-only inspection of an asar archive's top-level layout.
 * Useful when a build packages the UI under a different path (e.g. Linux .deb puts
 * everything in app.asar). Usage: node tools/inspect-asar-layout.mjs <asar file>
 */
import fs from 'node:fs';
const file = process.argv[2];
if (!file) {
	console.error('Usage: node tools/inspect-asar-layout.mjs <asar file>');
	process.exit(1);
}
const fd = fs.openSync(file, 'r');
const pre = Buffer.alloc(16);
fs.readSync(fd, pre, 0, 16, 0);
const headerSize = pre.readUInt32LE(4);
const jsonSize = pre.readUInt32LE(12);
const json = Buffer.alloc(jsonSize);
fs.readSync(fd, json, 0, jsonSize, 16);
const header = JSON.parse(json.toString('utf8'));

const counts = {};
const samples = [];
let clientCount = 0;
const walk = (tree, base = '') => {
	for (const [name, e] of Object.entries(tree.files ?? {})) {
		const p = base ? `${base}/${name}` : name;
		if (e.files) { walk(e, p); continue; }
		const top = p.split('/')[0];
		counts[top] = (counts[top] ?? 0) + 1;
		if (p.includes('apps/server/dist/client')) {
			clientCount++;
			if (samples.length < 15) samples.push(p);
		}
	}
};
walk(header);
console.log(JSON.stringify({ totalByTop: counts, clientCount, clientSample: samples }, null, 1));
fs.closeSync(fd);
