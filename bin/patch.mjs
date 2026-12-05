#!/usr/bin/env node
/**
 * deepai-code-zh-patch — 非官方 DeepAI Code 桌面版简体中文界面补丁。
 *
 * 命令：
 *   patch.mjs apply    检测安装位置 -> 校验版本 -> 用你自己安装的 server.asar
 *                      构建中文补丁归档 -> 无头浏览器启动探测 -> 备份 -> 替换。
 *                      应用正在运行时拒绝执行。
 *   patch.mjs restore  恢复当前安装的最新备份。
 *   patch.mjs build    只构建补丁归档到 --out，不替换。
 *   patch.mjs status   显示安装路径 / 版本 / 补丁状态。
 *
 * 除最后一步（已校验的替换）外，全程只读访问已安装的应用。
 * 不重新分发任何文件；补丁完全由用户自己的安装构建。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const BLOCK = 4_194_304;
const args = process.argv.slice(2);
const command = args[0] ?? 'status';
const flag = (name) => {
	const i = args.indexOf(name);
	if (i === -1) return undefined;
	const v = args[i + 1];
	return v && !v.startsWith('--') ? v : true;
};
const log = (o) => console.log(typeof o === 'string' ? o : JSON.stringify(o, null, 2));
const die = (msg) => { console.error('ERROR: ' + msg); process.exit(1); };

// ---------------------------------------------------------------- install detection
function findResources() {
	const override = flag('--resources');
	if (override) return path.resolve(override);
	const home = os.homedir();
	const candidates = process.platform === 'win32' ? [
		path.join(home, 'AppData', 'Local', 'Programs', 'deepai-code-desktop', 'resources'),
		path.join('C:', 'Program Files', 'DeepAI Code', 'resources'),
		path.join(home, 'AppData', 'Local', 'Programs', 'DeepAI Code', 'resources'),
		path.join('D:', 'DeepAI Code', 'resources'),
		path.join('E:', 'DeepAI Code', 'resources'),
	] : [
		'/Applications/DeepAI Code.app/Contents/Resources',
		path.join(home, 'Applications', 'DeepAI Code.app', 'Contents', 'Resources'),
	];
	for (const c of candidates) if (fs.existsSync(path.join(c, 'server.asar'))) return c;
	die(`未找到 DeepAI Code 安装目录。请用 --resources "D:\\DeepAI Code\\resources" 手动指定。`);
}

function readHeader(asarPath) {
	const fd = fs.openSync(asarPath, 'r');
	const pre = Buffer.alloc(16);
	fs.readSync(fd, pre, 0, 16, 0);
	const headerSize = pre.readUInt32LE(4);
	const jsonSize = pre.readUInt32LE(12);
	if (jsonSize <= 0 || jsonSize > 20_000_000) die(`无效的 asar 头部：${asarPath}`);
	const json = Buffer.alloc(jsonSize);
	fs.readSync(fd, json, 0, jsonSize, 16);
	return { fd, headerSize, dataStart: 8 + headerSize, header: JSON.parse(json.toString('utf8')) };
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const fileIntegrity = (buf) => {
	const blocks = [];
	for (let o = 0; o < buf.length; o += BLOCK) blocks.push(sha256(buf.subarray(o, o + BLOCK)));
	return { algorithm: 'SHA256', hash: sha256(buf), blockSize: BLOCK, blocks };
};

/**
 * Detect whether the installed archive is already patched by this tool:
 * the keybinding code patch injects a `var KB_ZH=` marker into one client
 * bundle. Scans client entries for that marker.
 */
function detectPatched(serverAsar) {
	const MARKER = 'var KB_ZH=';
	const { fd, dataStart, header } = readHeader(serverAsar);
	let found = false;
	const walk = (tree, base = '') => {
		for (const [name, e] of Object.entries(tree.files ?? {})) {
			if (found) return;
			const p = base ? `${base}/${name}` : name;
			if (e.files) { walk(e, p); continue; }
			if (!p.startsWith('apps/server/dist/client/') || e.unpacked || e.link || !p.endsWith('.js')) continue;
			let at = dataStart + Number(e.offset);
			let remaining = Number(e.size);
			let tail = Buffer.alloc(0);
			const buf = Buffer.alloc(8 << 20);
			while (remaining > 0) {
				const n = fs.readSync(fd, buf, 0, Math.min(buf.length, remaining), at);
				if (n === 0) break;
				const data = Buffer.concat([tail, buf.subarray(0, n)]);
				if (data.includes(MARKER)) { found = true; return; }
				tail = data.subarray(data.length - 16);
				at += n;
				remaining -= n;
			}
		}
	};
	walk(header);
	fs.closeSync(fd);
	return found;
}

function installedVersion(appAsar) {
	const { fd, dataStart, header } = readHeader(appAsar);
	const entry = header.files?.['package.json'];
	if (!entry) die('app.asar 中找不到 package.json');
	const buf = Buffer.alloc(entry.size);
	fs.readSync(fd, buf, 0, entry.size, dataStart + Number(entry.offset));
	fs.closeSync(fd);
	return JSON.parse(buf.toString('utf8')).version ?? 'unknown';
}

// ---------------------------------------------------------------- dictionary loading
function loadDictionaries() {
	const dir = path.join(ROOT, 'dictionaries');
	const dict = {};
	const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json') && !f.startsWith('_')).sort();
	for (const f of files) Object.assign(dict, JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
	delete dict.__meta;
	const rules = Object.entries(dict).map(([en, zh]) => {
		if (typeof en !== 'string' || /[\\`]/.test(en)) throw new Error(`Unsafe key: ${en}`);
		if (typeof zh !== 'string' || /`|\$\{/.test(zh)) throw new Error(`Unsafe value for: ${en}`);
		const escaped = en.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
		return { en, zh, regex: new RegExp('`' + escaped + '`', 'g'), hits: 0 };
	});
	return { rules, files };
}

function loadCodePatches() {
	const p = path.join(ROOT, 'code-patches.json');
	if (!fs.existsSync(p)) return [];
	return JSON.parse(fs.readFileSync(p, 'utf8'));
}

// ---------------------------------------------------------------- build
function buildPatchedArchive(srcAsar, outPath, { quiet = false } = {}) {
	const { rules } = loadDictionaries();
	const CLIENT_PREFIX = 'apps/server/dist/client/';

	// 1. read client assets from the source archive, apply the dictionary
	const { fd: srcFd, dataStart, header } = readHeader(srcAsar);
	const patched = new Map(); // archive path -> Buffer
	let filesScanned = 0, filesChanged = 0;
	const walkClient = (tree, base = '') => {
		for (const [name, entry] of Object.entries(tree.files ?? {})) {
			const p = base ? `${base}/${name}` : name;
			if (entry.files) { walkClient(entry, p); continue; }
			if (!p.startsWith(CLIENT_PREFIX) || entry.unpacked || entry.link) continue;
			if (!/\.(js|html)$/.test(name)) continue;
			filesScanned++;
			const buf = Buffer.alloc(entry.size);
			fs.readSync(srcFd, buf, 0, entry.size, dataStart + Number(entry.offset));
			let text = buf.toString('utf8');
			const original = text;
			for (const rule of rules) text = text.replace(rule.regex, () => { rule.hits++; return '`' + rule.zh + '`'; });
			if (text !== original) filesChanged++;
			patched.set(p, Buffer.from(text, 'utf8'));
		}
	};
	walkClient(header);

	// 2. code patches (surgical, version-pinned)
	const codePatches = loadCodePatches();
	const patchLog = [];
	if (codePatches.length > 0) {
		const kbPath = path.join(ROOT, 'dictionaries', '_keybinding-titles.json');
		const kbJson = JSON.stringify(JSON.parse(fs.readFileSync(kbPath, 'utf8')));
		for (const cp of codePatches) {
			const buf = patched.get(cp.file);
			if (!buf) die(`找不到代码补丁目标：${cp.file}`);
			const text = buf.toString('utf8');
			const occurrences = text.split(cp.find).length - 1;
			if (occurrences === 0) die(`在 ${cp.file} 中找不到代码补丁的查找文本 — 安装的应用版本可能已变化。请为新版本更新字典 / 代码补丁。`);
			const replacement = cp.replace.replaceAll('{{KB_ZH}}', kbJson);
			patchLog.push({ file: path.basename(cp.file), occurrences });
			patched.set(cp.file, Buffer.from(text.replaceAll(cp.find, replacement), 'utf8'));
		}
	}

	// 3. repack: assign offsets in original tree order, stream-copy untouched payloads
	const tasks = [];
	let cursor = 0;
	const plan = (tree, base = '') => {
		for (const [name, entry] of Object.entries(tree.files ?? {})) {
			const p = base ? `${base}/${name}` : name;
			if (entry.files) { plan(entry, p); continue; }
			if (entry.unpacked || entry.link) { tasks.push({ entry, unpacked: true }); continue; }
			const oldSize = Number(entry.size);
			const oldOffset = dataStart + Number(entry.offset);
			const isPatched = patched.has(p);
			const size = isPatched ? patched.get(p).length : oldSize;
			entry.offset = String(cursor);
			entry.size = size;
			entry.integrity = isPatched ? fileIntegrity(patched.get(p)) : entry.integrity;
			tasks.push({ entry, unpacked: false, size, write: isPatched ? { kind: 'buffer', buf: patched.get(p) } : { kind: 'copy', from: oldOffset, length: oldSize }, archivePath: p });
			cursor += size;
		}
	};
	plan(header);

	fs.mkdirSync(path.dirname(outPath), { recursive: true });
	const out = fs.openSync(outPath, 'w');
	const newHeaderJson = Buffer.from(JSON.stringify(header), 'utf8');
	const pad = (4 - ((16 + newHeaderJson.length) % 4)) % 4;
	const picklePayloadSize = 4 + newHeaderJson.length + pad;
	const headerSize = 4 + picklePayloadSize;
	const pre = Buffer.alloc(16);
	pre.writeUInt32LE(4, 0);
	pre.writeUInt32LE(headerSize, 4);
	pre.writeUInt32LE(picklePayloadSize, 8);
	pre.writeUInt32LE(newHeaderJson.length, 12);
	fs.writeSync(out, pre);
	fs.writeSync(out, newHeaderJson);
	if (pad) fs.writeSync(out, Buffer.alloc(pad));
	const chunk = Buffer.alloc(8 << 20);
	let written = 0;
	for (const task of tasks) {
		if (task.unpacked) continue;
		if (task.write.kind === 'buffer') {
			fs.writeSync(out, task.write.buf);
			written += task.write.buf.length;
		} else {
			let remaining = task.write.length, at = task.write.from;
			while (remaining > 0) {
				const n = fs.readSync(srcFd, chunk, 0, Math.min(chunk.length, remaining), at);
				if (n === 0) throw new Error(`复制 ${task.archivePath} 时意外遇到文件结尾`);
				fs.writeSync(out, chunk, 0, n);
				at += n; remaining -= n; written += n;
			}
		}
	}
	fs.closeSync(out);
	fs.closeSync(srcFd);
	if (written !== cursor) die(`载荷大小不匹配：已写入 ${written}，计划 ${cursor}`);

	// 4. verify: re-read every stored entry and hash it
	const v = readHeader(outPath);
	let verified = 0, hashFailures = 0;
	const verify = (tree, base = '') => {
		for (const [name, entry] of Object.entries(tree.files ?? {})) {
			const p = base ? `${base}/${name}` : name;
			if (entry.files) { verify(entry, p); continue; }
			if (entry.unpacked || entry.link) continue;
			const size = Number(entry.size);
			const buf = Buffer.alloc(size);
			fs.readSync(v.fd, buf, 0, size, v.dataStart + Number(entry.offset));
			if (sha256(buf) !== entry.integrity.hash) hashFailures++;
			verified++;
		}
	};
	verify(v.header);
	fs.closeSync(v.fd);
	if (hashFailures > 0) die(`校验失败：${hashFailures} 个条目哈希不匹配`);
	const unmatched = rules.filter((r) => r.hits === 0).map((r) => r.en);
	const summary = {
		rules: rules.length,
		matchedRules: rules.length - unmatched.length,
		replacementsApplied: rules.reduce((n, r) => n + r.hits, 0),
		filesScanned, filesChanged,
		codePatches: patchLog,
		verifiedEntries: verified,
		outPath,
		unmatchedKeys: unmatched,
	};
	if (!quiet) log(summary);
	return summary;
}

// ---------------------------------------------------------------- boot probe
const BENIGN = [/PrimaryEnvironmentRequestError/i, /HTTP 5\d\d/, /net::ERR/, /Failed to fetch/i];
async function bootProbe(asarPath, { timeoutMs = 20_000 } = {}) {
	// find a browser
	const candidates = process.platform === 'win32' ? [
		'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
		'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
		'C:/Program Files/Google/Chrome/Application/chrome.exe',
		'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
	] : [
		'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
		'/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
		'/usr/bin/google-chrome-stable', '/usr/bin/google-chrome', '/usr/bin/chromium',
		'/usr/bin/chromium-browser', '/usr/bin/microsoft-edge', '/snap/bin/chromium',
	];
	const browser = candidates.find((p) => fs.existsSync(p));
	if (!browser) return { skipped: true, reason: '未找到用于启动探测的 Edge/Chrome；请安装一个或使用 --skip-probe' };

	// fast archive index
	const { fd, dataStart, header } = readHeader(asarPath);
	const index = new Map();
	const walk = (tree, base = '') => {
		for (const [name, e] of Object.entries(tree.files ?? {})) {
			const p = base ? `${base}/${name}` : name;
			if (e.files) { walk(e, p); continue; }
			if (e.unpacked || e.link) continue;
			index.set(p, { offset: dataStart + Number(e.offset), size: Number(e.size) });
		}
	};
	walk(header);

	const MIME = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.webmanifest': 'application/manifest+json' };
	const server = http.createServer((req, res) => {
		let p = decodeURIComponent((req.url ?? '/').split('?')[0]);
		if (p.endsWith('/')) p += 'index.html';
		const rel = 'apps/server/dist/client/' + p.replace(/^\//, '');
		const hit = index.get(rel) ?? index.get('apps/server/dist/client/index.html');
		const servedName = hit === index.get(rel) ? rel : 'apps/server/dist/client/index.html';
		const buf = Buffer.alloc(hit.size);
		fs.readSync(fd, buf, 0, hit.size, hit.offset);
		res.writeHead(200, { 'content-type': MIME[path.extname(servedName).toLowerCase()] ?? 'application/octet-stream' });
		res.end(buf);
	});
	await new Promise((r) => server.listen(0, '127.0.0.1', r));
	const url = `http://127.0.0.1:${server.address().port}/chat`;

	const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zh-patch-profile-'));
	const proc = spawn(browser, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0', `--user-data-dir=${profileDir}`, url], { stdio: ['ignore', 'pipe', 'pipe'] });
	let wsUrl = null;
	proc.stderr.on('data', (d) => { const m = String(d).match(/DevTools listening on (ws:\/\/\S+)/); if (m) wsUrl = m[1]; });
	for (let i = 0; i < 120 && !wsUrl; i++) await new Promise((r) => setTimeout(r, 100));
	if (!wsUrl) { proc.kill(); server.close(); return { skipped: true, reason: '浏览器 DevTools 端点未打开' }; }
	const httpBase = wsUrl.replace('ws://', 'http://').split('/devtools')[0];
	const page = (await (await fetch(httpBase + '/json/list')).json()).find((t) => t.type === 'page');
	const ws = new WebSocket(page.webSocketDebuggerUrl);
	const events = [];
	ws.onmessage = (ev) => {
		const msg = JSON.parse(ev.data);
		if (msg.method === 'Runtime.exceptionThrown') events.push({ kind: 'exception', text: String(msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text).slice(0, 300) });
		else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') events.push({ kind: 'console', text: msg.params.args.map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 300) });
	};
	await new Promise((r) => { ws.onopen = r; });
	let mid = 0;
	const send = (method, params = {}) => new Promise((resolve) => { const i = ++mid; const h = (e) => { const m = JSON.parse(e.data); if (m.id === i) { ws.removeEventListener('message', h); resolve(m); } }; ws.addEventListener('message', h); ws.send(JSON.stringify({ id: i, method, params })); });
	await send('Runtime.enable');
	await send('Page.enable');
	// 依次加载多个路由检查异常（有补丁只在 /chat 之外的路由才会崩溃）
	let rootChildren = -1;
	const settingsUrl = new URL(url).origin + '/settings/keybindings';
	for (const route of [url, settingsUrl]) {
		await send('Page.navigate', { url: route });
		await new Promise((r) => setTimeout(r, timeoutMs));
		const n = (await send('Runtime.evaluate', { expression: "document.getElementById('root')?.children.length ?? -1" }))?.result?.result?.value;
		if (rootChildren === -1) rootChildren = n;
	}
	ws.close(); proc.kill(); server.close(); fs.closeSync(fd);
	rmRf(profileDir);
	const real = events.filter((e) => !BENIGN.some((re) => re.test(e.text)));
	return { skipped: false, rootChildren, exceptionCount: real.length, exceptions: real.slice(0, 10), benignCount: events.length - real.length };
}
function rmRf(dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }

// ---------------------------------------------------------------- commands
async function cmdApply() {
	const resources = findResources();
	const serverAsar = path.join(resources, 'server.asar');
	const appAsar = path.join(resources, 'app.asar');
	const version = fs.existsSync(appAsar) ? installedVersion(appAsar) : 'unknown';
	const versions = JSON.parse(fs.readFileSync(path.join(ROOT, 'versions.json'), 'utf8'));
	if (!versions.supported[version] && flag('--force') === undefined) {
		die(`已安装版本 ${version} 不在支持列表中（${Object.keys(versions.supported).join(', ')}）。字典可能不匹配。可使用 --force 强制继续。`);
	}
	await assertNotRunning();

	// Re-apply handoff: if the installed archive is already patched, restore
	// the newest backup first so `apply` is idempotent (no manual restore).
	if (detectPatched(serverAsar)) {
		const backupDir = path.join(resources, 'zh-patch-backups');
		const all = fs.existsSync(backupDir) ? fs.readdirSync(backupDir).filter((f) => f.endsWith('.asar')).sort() : [];
		const sameVersion = all.filter((f) => f.startsWith(`server-${version}-`));
		const pick = sameVersion.length > 0 ? sameVersion[sameVersion.length - 1] : all[all.length - 1];
		if (!pick) die('已安装的 server.asar 已被打补丁，但 zh-patch-backups 下没有备份。请用你自己首次应用前保存的备份恢复，或重装应用后重新运行 apply。');
		log(`[i/5] 已安装的归档已被打补丁 — 正在自动恢复最新备份 ${pick} ...`);
		fs.copyFileSync(path.join(backupDir, pick), serverAsar);
	}

	const fuse = checkAsarIntegrityFuse(resources);
	if (fuse.checked && fuse.sentinelFound && fuse.asarIntegrityEnabled) {
		if (process.platform === 'linux') log({ warning: '此版本的 asar 完整性开关已启用。Linux 目前会忽略它，但应用后请确认应用能正常启动（失败则执行 patch.mjs restore）。' });
		else die('此版本启用了 asar 完整性校验 — 打过补丁的 server.asar 将被拒绝加载。此版本不支持打补丁。');
	}

	const outPath = path.join(os.tmpdir(), `zh-patch-${version}-${Date.now()}.asar`);
	log(`[1/5] 正在从 ${serverAsar} 构建中文补丁归档 ...`);
	const summary = buildPatchedArchive(serverAsar, outPath);
	log(`[2/5] 启动探测（无头浏览器冒烟测试）...`);
	if (flag('--skip-probe') === undefined) {
		const probe = await bootProbe(outPath);
		if (probe.skipped) { log({ probe: 'skipped', reason: probe.reason }); if (flag('--force') === undefined) die('启动探测不可用。可使用 --skip-probe 跳过探测直接应用。'); }
		else if (probe.rootChildren !== 1 || probe.exceptionCount > 0) {
			log({ probe: 'FAILED', ...probe });
			die('启动探测发现启动错误。未做任何更改。请将上面的输出报告到项目仓库。');
		} else log({ probe: 'OK', rootChildren: probe.rootChildren, benignErrors: probe.benignCount });
	} else log({ probe: 'skipped by --skip-probe' });

	const backupDir = path.join(resources, 'zh-patch-backups');
	fs.mkdirSync(backupDir, { recursive: true });
	const stamp = new Date().toISOString().replace(/[:.]/g, '-');
	const backupPath = path.join(backupDir, `server-${version}-${stamp}.asar`);
	log(`[3/5] 正在备份到 ${backupPath} ...`);
	fs.copyFileSync(serverAsar, backupPath);

	log(`[4/5] 正在替换为中文补丁归档 ...`);
	fs.copyFileSync(outPath, serverAsar);
	const actual = sha256(fs.readFileSync(serverAsar));
	const expected = sha256(fs.readFileSync(outPath));
	if (actual !== expected) {
		fs.copyFileSync(backupPath, serverAsar);
		die('替换后哈希不匹配 — 已恢复备份。请重试。');
	}
	fs.rmSync(outPath, { force: true });
	log(`[5/5] 完成。启动 DeepAI Code 即可看到简体中文界面。`);
	log({ installedVersion: version, replacements: summary.replacementsApplied, backup: backupPath, restoreHint: 'patch.mjs restore' });
	if (summary.unmatchedKeys.length > 0) log(`注意：${summary.unmatchedKeys.length} 个字典键未在此版本的文本中匹配（见上文）。其余已应用。`);
}

function cmdRestore() {
	const resources = findResources();
	const serverAsar = path.join(resources, 'server.asar');
	const backupDir = path.join(resources, 'zh-patch-backups');
	if (!fs.existsSync(backupDir)) die('未找到备份目录 — 没有可恢复的内容。');
	const backups = fs.readdirSync(backupDir).filter((f) => f.endsWith('.asar')).sort();
	if (backups.length === 0) die('未找到备份。');
	const latest = path.join(backupDir, backups[backups.length - 1]);
	fs.copyFileSync(latest, serverAsar);
	log(`已恢复 ${backups[backups.length - 1]} -> server.asar`);
}

async function cmdBuild() {
	const src = flag('--asar') ?? path.join(findResources(), 'server.asar');
	const out = flag('--out') ?? path.join(process.cwd(), `server-patched-${Date.now()}.asar`);
	const summary = buildPatchedArchive(path.resolve(src), path.resolve(out));
	if (flag('--skip-probe') === undefined) log(await bootProbe(path.resolve(out)));
	log(summary);
}

async function cmdProbe() {
	const src = flag('--asar');
	if (!src) die('probe 需要 --asar <已构建补丁归档的路径>。');
	const result = await bootProbe(path.resolve(src));
	log(result);
	if (result.skipped) process.exitCode = 2;
	else if (result.rootChildren !== 1 || result.exceptionCount > 0) process.exitCode = 1;
}

function cmdStatus() {
	const resources = findResources();
	const serverAsar = path.join(resources, 'server.asar');
	const appAsar = path.join(resources, 'app.asar');
	const version = fs.existsSync(appAsar) ? installedVersion(appAsar) : 'unknown';
	const versions = JSON.parse(fs.readFileSync(path.join(ROOT, 'versions.json'), 'utf8'));
	log({
		resources,
		version,
		supported: Boolean(versions.supported[version]),
		patched: fs.existsSync(path.join(resources, 'zh-patch-backups')),
		serverAsarSize: fs.statSync(serverAsar).size,
	});
}

async function assertNotRunning() {
	try {
		const { execFileSync } = await import('node:child_process');
		if (process.platform === 'win32') {
			const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq DeepAI Code.exe'], { encoding: 'utf8' });
			if (out.includes('DeepAI Code.exe')) die('DeepAI Code 正在运行。请完全关闭它（包括托盘图标）后重试。');
		} else {
			let out = '';
			try { out = execFileSync('pgrep', ['-f', 'DeepAI Code'], { encoding: 'utf8' }); } catch {}
			if (!out.trim()) { try { out = execFileSync('pgrep', ['-f', 'deepai-code'], { encoding: 'utf8' }); } catch {} }
			if (out.trim()) die('DeepAI Code 正在运行。请完全关闭后重试。');
		}
	} catch { /* process not found -> fine */ }
}

/**
 * Check the Electron fuse wire in the main executable: if asar integrity
 * validation is ENABLED, a patched server.asar will refuse to load.
 * (Enforcement is macOS/Windows; Linux currently ignores it, so we only warn there.)
 */
function checkAsarIntegrityFuse(resources) {
	const root = path.dirname(resources);
	let exe = null;
	try {
		exe = fs.readdirSync(root)
			.map((f) => path.join(root, f))
			.filter((f) => { try { return fs.statSync(f).isFile(); } catch { return false; } })
			.sort((a, b) => fs.statSync(b).size - fs.statSync(a).size)[0] ?? null;
	} catch { return { checked: false, reason: 'cannot list install root' };
	}
	if (!exe) return { checked: false, reason: 'no files in install root' };
	const buf = fs.readFileSync(exe);
	const at = buf.indexOf(Buffer.from('dL7pKGdnNz796PbbjQWNKmHXBZz'));
	if (at === -1) return { checked: true, sentinelFound: false, exe };
	const bytes = [...buf.subarray(at + 27, at + 27 + 8)];
	const asarIntegrityEnabled = bytes[4] === 1;
	return { checked: true, sentinelFound: true, asarIntegrityEnabled, exe };
}

const commands = { apply: cmdApply, restore: cmdRestore, build: cmdBuild, probe: cmdProbe, status: cmdStatus };
if (!commands[command]) die(`未知命令 "${command}"。可用：${Object.keys(commands).join(' | ')}`);
await commands[command]();
