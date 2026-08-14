'use strict';

const assert = require('node:assert/strict');
const Module = require('node:module');
const test = require('node:test');

class Position {
	constructor(line, character) {
		this.line = line;
		this.character = character;
	}
}

class Range {
	constructor(startLine, startCharacter, endLine, endCharacter) {
		if (startLine instanceof Position) {
			this.start = startLine;
			this.end = startCharacter;
		} else {
			this.start = new Position(startLine, startCharacter);
			this.end = new Position(endLine, endCharacter);
		}
	}
}

class Location {
	constructor(uri, range) {
		this.uri = uri;
		this.range = range;
	}
}

class Uri {
	constructor(fsPath) {
		this.fsPath = fsPath;
	}

	toString() {
		return `file://${this.fsPath}`;
	}

	static file(fsPath) {
		return new Uri(fsPath);
	}
}

class RelativePattern {
	constructor(folder, pattern) {
		this.folder = folder;
		this.pattern = pattern;
	}
}

class TextDocument {
	constructor(fsPath, text) {
		this.uri = Uri.file(fsPath);
		this.text = text;
	}

	getText(range) {
		if (!range) {
			return this.text;
		}
		const line = this.lineAt(range.start.line).text;
		return line.slice(range.start.character, range.end.character);
	}

	lineAt(line) {
		return { text: this.text.split(/\r?\n/)[line] || '' };
	}

	getWordRangeAtPosition(position) {
		const line = this.lineAt(position.line).text;
		const words = /[A-Za-z_][A-Za-z0-9_]*/g;
		let match;
		while ((match = words.exec(line))) {
			if (
				position.character >= match.index &&
				position.character <= match.index + match[0].length
			) {
				return new Range(
					position.line,
					match.index,
					position.line,
					match.index + match[0].length
				);
			}
		}
		return undefined;
	}
}

const workspaceFolder = { uri: Uri.file('/workspace') };
const state = {
	files: new Map(),
	readFileHook: null
};

const workspace = {
	textDocuments: [],
	async findFiles(pattern) {
		const glob = typeof pattern === 'string' ? pattern : pattern.pattern;
		const wantsC = glob.includes('{c,h}');
		return [...state.files.keys()]
			.filter((path) =>
				wantsC ? /\.(?:c|h)$/.test(path) : /\.(?:tc|hvc|ev)$/.test(path)
			)
			.map((path) => Uri.file(path));
	},
	fs: {
		async readFile(uri) {
			if (state.readFileHook) {
				return state.readFileHook(uri);
			}
			return Buffer.from(state.files.get(uri.fsPath) || '');
		}
	},
	getWorkspaceFolder(uri) {
		return uri.fsPath.startsWith('/workspace/') ? workspaceFolder : undefined;
	},
	asRelativePath(uri) {
		return uri.fsPath.replace(/^\/workspace\//, '');
	}
};

const vscode = {
	workspace,
	Position,
	Range,
	Location,
	Uri,
	RelativePattern,
	MarkdownString: class MarkdownString {
		constructor(value) {
			this.value = value;
		}
	},
	Hover: class Hover {},
	DocumentSymbol: class DocumentSymbol {},
	SymbolKind: {
		Module: 1,
		Event: 2,
		Function: 3,
		Enum: 4,
		Struct: 5,
		Class: 6
	}
};

const originalLoad = Module._load;
Module._load = function load(request, parent, isMain) {
	if (request === 'vscode') {
		return vscode;
	}
	return originalLoad.call(this, request, parent, isMain);
};
const { GunyahIndex } = require('../indexer');
Module._load = originalLoad;

function reset(files) {
	state.files = new Map(Object.entries(files));
	state.readFileHook = null;
	workspace.textDocuments = [];
}

function positionOf(document, needle, occurrence = 1) {
	const lines = document.text.split(/\r?\n/);
	let seen = 0;
	for (let line = 0; line < lines.length; line++) {
		let from = 0;
		while (from <= lines[line].length) {
			const character = lines[line].indexOf(needle, from);
			if (character < 0) {
				break;
			}
			seen += 1;
			if (seen === occurrence) {
				return new Position(line, character + Math.floor(needle.length / 2));
			}
			from = character + needle.length;
		}
	}
	throw new Error(`Could not find ${needle} occurrence ${occurrence}`);
}

function locationLines(locations, path) {
	return locations
		.filter((location) => location.uri.fsPath === path)
		.map((location) => location.range.start.line);
}

test('a stale DSL rebuild cannot overwrite a newer generation', async () => {
	reset({ '/workspace/types.tc': 'define placeholder object\n' });
	let readCount = 0;
	let releaseFirst;
	let markFirstStarted;
	const firstStarted = new Promise((resolve) => {
		markFirstStarted = resolve;
	});
	const firstGate = new Promise((resolve) => {
		releaseFirst = resolve;
	});
	state.readFileHook = async () => {
		readCount += 1;
		if (readCount === 1) {
			markFirstStarted();
			await firstGate;
			return Buffer.from('define stale object\n');
		}
		return Buffer.from('define fresh object\n');
	};

	const index = new GunyahIndex();
	const first = index.ensureReady();
	await firstStarted;
	index.invalidate();
	const second = index.ensureReady();
	await second;
	releaseFirst();
	await first;

	assert.equal(index.byName.has('stale'), false);
	assert.equal(index.byName.has('fresh'), true);
});

test('C cache refreshes after invalidation and reads unsaved documents', async () => {
	reset({ '/workspace/handlers.c': 'old_handler(void)\n' });
	const owner = new TextDocument('/workspace/events.ev', 'subscribe ready\n');
	const index = new GunyahIndex();

	const first = await index.ensureCReady(owner);
	assert.equal(first.has('old_handler'), true);

	workspace.textDocuments = [
		new TextDocument('/workspace/handlers.c', 'new_handler(void)\n')
	];
	index.invalidateC();
	const second = await index.ensureCReady(owner);
	assert.equal(second.has('old_handler'), false);
	assert.equal(second.has('new_handler'), true);
});

test('event references include publishers and subscribers but not comments or strings', async () => {
	const eventText = [
		'interface core',
		'event object_create',
		'\tparam thread: thread_t',
		'subscribe object_create(thread)',
		'\thandler core_handle(thread)',
		'// object_create thread',
		'event other',
		'\tparam thread: uint32_t',
		'subscribe other(thread)',
		'constant note: "object_create thread"'
	].join('\n');
	reset({ '/workspace/events.ev': eventText });
	const document = new TextDocument('/workspace/events.ev', eventText);
	workspace.textDocuments = [document];
	const index = new GunyahIndex();
	await index.ensureReady();

	const withDeclaration = await index.provideReferences(
		document,
		positionOf(document, 'object_create'),
		{ includeDeclaration: true }
	);
	assert.deepEqual(locationLines(withDeclaration, document.uri.fsPath), [1, 3]);

	const withoutDeclaration = await index.provideReferences(
		document,
		positionOf(document, 'object_create'),
		{ includeDeclaration: false }
	);
	assert.deepEqual(locationLines(withoutDeclaration, document.uri.fsPath), [3]);
});

test('parameter references stay inside the matching event context', async () => {
	const eventText = [
		'interface core',
		'event object_create',
		'\tparam thread: thread_t',
		'subscribe object_create(thread)',
		'\thandler core_handle(thread)',
		'// thread',
		'event other',
		'\tparam thread: uint32_t',
		'subscribe other(thread)',
		'constant note: "thread"'
	].join('\n');
	reset({ '/workspace/events.ev': eventText });
	const document = new TextDocument('/workspace/events.ev', eventText);
	workspace.textDocuments = [document];
	const index = new GunyahIndex();
	await index.ensureReady();

	const references = await index.provideReferences(
		document,
		positionOf(document, 'thread'),
		{ includeDeclaration: true }
	);
	assert.deepEqual(locationLines(references, document.uri.fsPath), [2, 3, 4]);
});

test('type references do not absorb same-named event parameters', async () => {
	const typeText = [
		'define thread object',
		'object thread',
		'// thread',
		'constant note "thread"'
	].join('\n');
	const eventText = [
		'interface core',
		'event object_create',
		'\tparam thread: thread_t',
		'subscribe object_create(thread)'
	].join('\n');
	reset({
		'/workspace/types.tc': typeText,
		'/workspace/events.ev': eventText
	});
	const document = new TextDocument('/workspace/types.tc', typeText);
	workspace.textDocuments = [document];
	const index = new GunyahIndex();
	await index.ensureReady();

	const references = await index.provideReferences(
		document,
		positionOf(document, 'thread'),
		{ includeDeclaration: true }
	);
	assert.deepEqual(locationLines(references, document.uri.fsPath), [0, 1]);
	assert.equal(
		references.some((location) => location.uri.fsPath.endsWith('events.ev')),
		false
	);
});
