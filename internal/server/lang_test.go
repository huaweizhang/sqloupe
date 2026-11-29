package server

import (
	"net/http/httptest"
	"strings"
	"testing"

	"sqloupe/internal/lang"
)

func TestValidationErrorFollowsLanguage(t *testing.T) {
	h := newTestServer(t)
	body := `{"endpoint":"ftp://x","model":"m","extraBody":"","apiKey":null}`
	for header, want := range map[string]string{"zh-CN": "地址必须是", "en-US,en;q=0.9": "must be an http://"} {
		req := httptest.NewRequest("PUT", "/api/ai/config", strings.NewReader(body))
		req.Host = "127.0.0.1:4580"
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept-Language", header)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != 400 || !strings.Contains(rec.Body.String(), want) {
			t.Errorf("Accept-Language %s: %d %s, want %q", header, rec.Code, rec.Body, want)
		}
	}
}

func TestSystemPromptNamesUILanguage(t *testing.T) {
	if p := systemPrompt("", "", lang.En); !strings.Contains(p, "没有可参考的提问时用英文") {
		t.Error("English UI not named in the prompt")
	}
	if p := systemPrompt("", "", lang.Zh); !strings.Contains(p, "没有可参考的提问时用中文") || strings.Contains(p, "{{") {
		t.Error("Chinese UI not named in the prompt, or a placeholder is left")
	}
}
