#!/usr/bin/env bash
# Package with the official VS Code toolchain and install into one editor.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
EDITOR=""
PACK_ONLY=false

usage() {
	cat <<'EOF'
Usage: ./install.sh [--code | --cursor | --pack-only]

  --code       Install into Visual Studio Code.
  --cursor     Install into Cursor.
  --pack-only  Build the VSIX without installing it.

If exactly one of code/cursor is on PATH, it is selected automatically.
EOF
}

while [[ $# -gt 0 ]]; do
	case "$1" in
		--code)
			[[ -z "${EDITOR}" ]] || { echo "Choose only one editor." >&2; exit 2; }
			EDITOR="code"
			;;
		--cursor)
			[[ -z "${EDITOR}" ]] || { echo "Choose only one editor." >&2; exit 2; }
			EDITOR="cursor"
			;;
		--pack-only)
			PACK_ONLY=true
			;;
		-h|--help)
			usage
			exit 0
			;;
		*)
			echo "Unknown option: $1" >&2
			usage >&2
			exit 2
			;;
	esac
	shift
done

if [[ "${PACK_ONLY}" == true && -n "${EDITOR}" ]]; then
	echo "--pack-only cannot be combined with an editor option." >&2
	exit 2
fi

command -v node >/dev/null 2>&1 || { echo "Node.js is required." >&2; exit 1; }
command -v npm >/dev/null 2>&1 || { echo "npm is required." >&2; exit 1; }

if [[ ! -x "${ROOT}/node_modules/.bin/vsce" ]]; then
	echo "Dependencies are not installed. Run: npm install" >&2
	exit 1
fi

VERSION="$(node -e 'process.stdout.write(require(process.argv[1]).version)' "${ROOT}/package.json")"
PACKAGE_NAME="$(node -e 'process.stdout.write(require(process.argv[1]).name)' "${ROOT}/package.json")"
PUBLISHER="$(node -e 'process.stdout.write(require(process.argv[1]).publisher)' "${ROOT}/package.json")"
VSIX="${ROOT}/${PACKAGE_NAME}-${VERSION}.vsix"

(
	cd "${ROOT}"
	npm run package:vsix -- --out "${VSIX}"
)

echo "Packed ${VSIX}"

if [[ "${PACK_ONLY}" == true ]]; then
	exit 0
fi

if [[ -z "${EDITOR}" ]]; then
	code_cli="$(command -v code || true)"
	cursor_cli="$(command -v cursor || true)"
	if [[ -n "${code_cli}" && -n "${cursor_cli}" ]]; then
		echo "Both VS Code and Cursor are available; choose --code or --cursor." >&2
		exit 2
	elif [[ -n "${code_cli}" ]]; then
		EDITOR="code"
	elif [[ -n "${cursor_cli}" ]]; then
		EDITOR="cursor"
	else
		echo "Neither code nor cursor is on PATH." >&2
		echo "Install ${VSIX} using: Extensions: Install from VSIX..." >&2
		exit 1
	fi
fi

if ! command -v "${EDITOR}" >/dev/null 2>&1; then
	echo "${EDITOR} is not on PATH." >&2
	exit 1
fi

"${EDITOR}" --install-extension "${VSIX}" --force
echo "Installed ${PUBLISHER}.${PACKAGE_NAME} ${VERSION} into ${EDITOR}."
echo "Reload the editor window to activate the new version."
