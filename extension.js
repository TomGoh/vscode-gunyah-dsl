'use strict';
// Copyright (c) 2026 Haoze Wu <wuhaoze@kylinos.cn>
// SPDX-License-Identifier: BSD-3-Clause

const vscode = require('vscode');
const indexer = require('./indexer');

const DSL_SELECTOR = [
	{ language: 'gunyah-typed' },
	{ language: 'gunyah-hypercall' },
	{ language: 'gunyah-events' }
];

/** @type {indexer.GunyahIndex} */
let index;

function activate(context) {
	index = new indexer.GunyahIndex();

	context.subscriptions.push(
		vscode.languages.registerDefinitionProvider(DSL_SELECTOR, {
			provideDefinition(document, position) {
				return index.provideDefinition(document, position);
			}
		}),
		vscode.languages.registerHoverProvider(DSL_SELECTOR, {
			provideHover(document, position) {
				return index.provideHover(document, position);
			}
			}),
			vscode.languages.registerReferenceProvider(DSL_SELECTOR, {
				provideReferences(document, position, referenceContext, token) {
					return index.provideReferences(
						document,
						position,
						referenceContext,
						token
					);
				}
			}),
		vscode.languages.registerDocumentSymbolProvider(DSL_SELECTOR, {
			provideDocumentSymbols(document) {
				return index.provideDocumentSymbols(document);
			}
		})
	);

	const watcher = vscode.workspace.createFileSystemWatcher('**/*.{tc,hvc,ev}');
	watcher.onDidCreate(() => index.invalidate());
	watcher.onDidChange(() => index.invalidate());
	watcher.onDidDelete(() => index.invalidate());

	const cWatcher = vscode.workspace.createFileSystemWatcher('**/*.{c,h}');
	cWatcher.onDidCreate(() => index.invalidateC());
	cWatcher.onDidChange(() => index.invalidateC());
	cWatcher.onDidDelete(() => index.invalidateC());
	context.subscriptions.push(watcher, cWatcher);

	context.subscriptions.push(
		vscode.workspace.onDidChangeTextDocument((e) => {
			if (/\.(tc|hvc|ev)$/.test(e.document.uri.fsPath)) {
				index.invalidate();
			} else if (/\.(c|h)$/.test(e.document.uri.fsPath)) {
				index.invalidateC();
			}
		})
	);

	void index.ensureReady().catch((error) => {
		console.error('Gunyah DSL initial index failed:', error);
	});
}

function deactivate() {
	index = undefined;
}

module.exports = { activate, deactivate };
