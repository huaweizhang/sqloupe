// Package web embeds the built frontend (web/dist) into the binary.
package web

import (
	"embed"
	"io/fs"
)

// dist/.keep keeps the directory present before the first `make web`, so the
// Go build never fails; the server then explains how to build the frontend.
//
//go:embed all:dist
var dist embed.FS

// Assets returns the built frontend with index.html at its root.
func Assets() fs.FS {
	sub, err := fs.Sub(dist, "dist")
	if err != nil {
		panic(err) // the directory is embedded, so this cannot happen
	}
	return sub
}
