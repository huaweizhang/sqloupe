#!/bin/sh
# Builds release archives for every supported platform into dist/:
#   sqloupe_<version>_<os>_<arch>.tar.gz (.zip on Windows) and checksums.txt.
# The frontend must already be built (make web); the Makefile's release
# target does that first.
#
#   scripts/release.sh v0.1.0
set -eu

version=${1:?usage: scripts/release.sh <version>}
targets="darwin/arm64 darwin/amd64 linux/amd64 linux/arm64 windows/amd64"
out=dist

test -f web/dist/index.html || { echo "web/dist is empty: run make web first" >&2; exit 1; }
rm -rf "$out"
mkdir -p "$out"

for target in $targets; do
	os=${target%/*}
	arch=${target#*/}
	name="sqloupe_${version}_${os}_${arch}"
	exe=sqloupe
	[ "$os" = windows ] && exe=sqloupe.exe

	mkdir -p "$out/$name"
	CGO_ENABLED=0 GOOS=$os GOARCH=$arch go build -trimpath \
		-ldflags "-s -w -X main.version=$version" -o "$out/$name/$exe" .
	cp README.md README.en.md "$out/$name/"
	[ -f LICENSE ] && cp LICENSE "$out/$name/"

	if [ "$os" = windows ]; then
		(cd "$out" && zip -qr "$name.zip" "$name")
	else
		tar -C "$out" -czf "$out/$name.tar.gz" "$name"
	fi
	rm -rf "${out:?}/$name"
	echo "built $name"
done

(cd "$out" && shasum -a 256 sqloupe_* > checksums.txt)
echo "archives and checksums.txt are in $out/"
