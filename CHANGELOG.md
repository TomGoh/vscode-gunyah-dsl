# Changelog

All notable changes to Gunyah DSL are documented in this file. The project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.3.0] - 2026-08-14

### Added

- Syntax highlighting and language configuration for `.tc`, `.hvc`, and `.ev`.
- Go to Definition, hover information, references, and document symbols.
- Event-to-C handler/unwinder navigation and header include navigation.
- Workspace-aware operation for local, Remote SSH, and Dev Container projects.
- Official `@vscode/vsce` packaging and Open VSX publishing tooling.
- Regression tests for indexing, cache invalidation, and reference scoping.
- New Typed, Hypercall, and Events file icons.

### Fixed

- Refresh C/header indexes after saved or unsaved source changes.
- Prevent stale asynchronous DSL scans from overwriting newer indexes.
- Exclude comments, strings, and unrelated event parameter scopes from Find All
  References results.
- Remove direct extension-directory deletion and `.obsolete` registry editing
  from the local installer.

[Unreleased]: https://github.com/TomGoh/vscode-gunyah-dsl/compare/v0.3.0...HEAD
[0.3.0]: https://github.com/TomGoh/vscode-gunyah-dsl/releases/tag/v0.3.0
