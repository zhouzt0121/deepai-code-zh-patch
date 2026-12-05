#!/usr/bin/env node
/**
 * check-tag-collisions — 找出与 Effect 内部 tag 冲突的字典键。
 *
 * 应用会把 Effect 值序列化为 {_tag:"..."}，这些 tag 字符串以反引号字面量
 * 出现在客户端 JS 中（如 `None`、`Some`、`Loading`）。翻译这些键会破坏
 * client/server 的 RPC schema 校验（0.3.56 中 `None` -> `なし` 曾导致
 * "Could not scan the server environment"）。
 *
 * 用法：
 *   node tools/check-tag-collisions.mjs                       # 自动从本机 server.asar 读取
 *   node tools/check-tag-collisions.mjs --asar <server.asar>  # 指定归档
 *   node tools/check-tag-collisions.mjs --assets <dir>        # 指定已解包的 assets 目录
 * 存在冲突时以非零状态退出。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const ROOT = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const flag = (name) => {
	const i = args.indexOf(name);
	return i === -1 ? undefined : args[i + 1];
};

const tagUses = new Set();
const collect = (text) => {
	for (const m of text.matchAll(/_tag[=:]?[`'"]([\w]+)/g)) tagUses.add(m[1]);
	for (const m of text.matchAll(/U\(\)\(`([\w]+)`/g)) tagUses.add(m[1]);
};

const assetsDir = flag('--assets');
const asarPath = flag('--asar') ?? path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'deepai-code-desktop', 'resources', 'server.asar');
if (assetsDir) {
	for (const f of fs.readdirSync(assetsDir).filter((x) => x.endsWith('.js'))) {
		collect(fs.readFileSync(path.join(assetsDir, f), 'utf8'));
	}
} else {
	// 直接从 asar 读取客户端 JS，无需解包
	const p = asarPath;
	if (!fs.existsSync(p)) {
		console.error(`找不到 server.asar：${p}\n请用 --asar 指定路径。`);
		process.exit(1);
	}
	const fd = fs.openSync(p, 'r');
	const pre = Buffer.alloc(16);
	fs.readSync(fd, pre, 0, 16, 0);
	const headerSize = pre.readUInt32LE(4);
	const jsonSize = pre.readUInt32LE(12);
	const header = JSON.parse(fs.readFileSync(p, { flag: 'r' }).subarray(16, 16 + jsonSize).toString('utf8'));
	const dataStart = 8 + headerSize;
	const walk = (tree, base = '') => {
		for (const [name, e] of Object.entries(tree.files ?? {})) {
			const pp = base ? `${base}/${name}` : name;
			if (e.files) { walk(e, pp); continue; }
			if (!pp.startsWith('apps/server/dist/client/') || e.unpacked || e.link || !name.endsWith('.js')) continue;
			const buf = Buffer.alloc(Number(e.size));
			fs.readSync(fd, buf, 0, Number(e.size), dataStart + Number(e.offset));
			collect(buf.toString('utf8'));
		}
	};
	walk(header);
	fs.closeSync(fd);
}

const dictDir = path.join(ROOT, 'dictionaries');
const dict = {};
for (const f of fs.readdirSync(dictDir).filter((x) => x.endsWith('.json') && !x.startsWith('_'))) {
	Object.assign(dict, JSON.parse(fs.readFileSync(path.join(dictDir, f), 'utf8')));
}
delete dict.__meta;

const hits = [...tagUses].filter((t) => dict[t]);
if (hits.length === 0) {
	console.log('OK：没有字典键与内部 tag 冲突。');
} else {
	console.error('危险键（应从字典中移除）：');
	for (const h of hits) console.error(`  ${h} -> ${dict[h]}`);
	process.exitCode = 1;
}
