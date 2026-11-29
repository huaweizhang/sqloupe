package store

import (
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"time"

	"sqloupe/internal/ai"
)

// AIConfig is how to reach the model gateway. The key itself is never part
// of it; use AIKey when calling the gateway.
type AIConfig struct {
	Endpoint string `json:"endpoint"`
	Model    string `json:"model"`
	// ExtraBody is a JSON object merged into each request; "" = the default.
	ExtraBody string `json:"extraBody"`
	HasKey    bool   `json:"hasKey"`
}

// AIConfigInput is what a client sends. A nil APIKey keeps the stored key;
// an empty string removes it.
type AIConfigInput struct {
	Endpoint  string  `json:"endpoint"`
	Model     string  `json:"model"`
	ExtraBody string  `json:"extraBody"`
	APIKey    *string `json:"apiKey"`
}

const (
	aiConfigKey = "ai"
	aiKeyKey    = "ai.key"
)

var aiKeyLabel = []byte("ai:key")

// Validate normalizes the input and fills in defaults.
func (in *AIConfigInput) Validate() error {
	in.Endpoint = strings.TrimRight(strings.TrimSpace(in.Endpoint), "/")
	in.Model = strings.TrimSpace(in.Model)
	in.ExtraBody = strings.TrimSpace(in.ExtraBody)
	if in.Endpoint == "" {
		in.Endpoint = ai.DefaultEndpoint
	}
	if in.Model == "" {
		in.Model = ai.DefaultModel
	}
	u, err := url.Parse(in.Endpoint)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return &ValidationError{Msg: "the address must be an http:// or https:// URL", Zh: "地址必须是 http:// 或 https:// 开头的 URL"}
	}
	if _, err := ai.ParseExtraBody(in.ExtraBody, in.Model); err != nil {
		return &ValidationError{Msg: err.Error(), Zh: "额外参数必须是一个 JSON 对象"}
	}
	return nil
}

func (s *Store) GetAIConfig(ctx context.Context) (AIConfig, error) {
	cfg := AIConfig{Endpoint: ai.DefaultEndpoint, Model: ai.DefaultModel}
	var raw string
	err := s.db.QueryRowContext(ctx, `SELECT value FROM settings WHERE key = ?`, aiConfigKey).Scan(&raw)
	switch {
	case errors.Is(err, sql.ErrNoRows):
	case err != nil:
		return cfg, err
	default:
		if err := json.Unmarshal([]byte(raw), &cfg); err != nil {
			return cfg, err
		}
	}
	err = s.db.QueryRowContext(ctx, `SELECT 1 FROM settings WHERE key = ?`, aiKeyKey).Scan(new(int))
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return cfg, err
	}
	cfg.HasKey = err == nil
	return cfg, nil
}

func (s *Store) PutAIConfig(ctx context.Context, in AIConfigInput) (AIConfig, error) {
	if err := in.Validate(); err != nil {
		return AIConfig{}, err
	}
	raw, err := json.Marshal(AIConfig{Endpoint: in.Endpoint, Model: in.Model, ExtraBody: in.ExtraBody})
	if err != nil {
		return AIConfig{}, err
	}
	err = s.inTx(ctx, func(tx *sql.Tx) error {
		if err := putSetting(ctx, tx, aiConfigKey, string(raw)); err != nil {
			return err
		}
		switch {
		case in.APIKey == nil:
			return nil
		case strings.TrimSpace(*in.APIKey) == "":
			_, err := tx.ExecContext(ctx, `DELETE FROM settings WHERE key = ?`, aiKeyKey)
			return err
		default:
			sealed := s.box.Seal([]byte(strings.TrimSpace(*in.APIKey)), aiKeyLabel)
			return putSetting(ctx, tx, aiKeyKey, base64.StdEncoding.EncodeToString(sealed))
		}
	})
	if err != nil {
		return AIConfig{}, err
	}
	return s.GetAIConfig(ctx)
}

// AIKey decrypts the stored API key ("" when none is stored).
func (s *Store) AIKey(ctx context.Context) (string, error) {
	var raw string
	err := s.db.QueryRowContext(ctx, `SELECT value FROM settings WHERE key = ?`, aiKeyKey).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	sealed, err := base64.StdEncoding.DecodeString(raw)
	if err != nil {
		return "", fmt.Errorf("decode AI key: %w", err)
	}
	plain, err := s.box.Open(sealed, aiKeyLabel)
	if err != nil {
		return "", fmt.Errorf("decrypt AI key: %w", err)
	}
	return string(plain), nil
}

func putSetting(ctx context.Context, tx *sql.Tx, key, value string) error {
	_, err := tx.ExecContext(ctx, `
		INSERT INTO settings (key, value) VALUES (?, ?)
		ON CONFLICT (key) DO UPDATE SET value = excluded.value`, key, value)
	return err
}

// AIMessage is one message of a tab's AI chat.
type AIMessage struct {
	ID      int64  `json:"id"`
	Role    string `json:"role"` // user | assistant | tool
	Content string `json:"content"`
	// Display is the user's own words; Content adds the editor and database
	// context that went to the model with them.
	Display    *string         `json:"display,omitempty"`
	Reasoning  string          `json:"reasoning,omitempty"`
	ToolCalls  json.RawMessage `json:"toolCalls,omitempty"`
	ToolCallID string          `json:"toolCallId,omitempty"`
	CreatedAt  time.Time       `json:"createdAt"`
}

func (s *Store) AIMessages(ctx context.Context, tabID int64) ([]AIMessage, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, role, content, display, reasoning, tool_calls, tool_call_id, created_at
		FROM ai_messages WHERE tab_id = ? ORDER BY id`, tabID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	list := []AIMessage{}
	for rows.Next() {
		var m AIMessage
		var display, calls sql.NullString
		var created string
		if err := rows.Scan(&m.ID, &m.Role, &m.Content, &display, &m.Reasoning, &calls, &m.ToolCallID, &created); err != nil {
			return nil, err
		}
		if display.Valid {
			m.Display = &display.String
		}
		if calls.Valid {
			m.ToolCalls = json.RawMessage(calls.String)
		}
		m.CreatedAt = parseTime(created)
		list = append(list, m)
	}
	return list, rows.Err()
}

// AddAIMessages appends messages to a tab's chat, all or none.
func (s *Store) AddAIMessages(ctx context.Context, tabID int64, msgs ...AIMessage) error {
	if len(msgs) == 0 {
		return nil
	}
	return s.inTx(ctx, func(tx *sql.Tx) error {
		ts := now()
		for _, m := range msgs {
			var calls any
			if len(m.ToolCalls) > 0 {
				calls = string(m.ToolCalls)
			}
			_, err := tx.ExecContext(ctx, `
				INSERT INTO ai_messages (tab_id, role, content, display, reasoning, tool_calls, tool_call_id, created_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
				tabID, m.Role, m.Content, m.Display, m.Reasoning, calls, m.ToolCallID, ts)
			if err != nil {
				if strings.Contains(err.Error(), "FOREIGN KEY") {
					return ErrNotFound
				}
				return err
			}
		}
		return nil
	})
}

func (s *Store) ClearAIMessages(ctx context.Context, tabID int64) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM ai_messages WHERE tab_id = ?`, tabID)
	return err
}
