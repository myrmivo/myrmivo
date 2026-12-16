#!/bin/sh
set -eu
channel=${1:-stable}
case "$channel" in
  stable|dev) ;;
  *) echo 'Expected stable or dev' >&2; exit 1 ;;
esac
version=$(node -p "require('./client/package.json').version")
ref=$(git rev-parse HEAD)
digest=$(cat client/image.digest)
echo "$digest" | grep -Eq '^sha256:[0-9a-f]{64}$'
image="ghcr.io/myrmivo/myrmivo:$version@$digest"
# Stage a copy so packing a release never modifies the development manifest.
mkdir -p dist
stage=$(mktemp -d "$PWD/dist/release.XXXXXX")
cp -R client/src client/package.json client/build.mjs client/README.md LICENSE "$stage/"
sed "s|image: myrmivo-dev:$version$|image: $image|" client/compose.yaml > "$stage/compose.yaml"
grep -Fq "image: $image" "$stage/compose.yaml"
(
  cd "$stage"
  npm pkg set myrmivo.ref="$ref" --workspaces=false
  if [ "$channel" = dev ]; then
    node --input-type=module <<'JS'
import {readFileSync, writeFileSync} from 'node:fs'
const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
pkg.name = 'myrmivo-dev'
pkg.description = 'Development channel for Myrmivo Local. Use test data in isolated profiles.'
pkg.bin = { [pkg.name]: pkg.bin.myrmivo }
writeFileSync('package.json', JSON.stringify(pkg, null, 2) + '\n')
const readme = readFileSync('README.md', 'utf8')
  .replace('# Myrmivo Local', '# Myrmivo Local · development channel')
  .replaceAll('npx myrmivo', 'npx myrmivo-dev')
  .replaceAll('~/.myrmivo/', '~/.myrmivo-dev/')
writeFileSync('README.md',readme)
JS
  fi
  node build.mjs
  npm pack --workspaces=false --pack-destination ../..
)
