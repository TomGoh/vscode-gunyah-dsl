# Contributing to Gunyah DSL

Thanks for helping improve Gunyah language support.

## Development setup

Use Node.js 20 or newer for the development and packaging toolchain.

```sh
git clone https://github.com/TomGoh/vscode-gunyah-dsl.git
cd vscode-gunyah-dsl
npm install
npm run check
npm test
```

Build an installable package with:

```sh
npm run package:vsix
```

You can install the result into one editor without modifying extension registry
files directly:

```sh
./install.sh --code
./install.sh --cursor
```

## Making changes

- Keep the extension compatible with the `engines.vscode` version declared in
  `package.json`.
- Add or update a regression test for indexer and navigation changes.
- Test grammar changes against representative real `.tc`, `.hvc`, or `.ev`
  files, including comments, strings, and malformed/incomplete input.
- Keep generated VSIX files, dependency directories, credentials, and tokens out
  of commits.
- Update `CHANGELOG.md` for user-visible behavior changes.

## Pull requests

Before opening a pull request, run:

```sh
npm run check
npm test
npm run package:vsix
```

Describe the affected DSL and include a small example that demonstrates the old
and new behavior. Do not include proprietary source files in fixtures.

## Reporting issues

Open an issue at
[github.com/TomGoh/vscode-gunyah-dsl/issues](https://github.com/TomGoh/vscode-gunyah-dsl/issues)
with the editor version, extension version, file type, a minimal example, and the
expected navigation or highlighting result.
