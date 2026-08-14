'use strict';
// Copyright (c) 2026 Haoze Wu <wuhaoze@kylinos.cn>
// SPDX-License-Identifier: BSD-3-Clause

const vscode = require('vscode');

const EXCLUDE = '{**/build,**/.git,**/grub2,**/node_modules,**/gunyah-venv}/**';
const DSL_GLOB = '**/*.{tc,hvc,ev}';
const C_GLOB = '**/*.{c,h}';

const TYPE_KINDS = new Set([
	'bitfield',
	'object',
	'structure',
	'union',
	'enumeration',
	'constant',
	'global',
	'newtype',
	'hypercall'
]);

const EVENT_KINDS = new Set([
	'event',
	'handled_event',
	'multi_event',
	'selector_event',
	'setup_event'
]);

const PRIMITIVES = new Set([
	'uint8',
	'uint16',
	'uint32',
	'uint64',
	'uintptr',
	'sint8',
	'sint16',
	'sint32',
	'sint64',
	'sintptr',
	'bool',
	'char',
	'size',
	'uregister',
	'sregister'
]);

const IDENT = /[A-Za-z_][A-Za-z0-9_]*/;

/**
 * @typedef {object} SymbolHit
 * @property {string} name
 * @property {string} kind
 * @property {string} role
 * @property {vscode.Uri} uri
 * @property {number} line
 * @property {number} character
 * @property {number} length
 * @property {string} [detail]
 */

class GunyahIndex {
	constructor() {
		/** @type {Map<string, SymbolHit[]>} */
		this.byName = new Map();
		/** @type {Map<string, Map<string, SymbolHit[]>>} */
		this.cByFolder = new Map();
		/** @type {Map<string, Promise<Map<string, SymbolHit[]> | null>>} */
		this.cReadyByFolder = new Map();
		this.cGeneration = 0;
		this.ready = null;
		this.generation = 0;
	}

	invalidate() {
		this.generation += 1;
		this.ready = null;
	}

	invalidateC() {
		this.cGeneration += 1;
		this.cByFolder.clear();
		this.cReadyByFolder.clear();
	}

	ensureReady() {
		if (!this.ready) {
			const generation = this.generation;
			const rebuild = this.rebuild(generation);
			const ready = rebuild.catch((error) => {
				if (this.ready === ready) {
					this.ready = null;
				}
				throw error;
			});
			this.ready = ready;
		}
		const ready = this.ready;
		return ready.then((current) =>
			current && this.ready === ready ? undefined : this.ensureReady()
		);
	}

	/**
	 * @param {vscode.TextDocument} document
	 */
	async ensureCReady(document) {
		const folder = vscode.workspace.getWorkspaceFolder(document.uri);
		const key = folder ? folder.uri.fsPath : '*';
		const cached = this.cByFolder.get(key);
		if (cached) {
			return cached;
		}

		let ready = this.cReadyByFolder.get(key);
		if (!ready) {
			const generation = this.cGeneration;
			const rebuild = this.rebuildC(folder).then((map) => {
				if (generation !== this.cGeneration) {
					return null;
				}
				this.cByFolder.set(key, map);
				return map;
			});
			ready = rebuild.finally(() => {
				if (this.cReadyByFolder.get(key) === ready) {
					this.cReadyByFolder.delete(key);
				}
			});
			this.cReadyByFolder.set(key, ready);
		}

		const map = await ready;
		return map || this.ensureCReady(document);
	}

	/**
	 * @param {string} name
	 * @param {SymbolHit} hit
	 * @param {Map<string, SymbolHit[]>} [target]
	 */
	add(name, hit, target = this.byName) {
		const key = name;
		let list = target.get(key);
		if (!list) {
			list = [];
			target.set(key, list);
		}
		list.push(hit);
	}

	/**
	 * @param {vscode.Uri} uri
	 * @param {string} text
	 * @param {Map<string, SymbolHit[]>} [target]
	 */
	indexText(uri, text, target = this.byName) {
		const ext = uri.fsPath.replace(/^.*\./, '');
		const cleaned = maskNonCode(text);
		const lines = cleaned.split(/\r?\n/);
		let moduleName = '';
		let currentEvent = '';

		for (let i = 0; i < lines.length; i++) {
			const stripped = lines[i];
			if (/^\s*#/.test(stripped)) {
				continue;
			}

			if (ext === 'tc' || ext === 'hvc') {
				this.indexTypedLine(uri, stripped, i, target);
			}
			if (ext === 'ev') {
				const header = this.indexEventLine(
					uri,
					stripped,
					i,
					moduleName,
					currentEvent,
					target
				);
				if (header.moduleName !== undefined) {
					moduleName = header.moduleName;
				}
				if (header.currentEvent !== undefined) {
					currentEvent = header.currentEvent;
				}
			}
		}
	}

	/**
	 * @param {vscode.Uri} uri
	 * @param {string} line
	 * @param {number} lineNo
	 * @param {Map<string, SymbolHit[]>} target
	 */
	indexTypedLine(uri, line, lineNo, target) {
		const define = line.match(
			/\bdefine\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s+public)?\s+(bitfield|object|structure|union|enumeration|constant|global|newtype|hypercall)\b/
		);
		if (define) {
			this.add(
				define[1],
				hit(uri, define[1], define[2], 'define', line, lineNo),
				target
			);
			return;
		}

		const extend = line.match(
			/\bextend\s+([A-Za-z_][A-Za-z0-9_]*)\s+(bitfield|object|structure|union|enumeration)\b/
		);
		if (extend) {
			this.add(
				extend[1],
				hit(uri, extend[1], extend[2], 'extend', line, lineNo),
				target
			);
		}
	}

	/**
	 * @param {vscode.Uri} uri
	 * @param {string} line
	 * @param {number} lineNo
	 * @param {string} moduleName
	 * @param {string} currentEvent
	 * @param {Map<string, SymbolHit[]>} target
	 */
	indexEventLine(uri, line, lineNo, moduleName, currentEvent, target) {
		const unit = line.match(/^\s*(interface|module)\s+([A-Za-z_][A-Za-z0-9_]*)\b/);
		if (unit) {
			this.add(unit[2], hit(uri, unit[2], unit[1], 'unit', line, lineNo), target);
			return { moduleName: unit[2], currentEvent: '' };
		}

		const pub = line.match(
			/^\s*(event|handled_event|multi_event|selector_event|setup_event)\s+([A-Za-z_][A-Za-z0-9_]*)\b/
		);
		if (pub) {
			this.add(pub[2], hit(uri, pub[2], pub[1], 'publish', line, lineNo), target);
			return { currentEvent: pub[2] };
		}

		const sub = line.match(
			/^\s*subscribe(?:\s+optional)?\s+([A-Za-z_][A-Za-z0-9_]*)\b/
		);
		if (sub) {
			const detail = moduleName
				? `${moduleName}_handle_${sub[1]}`
				: undefined;
			this.add(
				sub[1],
				hit(uri, sub[1], 'subscribe', 'subscribe', line, lineNo, detail),
				target
			);
			return { currentEvent: sub[1] };
		}

		const handler = line.match(
			/^\s*(handler|unwinder)\s+([A-Za-z_][A-Za-z0-9_]*)\b/
		);
		if (handler) {
			this.add(
				handler[2],
				hit(uri, handler[2], handler[1], 'handler', line, lineNo),
				target
			);
		}

		const param = line.match(/^\s*(param|selector|count)\s+([A-Za-z_][A-Za-z0-9_]*)\s*:/);
		if (param && currentEvent) {
			this.add(
				param[2],
				hit(
					uri,
					param[2],
					param[1],
					'param',
					line,
					lineNo,
					currentEvent
				),
				target
			);
		}

		return {};
	}

	async rebuild(generation = this.generation) {
		const files = await vscode.workspace.findFiles(DSL_GLOB, EXCLUDE, 4000);
		if (generation !== this.generation) {
			return false;
		}
		const next = new Map();
		for (const uri of files) {
			if (generation !== this.generation) {
				return false;
			}
			const open = vscode.workspace.textDocuments.find(
				(d) => d.uri.toString() === uri.toString()
			);
			const text = open
				? open.getText()
				: Buffer.from(await vscode.workspace.fs.readFile(uri)).toString(
						'utf8'
				  );
			if (generation !== this.generation) {
				return false;
			}
			this.indexText(uri, text, next);
		}
		if (generation !== this.generation) {
			return false;
		}
		this.byName = next;
		return true;
	}

	/**
	 * @param {vscode.WorkspaceFolder | undefined} folder
	 */
	async rebuildC(folder) {
		const map = new Map();
		const pattern = folder
			? new vscode.RelativePattern(folder, '**/*.{c,h}')
			: C_GLOB;
		const files = await vscode.workspace.findFiles(pattern, EXCLUDE, 2000);
		const def = /^([A-Za-z_][A-Za-z0-9_]*)\s*\(/;
		for (const uri of files) {
			let text;
			try {
				const open = vscode.workspace.textDocuments.find(
					(d) => d.uri.toString() === uri.toString()
				);
				text = open
					? open.getText()
					: Buffer.from(await vscode.workspace.fs.readFile(uri)).toString(
							'utf8'
					  );
			} catch {
				continue;
			}
			const lines = text.split(/\r?\n/);
			for (let i = 0; i < lines.length; i++) {
				const m = lines[i].match(def);
				if (!m) {
					continue;
				}
				const name = m[1];
				let list = map.get(name);
				if (!list) {
					list = [];
					map.set(name, list);
				}
				list.push(
					hit(uri, name, 'c-function', 'define', lines[i], i)
				);
			}
		}
		return map;
	}

	/**
	 * @param {vscode.TextDocument} document
	 * @param {vscode.Position} position
	 */
	symbolAt(document, position) {
		const range = document.getWordRangeAtPosition(position, IDENT);
		if (!range) {
			return null;
		}
		const name = document.getText(range);
		if (!name || PRIMITIVES.has(name)) {
			return null;
		}
		const line = document.lineAt(position.line).text;
		const prefix = line.slice(0, range.start.character);
		return { name, range, line, prefix };
	}

	/**
	 * @param {vscode.TextDocument} document
	 * @param {vscode.Position} position
	 * @param {{name: string, range: vscode.Range}} at
	 */
	referenceTarget(document, position, at) {
		const hits = this.byName.get(at.name) || [];
		const uriKey = document.uri.toString();
		const exact = hits.find(
			(s) =>
				s.uri.toString() === uriKey &&
				s.line === position.line &&
				s.character === at.range.start.character
		);
		if (exact) {
			return targetFromHit(exact);
		}

		const text = maskNonCode(document.getText());
		const lines = text.split(/\r?\n/);
		const line = lines[position.line] || '';
		const ext = extensionOf(document.uri);
		const currentEvent = eventContextAt(lines, position.line);
		const occurrence = classifyOccurrence(
			line,
			at.range.start.character,
			ext,
			currentEvent
		);
		if (occurrence.namespace !== 'unknown') {
			return {
				namespace: occurrence.namespace,
				event: occurrence.namespace === 'param' ? currentEvent : undefined
			};
		}

		if (ext === 'ev' && currentEvent) {
			const parameter = hits.find(
				(s) => s.role === 'param' && s.detail === currentEvent
			);
			if (parameter) {
				return { namespace: 'param', event: currentEvent };
			}
		}

		if (hits.some((s) => s.role === 'define' || s.role === 'extend')) {
			return { namespace: 'type' };
		}
		if (hits.some((s) => s.role === 'publish' || s.role === 'subscribe')) {
			return { namespace: 'event' };
		}
		if (hits.some((s) => s.role === 'unit')) {
			return { namespace: 'unit' };
		}
		if (hits.some((s) => s.role === 'handler')) {
			return { namespace: 'handler' };
		}
		return { namespace: 'unknown' };
	}

	/**
	 * @param {string} name
	 * @param {string[] | null} roles
	 * @param {string[] | null} kinds
	 * @returns {SymbolHit[]}
	 */
	lookup(name, roles, kinds) {
		const all = this.byName.get(name) || [];
		return all.filter((s) => {
			if (roles && !roles.includes(s.role)) {
				return false;
			}
			if (kinds && !kinds.includes(s.kind)) {
				return false;
			}
			return true;
		});
	}

	/**
	 * @param {SymbolHit[]} hits
	 * @returns {vscode.Location[]}
	 */
	toLocations(hits) {
		return hits.map(
			(s) =>
				new vscode.Location(
					s.uri,
					new vscode.Range(
						s.line,
						s.character,
						s.line,
						s.character + s.length
					)
				)
		);
	}

	/**
	 * @param {vscode.TextDocument} document
	 * @param {vscode.Position} position
	 */
	async provideDefinition(document, position) {
		await this.ensureReady();
		const at = this.symbolAt(document, position);
		if (!at) {
			return [];
		}

		const include = at.line.match(
			/^\s*(?:#\s*)?include\s+[<"]([^>"]+)[>"]/
		);
		if (include && at.range.start.character >= at.line.indexOf(include[1])) {
			const base = include[1].split('/').pop();
			const headers = await vscode.workspace.findFiles(
				`**/${base}`,
				EXCLUDE,
				20
			);
			return headers.map(
				(uri) => new vscode.Location(uri, new vscode.Position(0, 0))
			);
		}

		const typePrefix = at.prefix.match(
			/\b(bitfield|object|structure|union|enumeration|type|newtype)(?:\s*\([^)]*\))?\s*$/
		);
		if (typePrefix) {
			const kind = typePrefix[1] === 'type' ? null : typePrefix[1];
			const defs = this.lookup(
				at.name,
				['define', 'extend'],
				kind ? [kind, 'newtype'] : null
			);
			const ranked = rankDefines(defs);
			if (ranked.length) {
				return this.toLocations(ranked);
			}
		}

		if (/\b(define|extend)\s+$/.test(at.prefix)) {
			const defs = this.lookup(at.name, ['define', 'extend'], null);
			return this.toLocations(rankDefines(defs));
		}

		if (
			/\b(event|handled_event|multi_event|selector_event|setup_event|subscribe(?:\s+optional)?)\s+$/.test(
				at.prefix
			)
		) {
			const published = this.lookup(at.name, ['publish'], null);
			const extra = [];
			const subs = this.lookup(at.name, ['subscribe'], null);
			for (const sub of subs) {
				if (sub.detail) {
					extra.push(sub.detail);
				}
			}
				const cFunctions = await this.ensureCReady(document);
				const cLocs = [];
				for (const fn of extra) {
					cLocs.push(...(cFunctions.get(fn) || []));
			}
			return [
				...this.toLocations(published.length ? published : subs),
				...this.toLocations(cLocs)
			];
		}

		if (/\b(handler|unwinder)\s+$/.test(at.prefix)) {
			const cFunctions = await this.ensureCReady(document);
			const cHits = cFunctions.get(at.name) || [];
			if (cHits.length) {
				return this.toLocations(cHits);
			}
			return this.toLocations(this.lookup(at.name, ['handler'], null));
		}

		if (/\b(interface|module)\s+$/.test(at.prefix)) {
			return this.toLocations(this.lookup(at.name, ['unit'], null));
		}

		const all = this.lookup(at.name, null, null);
		if (all.length) {
			return this.toLocations(rankDefines(all));
		}

		const cFunctions = await this.ensureCReady(document);
		return this.toLocations(cFunctions.get(at.name) || []);
	}

	/**
	 * @param {vscode.TextDocument} document
	 * @param {vscode.Position} position
	 */
	async provideHover(document, position) {
		await this.ensureReady();
		const at = this.symbolAt(document, position);
		if (!at) {
			return null;
		}
		const hits = this.lookup(at.name, null, null);
		if (!hits.length) {
			return null;
		}
		const ranked = rankDefines(hits);
		const lines = ranked.slice(0, 8).map((s) => {
			const rel = vscode.workspace.asRelativePath(s.uri);
			return `- **${s.role}** \`${s.kind}\` — ${rel}:${s.line + 1}`;
		});
		const md = new vscode.MarkdownString(
			`**${at.name}**\n\n${lines.join('\n')}`
		);
		md.isTrusted = false;
		return new vscode.Hover(md, at.range);
	}

	/**
	 * @param {vscode.TextDocument} document
	 * @param {vscode.Position} position
	 * @param {vscode.ReferenceContext} [context]
	 * @param {vscode.CancellationToken} [token]
	 */
	async provideReferences(document, position, context, token) {
		await this.ensureReady();
		const at = this.symbolAt(document, position);
		if (!at) {
			return [];
		}
		const target = this.referenceTarget(document, position, at);
		const includeDeclaration = context?.includeDeclaration ?? true;
		const files = await vscode.workspace.findFiles(DSL_GLOB, EXCLUDE, 4000);
		const re = new RegExp(`\\b${escapeRegExp(at.name)}\\b`);
		/** @type {vscode.Location[]} */
		const locs = [];
		for (const uri of files) {
			if (token?.isCancellationRequested) {
				return locs;
			}
			const ext = extensionOf(uri);
			if (target.namespace !== 'type' && target.namespace !== 'unknown' && ext !== 'ev') {
				continue;
			}
			const open = vscode.workspace.textDocuments.find(
				(d) => d.uri.toString() === uri.toString()
			);
			let text;
			try {
				text = open
					? open.getText()
					: Buffer.from(await vscode.workspace.fs.readFile(uri)).toString(
							'utf8'
					  );
			} catch {
				continue;
			}
			text = maskNonCode(text);
			const lines = text.split(/\r?\n/);
			let currentEvent = '';
			for (let i = 0; i < lines.length; i++) {
				currentEvent = nextEventContext(lines[i], currentEvent);
				if (/^\s*(?:#|%:)/.test(lines[i]) || /^\s*include\b/.test(lines[i])) {
					continue;
				}
				let match;
				const lineRe = new RegExp(re.source, 'g');
				while ((match = lineRe.exec(lines[i]))) {
					const occurrence = classifyOccurrence(
						lines[i],
						match.index,
						ext,
						currentEvent
					);
					if (!referenceMatches(target, occurrence, ext, currentEvent)) {
						continue;
					}
					if (!includeDeclaration && occurrence.declaration) {
						continue;
					}
					locs.push(
						new vscode.Location(
							uri,
							new vscode.Range(
								i,
								match.index,
								i,
								match.index + at.name.length
							)
						)
					);
				}
			}
		}
		locs.sort(
			(a, b) =>
				a.uri.fsPath.localeCompare(b.uri.fsPath) ||
				a.range.start.line - b.range.start.line ||
				a.range.start.character - b.range.start.character
		);
		return locs;
	}

	/**
	 * @param {vscode.TextDocument} document
	 */
	provideDocumentSymbols(document) {
		const text = document.getText();
		const documentIndex = new Map();
		this.indexText(document.uri, text, documentIndex);
		/** @type {vscode.DocumentSymbol[]} */
		const symbols = [];
		for (const hits of documentIndex.values()) {
			for (const s of hits) {
				if (s.uri.toString() !== document.uri.toString()) {
					continue;
				}
				if (
					s.role !== 'define' &&
					s.role !== 'extend' &&
					s.role !== 'publish' &&
					s.role !== 'subscribe' &&
					s.role !== 'unit'
				) {
					continue;
				}
				const range = new vscode.Range(
					s.line,
					s.character,
					s.line,
					s.character + s.length
				);
				symbols.push(
					new vscode.DocumentSymbol(
						s.name,
						`${s.role} ${s.kind}`,
						kindToSymbolKind(s.kind, s.role),
						range,
						range
					)
				);
			}
		}
		symbols.sort((a, b) => a.range.start.line - b.range.start.line);
		return symbols;
	}
}

/**
 * @param {vscode.Uri} uri
 * @param {string} name
 * @param {string} kind
 * @param {string} role
 * @param {string} line
 * @param {number} lineNo
 * @param {string} [detail]
 * @returns {SymbolHit}
 */
function hit(uri, name, kind, role, line, lineNo, detail) {
	const character = line.indexOf(name);
	return {
		name,
		kind,
		role,
		uri,
		line: lineNo,
		character: character < 0 ? 0 : character,
		length: name.length,
		detail
	};
}

/**
 * @param {SymbolHit[]} hits
 */
function rankDefines(hits) {
	const order = {
		define: 0,
		publish: 1,
		unit: 2,
		extend: 3,
		subscribe: 4,
		handler: 5,
		param: 6
	};
	return hits.slice().sort((a, b) => {
		const da = order[a.role] ?? 9;
		const db = order[b.role] ?? 9;
		if (da !== db) {
			return da - db;
		}
		return a.uri.fsPath.localeCompare(b.uri.fsPath) || a.line - b.line;
	});
}

function kindToSymbolKind(kind, role) {
	if (role === 'unit') {
		return vscode.SymbolKind.Module;
	}
	if (EVENT_KINDS.has(kind) || role === 'subscribe' || role === 'publish') {
		return vscode.SymbolKind.Event;
	}
	if (kind === 'hypercall') {
		return vscode.SymbolKind.Function;
	}
	if (kind === 'enumeration' || kind === 'constant') {
		return vscode.SymbolKind.Enum;
	}
	if (kind === 'object' || kind === 'structure' || kind === 'union') {
		return vscode.SymbolKind.Struct;
	}
	return vscode.SymbolKind.Class;
}

function escapeRegExp(s) {
	return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Replace comments and quoted strings with spaces while preserving offsets.
 * @param {string} text
 */
function maskNonCode(text) {
	const chars = text.split('');
	let state = 'code';
	for (let i = 0; i < chars.length; i++) {
		const ch = chars[i];
		const next = chars[i + 1];

		if (state === 'code') {
			if (ch === '/' && next === '/') {
				chars[i] = ' ';
				chars[i + 1] = ' ';
				i += 1;
				state = 'line-comment';
			} else if (ch === '/' && next === '*') {
				chars[i] = ' ';
				chars[i + 1] = ' ';
				i += 1;
				state = 'block-comment';
			} else if (ch === '"' || ch === "'") {
				chars[i] = ' ';
				state = ch;
			}
			continue;
		}

		if (state === 'line-comment') {
			if (ch === '\n') {
				state = 'code';
			} else if (ch !== '\r') {
				chars[i] = ' ';
			}
			continue;
		}

		if (state === 'block-comment') {
			if (ch === '*' && next === '/') {
				chars[i] = ' ';
				chars[i + 1] = ' ';
				i += 1;
				state = 'code';
			} else if (ch !== '\n' && ch !== '\r') {
				chars[i] = ' ';
			}
			continue;
		}

		if (ch === '\\' && next !== undefined && next !== '\n') {
			chars[i] = ' ';
			chars[i + 1] = ' ';
			i += 1;
		} else if (ch === state) {
			chars[i] = ' ';
			state = 'code';
		} else if (ch === '\n') {
			state = 'code';
		} else if (ch !== '\r') {
			chars[i] = ' ';
		}
	}
	return chars.join('');
}

/** @param {vscode.Uri} uri */
function extensionOf(uri) {
	const match = /\.([^.\\/]+)$/.exec(uri.fsPath);
	return match ? match[1].toLowerCase() : '';
}

/**
 * @param {string} line
 * @param {string} currentEvent
 */
function nextEventContext(line, currentEvent) {
	if (/^\s*(?:interface|module)\b/.test(line)) {
		return '';
	}
	const header = line.match(
		/^\s*(?:event|handled_event|multi_event|selector_event|setup_event|subscribe(?:\s+optional)?)\s+([A-Za-z_][A-Za-z0-9_]*)\b/
	);
	return header ? header[1] : currentEvent;
}

/**
 * @param {string[]} lines
 * @param {number} lineNo
 */
function eventContextAt(lines, lineNo) {
	let currentEvent = '';
	for (let i = 0; i <= lineNo && i < lines.length; i++) {
		currentEvent = nextEventContext(lines[i], currentEvent);
	}
	return currentEvent;
}

/**
 * @param {string} line
 * @param {number} character
 * @param {RegExp} regex
 * @param {number} group
 * @param {string} namespace
 * @param {boolean} declaration
 */
function capturedOccurrence(line, character, regex, group, namespace, declaration) {
	const match = regex.exec(line);
	if (!match || !match[group]) {
		return null;
	}
	const offset = match[0].lastIndexOf(match[group]);
	const start = (match.index || 0) + offset;
	if (character < start || character >= start + match[group].length) {
		return null;
	}
	return { namespace, declaration };
}

/**
 * @param {string} line
 * @param {number} character
 * @param {string} ext
 * @param {string} currentEvent
 */
function classifyOccurrence(line, character, ext, currentEvent) {
	const patterns = [
		[
			/^\s*(interface|module)\s+([A-Za-z_][A-Za-z0-9_]*)\b/,
			2,
			'unit',
			true
		],
		[
			/^\s*(event|handled_event|multi_event|selector_event|setup_event)\s+([A-Za-z_][A-Za-z0-9_]*)\b/,
			2,
			'event',
			true
		],
		[
			/^\s*subscribe(?:\s+optional)?\s+([A-Za-z_][A-Za-z0-9_]*)\b/,
			1,
			'event',
			false
		],
		[
			/^\s*(handler|unwinder)\s+([A-Za-z_][A-Za-z0-9_]*)\b/,
			2,
			'handler',
			false
		],
		[
			/^\s*(param|selector|count)\s+([A-Za-z_][A-Za-z0-9_]*)\s*:/,
			2,
			'param',
			true
		],
		[
			/\bdefine\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s+public)?\s+(?:bitfield|object|structure|union|enumeration|constant|global|newtype|hypercall)\b/,
			1,
			'type',
			true
		],
		[
			/\bextend\s+([A-Za-z_][A-Za-z0-9_]*)\s+(?:bitfield|object|structure|union|enumeration)\b/,
			1,
			'type',
			true
		]
	];
	for (const [regex, group, namespace, declaration] of patterns) {
		const occurrence = capturedOccurrence(
			line,
			character,
			regex,
			group,
			namespace,
			declaration
		);
		if (occurrence) {
			return occurrence;
		}
	}

	const prefix = line.slice(0, character);
	if (prefix.lastIndexOf('[') > prefix.lastIndexOf(']')) {
		return { namespace: 'selector', declaration: false };
	}
	if (
		ext === 'ev' &&
		/^\s*(?:param|selector|count|return|success)\b/.test(line) &&
		line.indexOf(':') >= 0 &&
		line.indexOf(':') < character
	) {
		return { namespace: 'type', declaration: false };
	}
	if (
		(ext === 'tc' || ext === 'hvc') &&
		/\b(?:bitfield|object|structure|union|enumeration|type|newtype)(?:\s*\([^)]*\))?\s*$/.test(
			prefix
		)
	) {
		return { namespace: 'type', declaration: false };
	}

	return {
		namespace: 'unknown',
		declaration: false,
		event: currentEvent || undefined
	};
}

/** @param {SymbolHit} hit */
function targetFromHit(hit) {
	if (hit.role === 'define' || hit.role === 'extend') {
		return { namespace: 'type' };
	}
	if (hit.role === 'publish' || hit.role === 'subscribe') {
		return { namespace: 'event' };
	}
	if (hit.role === 'unit') {
		return { namespace: 'unit' };
	}
	if (hit.role === 'handler') {
		return { namespace: 'handler' };
	}
	if (hit.role === 'param') {
		return { namespace: 'param', event: hit.detail };
	}
	return { namespace: 'unknown' };
}

/**
 * @param {{namespace: string, event?: string}} target
 * @param {{namespace: string, declaration: boolean}} occurrence
 * @param {string} ext
 * @param {string} currentEvent
 */
function referenceMatches(target, occurrence, ext, currentEvent) {
	switch (target.namespace) {
		case 'type':
			return ext === 'ev'
				? occurrence.namespace === 'type'
				: occurrence.namespace === 'type' || occurrence.namespace === 'unknown';
		case 'event':
			return occurrence.namespace === 'event';
		case 'unit':
			return occurrence.namespace === 'unit';
		case 'handler':
			return occurrence.namespace === 'handler';
		case 'param':
			return (
				ext === 'ev' &&
				Boolean(target.event) &&
				currentEvent === target.event &&
				(occurrence.namespace === 'param' || occurrence.namespace === 'unknown')
			);
		case 'selector':
			return occurrence.namespace === 'selector';
		default:
			return true;
	}
}

module.exports = { GunyahIndex, TYPE_KINDS };
