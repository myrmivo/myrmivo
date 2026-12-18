#!/bin/sh
set -eu
ref=$(git rev-parse HEAD)
# Stage a copy so packing a release never modifies the development manifest.
mkdir -p dist
stage=$(mktemp -d "$PWD/dist/release.XXXXXX")
cp -R client/src client/package.json client/build.mjs client/README.md LICENSE "$stage/"
node scripts/package-images.mjs "$stage/compose.yaml"
(
  cd "$stage"
  npm pkg set myrmivo.ref="$ref" --workspaces=false
  node build.mjs
  npm pack --workspaces=false --pack-destination ../..
)
