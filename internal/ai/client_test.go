package ai

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

// fakeGateway answers every chat request with body (as text/event-stream
// unless it starts with "{"), recording the decoded request.
func fakeGateway(t *testing.T, status int, body string) (*Client, *map[string]any) {
	t.Helper()
	var got map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer k" {
			t.Errorf("Authorization = %q", r.Header.Get("Authorization"))
		}
		if !strings.HasPrefix(r.Header.Get("X-Request-ID"), "SQLOUPE:") {
			t.Errorf("X-Request-ID = %q", r.Header.Get("X-Request-ID"))
		}
		raw, _ := io.ReadAll(r.Body)
		json.Unmarshal(raw, &got)
		if strings.HasPrefix(body, "{") {
			w.Header().Set("Content-Type", "application/json")
		} else {
			w.Header().Set("Content-Type", "text/event-stream")
		}
		w.WriteHeader(status)
		io.WriteString(w, body)
	}))
	t.Cleanup(srv.Close)
	c, err := New(Config{Endpoint: srv.URL + "/", APIKey: "k", Model: "m"})
	if err != nil {
		t.Fatal(err)
	}
	return c, &got
}

func sse(events ...string) string {
	var b strings.Builder
	for _, e := range events {
		b.WriteString("data: " + e + "\n\n")
	}
	return b.String()
}

func TestStreamText(t *testing.T) {
	c, got := fakeGateway(t, 200, sse(
		`{"model":"deepseek-x","choices":[{"delta":{"role":"assistant","content":"你"}}]}`,
		`{"choices":[{"delta":{"content":"好"}}]}`,
		`not json`,
		`{"choices":[{"delta":{},"finish_reason":"stop"}]}`,
		`{"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}`,
		`[DONE]`,
	))
	var text strings.Builder
	reply, err := c.Stream(context.Background(), Request{Messages: []Message{{Role: "user", Content: "hi"}}}, func(d Delta) {
		text.WriteString(d.Text)
	})
	if err != nil {
		t.Fatal(err)
	}
	if text.String() != "你好" || reply.Message.Content != "你好" || reply.FinishReason != "stop" {
		t.Fatalf("reply = %+v, streamed %q", reply, text.String())
	}
	if reply.Model != "deepseek-x" || reply.Usage == nil || reply.Usage.TotalTokens != 5 {
		t.Fatalf("model/usage = %q %+v", reply.Model, reply.Usage)
	}

	// The request: explicit fields, no DeepSeek switches for a non-DeepSeek
	// model, no tools key.
	body := *got
	if body["model"] != "m" || body["stream"] != true {
		t.Fatalf("body = %v", body)
	}
	if _, ok := body["thinking"]; ok {
		t.Fatalf("DeepSeek extra body sent to another model: %v", body)
	}
	if _, ok := body["tools"]; ok {
		t.Fatal("tools sent without tools")
	}
}

func TestStreamToolCalls(t *testing.T) {
	// Arguments split over chunks, the id and name only on the first delta,
	// two calls interleaved, finish_reason given as "stop" by a lax gateway.
	c, got := fakeGateway(t, 200, sse(
		`{"choices":[{"delta":{"content":"好的"}}]}`,
		`{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_a","type":"function","function":{"name":"write_sql","arguments":""}}]}}]}`,
		`{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\"sql\":\"SELECT"}}]}}]}`,
		`{"choices":[{"delta":{"tool_calls":[{"index":1,"id":"call_b","function":{"name":"list_tables","arguments":"{}"}}]}}]}`,
		`{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":" 1\",\"mode\":\"replace_all\"}"}}]}}]}`,
		`{"choices":[{"delta":{},"finish_reason":"stop"}]}`,
		`[DONE]`,
	))
	var toolArgs strings.Builder
	tools := []Tool{{Type: "function", Function: Function{Name: "write_sql", Parameters: json.RawMessage(`{"type":"object"}`)}}}
	reply, err := c.Stream(context.Background(), Request{Tools: tools}, func(d Delta) {
		if d.Tool != nil && d.Tool.Index == 0 {
			toolArgs.WriteString(d.Tool.Arguments)
		}
	})
	if err != nil {
		t.Fatal(err)
	}
	calls := reply.Message.ToolCalls
	if len(calls) != 2 {
		t.Fatalf("calls = %+v", calls)
	}
	if calls[0].ID != "call_a" || calls[0].Function.Name != "write_sql" ||
		calls[0].Function.Arguments != `{"sql":"SELECT 1","mode":"replace_all"}` {
		t.Fatalf("call 0 = %+v", calls[0])
	}
	if calls[1].ID != "call_b" || calls[1].Function.Name != "list_tables" {
		t.Fatalf("call 1 = %+v", calls[1])
	}
	if toolArgs.String() != calls[0].Function.Arguments {
		t.Fatalf("streamed arguments %q", toolArgs.String())
	}
	if _, ok := (*got)["tools"]; !ok {
		t.Fatal("tools not sent")
	}
}

func TestStreamIgnoredByGateway(t *testing.T) {
	// One JSON document instead of events, longer than any scanner line.
	long := strings.Repeat("x", 200_000)
	c, _ := fakeGateway(t, 200, `{"model":"m2","choices":[{"message":{"role":"assistant","content":"`+long+`",`+
		`"tool_calls":[{"id":"c1","type":"function","function":{"name":"write_sql","arguments":"{}"}}]},"finish_reason":"tool_calls"}],`+
		`"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}`)
	var streamed int
	reply, err := c.Stream(context.Background(), Request{}, func(d Delta) { streamed += len(d.Text) })
	if err != nil {
		t.Fatal(err)
	}
	if reply.Message.Content != long || streamed != len(long) || len(reply.Message.ToolCalls) != 1 || reply.Model != "m2" {
		t.Fatalf("reply = %d chars, %d streamed, %+v", len(reply.Message.Content), streamed, reply.Message.ToolCalls)
	}
}

func TestStreamErrors(t *testing.T) {
	c, _ := fakeGateway(t, 401, `{"error":{"message":"invalid token","type":"auth"}}`)
	_, err := c.Stream(context.Background(), Request{}, nil)
	var apiErr *APIError
	if !errors.As(err, &apiErr) || apiErr.Status != 401 || apiErr.Message != "invalid token" {
		t.Fatalf("err = %v", err)
	}

	c, _ = fakeGateway(t, 502, "Bad Gateway")
	if _, err := c.Stream(context.Background(), Request{}, nil); !errors.As(err, &apiErr) || apiErr.Message != "Bad Gateway" {
		t.Fatalf("err = %v", err)
	}

	// An error streamed after the response started.
	c, _ = fakeGateway(t, 200, sse(`{"choices":[{"delta":{"content":"a"}}]}`, `{"error":{"message":"overloaded"}}`))
	if _, err := c.Stream(context.Background(), Request{}, nil); err == nil || !strings.Contains(err.Error(), "overloaded") {
		t.Fatalf("err = %v", err)
	}
}

func TestExtraBody(t *testing.T) {
	if _, err := New(Config{APIKey: " "}); !errors.Is(err, ErrNotConfigured) {
		t.Fatalf("err = %v", err)
	}
	if _, err := ParseExtraBody("[1]", "m"); err == nil {
		t.Fatal("array accepted")
	}
	m, err := ParseExtraBody("{}", "deepseek-flash")
	if err != nil || len(m) != 0 {
		t.Fatalf("{} = %v, %v", m, err)
	}

	// An empty setting only turns DeepSeek's thinking off for DeepSeek models.
	for model, want := range map[string]int{"": 2, "deepseek-flash": 2, "DeepSeek-V3": 2, "gemini-2.5-flash": 0, "claude-sonnet-5-5": 0} {
		m, err := ParseExtraBody(" ", model)
		if err != nil || len(m) != want {
			t.Fatalf("default for %q = %v, %v; want %d fields", model, m, err, want)
		}
	}

	// Explicit fields win over the extra body.
	var got map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		json.NewDecoder(r.Body).Decode(&got)
		io.WriteString(w, sse(`[DONE]`))
	}))
	defer srv.Close()
	c, _ := New(Config{Endpoint: srv.URL, APIKey: "k", Model: "mine", ExtraBody: `{"model":"other","stream":false,"temperature":0.2}`})
	if _, err := c.Stream(context.Background(), Request{}, nil); err != nil {
		t.Fatal(err)
	}
	if got["model"] != "mine" || got["stream"] != true || got["temperature"] != 0.2 {
		t.Fatalf("body = %v", got)
	}
}

func TestToolOnlyAssistantMessageHasNullContent(t *testing.T) {
	raw, _ := json.Marshal(Message{Role: "assistant", ToolCalls: []ToolCall{{ID: "a", Type: "function"}}})
	if !strings.Contains(string(raw), `"content":null`) {
		t.Fatalf("json = %s", raw)
	}
	raw, _ = json.Marshal(Message{Role: "user"})
	if !strings.Contains(string(raw), `"content":""`) {
		t.Fatalf("json = %s", raw)
	}
}

func TestModels(t *testing.T) {
	c, _ := fakeGateway(t, 200, `{"data":[{"id":"b"},{"id":"a"}]}`)
	ids, err := c.Models(context.Background())
	if err != nil || strings.Join(ids, ",") != "a,b" {
		t.Fatalf("ids = %v, %v", ids, err)
	}
}

// TestGateway calls the real gateway with one tool and checks that the model
// calls it. It runs only when SQLOUPE_AI_KEY_FILE names a file holding the key:
//
//	SQLOUPE_AI_KEY_FILE=/path/to/key go test ./internal/ai -run TestGateway -v
//
// SQLOUPE_AI_ENDPOINT and SQLOUPE_AI_MODEL override the defaults; SQLOUPE_AI_RESOLVE
// (host=ip) connects to that address where DNS does not know the gateway.
func TestGateway(t *testing.T) {
	path := os.Getenv("SQLOUPE_AI_KEY_FILE")
	if path == "" {
		t.Skip("SQLOUPE_AI_KEY_FILE not set")
	}
	key, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	c, err := New(Config{
		Endpoint: os.Getenv("SQLOUPE_AI_ENDPOINT"),
		APIKey:   strings.TrimSpace(string(key)),
		Model:    os.Getenv("SQLOUPE_AI_MODEL"),
	})
	if err != nil {
		t.Fatal(err)
	}
	if host, ip, ok := strings.Cut(os.Getenv("SQLOUPE_AI_RESOLVE"), "="); ok {
		tr := c.http.Transport.(*http.Transport)
		dial := (&net.Dialer{}).DialContext
		tr.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
			if h, port, _ := net.SplitHostPort(addr); h == host {
				addr = net.JoinHostPort(ip, port)
			}
			return dial(ctx, network, addr)
		}
	}
	tools := []Tool{{Type: "function", Function: Function{
		Name:        "write_sql",
		Description: "Write SQL into the user's editor.",
		Parameters:  json.RawMessage(`{"type":"object","properties":{"sql":{"type":"string"}},"required":["sql"]}`),
	}}}
	msgs := []Message{
		{Role: "system", Content: "You write SQL into the user's editor with the write_sql tool."},
		{Role: "user", Content: "Write a query counting the rows of table orders."},
	}
	var deltas int
	reply, err := c.Stream(context.Background(), Request{Messages: msgs, Tools: tools}, func(Delta) { deltas++ })
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("model=%s finish=%s deltas=%d usage=%+v text=%q calls=%+v",
		reply.Model, reply.FinishReason, deltas, reply.Usage, reply.Message.Content, reply.Message.ToolCalls)
	if len(reply.Message.ToolCalls) == 0 {
		t.Fatal("the model did not call the tool")
	}
	var args struct{ SQL string }
	if err := json.Unmarshal([]byte(reply.Message.ToolCalls[0].Function.Arguments), &args); err != nil || args.SQL == "" {
		t.Fatalf("arguments %q: %v", reply.Message.ToolCalls[0].Function.Arguments, err)
	}

	// The second leg of the loop: the tool result goes back and the model answers.
	msgs = append(msgs, reply.Message, Message{Role: "tool", ToolCallID: reply.Message.ToolCalls[0].ID, Content: "ok: written"})
	final, err := c.Stream(context.Background(), Request{Messages: msgs, Tools: tools}, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("after tool result: finish=%s text=%q calls=%d", final.FinishReason, final.Message.Content, len(final.Message.ToolCalls))
}
