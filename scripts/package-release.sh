#!/bin/sh
set -eu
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
  node build.mjs
  npm pack --workspaces=false --pack-destination ../..
)
