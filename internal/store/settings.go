package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
)

// Settings are user preferences. They are stored as one JSON document so new
// fields only need a default here, not a migration.
type Settings struct {
	RowLimit       int    `json:"rowLimit"`       // rows kept per result set
	TimeoutSeconds int    `json:"timeoutSeconds"` // 0 = no timeout
	Theme          string `json:"theme"`          // system | light | dark
	Language       string `json:"language"`       // auto (follow the browser) | zh | en
}

var (
	themes    = []string{"system", "light", "dark"}
	languages = []string{"auto", "zh", "en"}
)

func DefaultSettings() Settings {
	return Settings{RowLimit: 1000, TimeoutSeconds: 300, Theme: "system", Language: "auto"}
}

func (st Settings) Validate() error {
	switch {
	case st.RowLimit < 1 || st.RowLimit > 100_000:
		return &ValidationError{Msg: "rowLimit must be between 1 and 100000"}
	case st.TimeoutSeconds < 0 || st.TimeoutSeconds > 86_400:
		return &ValidationError{Msg: "timeoutSeconds must be between 0 and 86400"}
	case !slices.Contains(themes, st.Theme):
		return &ValidationError{Msg: "theme must be system, light or dark"}
	case !slices.Contains(languages, st.Language):
		return &ValidationError{Msg: "language must be auto, zh or en"}
	}
	return nil
}

const settingsKey = "app"

func (s *Store) GetSettings(ctx context.Context) (Settings, error) {
	st := DefaultSettings()
	var raw string
	err := s.db.QueryRowContext(ctx, `SELECT value FROM settings WHERE key = ?`, settingsKey).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return st, nil
	}
	if err != nil {
		return st, err
	}
	// Unmarshal over the defaults: fields missing from older documents keep them.
	return st, json.Unmarshal([]byte(raw), &st)
}

func (s *Store) PutSettings(ctx context.Context, st Settings) error {
	if err := st.Validate(); err != nil {
		return err
	}
	raw, err := json.Marshal(st)
	if err != nil {
		return err
	}
	_, err = s.db.ExecContext(ctx, `
		INSERT INTO settings (key, value) VALUES (?, ?)
		ON CONFLICT (key) DO UPDATE SET value = excluded.value`, settingsKey, string(raw))
	return err
}
