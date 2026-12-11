package server

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"sqloupe/internal/ai"
	"sqloupe/internal/store"
)

// gateway is a fake model gateway. Each chat request is answered by the next
// handler in replies; the decoded request bodies are kept.
type gateway struct {
	mu       sync.Mutex
	requests []map[string]any
	replies  []http.HandlerFunc
}

func (g *gateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	var body map[string]any
	json.NewDecoder(r.Body).Decode(&body)
	g.mu.Lock()
	g.requests = append(g.requests, body)
	var reply http.HandlerFunc
	if len(g.replies) > 0 {
		reply, g.replies = g.replies[0], g.replies[1:]
	}
	g.mu.Unlock()
	if reply == nil {
		http.Error(w, "no reply scripted", 500)
		return
	}
	reply(w, r)
}

func (g *gateway) last() map[string]any {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.requests[len(g.requests)-1]
}

func events(chunks ...string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		for _, c := range chunks {
			fmt.Fprintf(w, "data: %s\n\n", c)
		}
		io.WriteString(w, "data: [DONE]\n\n")
	}
}

// newAITestServer returns the app with one connection and tab 1, configured
// to use a fake gateway.
func newAITestServer(t *testing.T) (http.Handler, *gateway) {
	t.Helper()
	h := newTestServer(t)
	g := &gateway{}
	srv := httptest.NewServer(g)
	t.Cleanup(srv.Close)
	call(h, "POST", "/api/connections", `{"name":"pg","driver":"postgres","host":"127.0.0.1","port":1,"username":"u","password":null,"database":"","tls":"disable","color":"","readOnly":false}`)
	call(h, "POST", "/api/tabs", `{"title":"q","connectionId":1}`)
	if rec := call(h, "PUT", "/api/ai/config", `{"endpoint":"`+srv.URL+`","model":"m","extraBody":"","apiKey":"sk-test-key"}`); rec.Code != 200 {
		t.Fatalf("config: %d %s", rec.Code, rec.Body)
	}
	return h, g
}

type sseEvent struct {
	Type      string        `json:"type"`
	Text      string        `json:"text"`
	ToolCalls []ai.ToolCall `json:"toolCalls"`
	Message   string        `json:"message"`
}

func readEvents(t *testing.T, body string) []sseEvent {
	t.Helper()
	var out []sseEvent
	for _, line := range strings.Split(body, "\n") {
		if data, ok := strings.CutPrefix(line, "data: "); ok {
			var ev sseEvent
			if err := json.Unmarshal([]byte(data), &ev); err != nil {
				t.Fatalf("bad event %q", data)
			}
			out = append(out, ev)
		}
	}
	return out
}

func storedMessages(t *testing.T, h http.Handler) []store.AIMessage {
	t.Helper()
	var msgs []store.AIMessage
	json.NewDecoder(call(h, "GET", "/api/tabs/1/ai/messages", "").Body).Decode(&msgs)
	return msgs
}

func TestAIConfigHidesKey(t *testing.T) {
	h, _ := newAITestServer(t)
	rec := call(h, "GET", "/api/ai/config", "")
	if strings.Contains(rec.Body.String(), "sk-test-key") || !strings.Contains(rec.Body.String(), `"hasKey":true`) {
		t.Fatalf("config = %s", rec.Body)
	}
}

func TestAIChatNeedsKey(t *testing.T) {
	h := newTestServer(t)
	call(h, "POST", "/api/connections", `{"name":"pg","driver":"postgres","host":"127.0.0.1","port":1,"username":"u","password":null,"database":"","tls":"disable","color":"","readOnly":false}`)
	call(h, "POST", "/api/tabs", `{"title":"q","connectionId":1}`)
	rec := call(h, "POST", "/api/tabs/1/ai/chat", `{"message":{"text":"hi","content":"hi"}}`)
	if rec.Code != 400 || !strings.Contains(rec.Body.String(), "API Key") {
		t.Fatalf("chat without key: %d %s", rec.Code, rec.Body)
	}
	if rec := call(h, "POST", "/api/tabs/9/ai/chat", `{"message":{"text":"hi","content":"hi"}}`); rec.Code != 404 {
		t.Fatalf("missing tab: %d", rec.Code)
	}
}

func TestAIChatToolLoop(t *testing.T) {
	h, g := newAITestServer(t)
	g.replies = []http.HandlerFunc{
		events(
			`{"choices":[{"delta":{"content":"写好了"}}]}`,
			`{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","type":"function","function":{"name":"write_sql","arguments":"{\"sql\":\"SELECT 1;\","}}]}}]}`,
			`{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\"mode\":\"replace_all\"}"}}]}}]}`,
			`{"choices":[{"delta":{},"finish_reason":"tool_calls"}]}`,
		),
		events(`{"choices":[{"delta":{"content":"已写入编辑器。"},"finish_reason":"stop"}]}`),
	}

	rec := call(h, "POST", "/api/tabs/1/ai/chat", `{"message":{"text":"数一下","content":"<editor></editor>\n数一下"},"context":"PostgreSQL，schema public","connections":"- 订单库（PostgreSQL，当前）\n- 客户库（MySQL）"}`)
	if rec.Code != 200 || rec.Header().Get("Content-Type") != "text/event-stream" {
		t.Fatalf("chat: %d %s", rec.Code, rec.Body)
	}
	evs := readEvents(t, rec.Body.String())
	done := evs[len(evs)-1]
	if evs[0].Type != "delta" || evs[0].Text != "写好了" || done.Type != "done" || len(done.ToolCalls) != 1 ||
		done.ToolCalls[0].Function.Arguments != `{"sql":"SELECT 1;","mode":"replace_all"}` {
		t.Fatalf("events = %+v", evs)
	}

	// What went to the model: system prompt with the context, the tools, the
	// user content with its editor context.
	req := g.last()
	msgs := req["messages"].([]any)
	system := msgs[0].(map[string]any)["content"].(string)
	if !strings.Contains(system, "<database>\nPostgreSQL，schema public") ||
		!strings.Contains(system, "<connections>\n- 订单库（PostgreSQL，当前）\n- 客户库（MySQL）\n</connections>") ||
		len(req["tools"].([]any)) != len(chatTools) {
		t.Fatalf("request = %v", req)
	}
	if msgs[1].(map[string]any)["content"] != "<editor></editor>\n数一下" {
		t.Fatalf("user message = %v", msgs[1])
	}

	// A result for an unknown call is ignored; with nothing else, refused.
	if rec := call(h, "POST", "/api/tabs/1/ai/chat", `{"toolResults":[{"id":"nope","content":"x"}]}`); rec.Code != 409 {
		t.Fatalf("unknown tool result: %d %s", rec.Code, rec.Body)
	}

	rec = call(h, "POST", "/api/tabs/1/ai/chat", `{"toolResults":[{"id":"c1","content":"ok"}]}`)
	if evs := readEvents(t, rec.Body.String()); evs[len(evs)-1].Type != "done" {
		t.Fatalf("second leg events = %+v", evs)
	}
	msgs = g.last()["messages"].([]any)
	assistant := msgs[2].(map[string]any)
	tool := msgs[3].(map[string]any)
	if assistant["role"] != "assistant" || len(assistant["tool_calls"].([]any)) != 1 || tool["tool_call_id"] != "c1" || tool["content"] != "ok" {
		t.Fatalf("second leg messages = %v", msgs)
	}

	stored := storedMessages(t, h)
	roles := []string{}
	for _, m := range stored {
		roles = append(roles, m.Role)
	}
	if strings.Join(roles, ",") != "user,assistant,tool,assistant" || *stored[0].Display != "数一下" {
		t.Fatalf("stored = %+v", stored)
	}

	if rec := call(h, "DELETE", "/api/tabs/1/ai/messages", ""); rec.Code != 204 || len(storedMessages(t, h)) != 0 {
		t.Fatalf("clear: %d", rec.Code)
	}
}

func TestAIChatRepairsUnansweredCalls(t *testing.T) {
	h, g := newAITestServer(t)
	g.replies = []http.HandlerFunc{
		events(`{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","type":"function","function":{"name":"list_tables","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}`),
		events(`{"choices":[{"delta":{"content":"好"}}]}`),
	}
	call(h, "POST", "/api/tabs/1/ai/chat", `{"message":{"text":"a","content":"a"}}`)
	// The page was closed before the tool ran; the user asks something new.
	call(h, "POST", "/api/tabs/1/ai/chat", `{"message":{"text":"b","content":"b"}}`)
	msgs := g.last()["messages"].([]any)
	tool := msgs[3].(map[string]any)
	if tool["role"] != "tool" || tool["tool_call_id"] != "c1" || tool["content"] != interruptedResult || msgs[4].(map[string]any)["content"] != "b" {
		t.Fatalf("messages = %v", msgs)
	}
}

func TestAIChatGatewayError(t *testing.T) {
	h, g := newAITestServer(t)
	g.replies = []http.HandlerFunc{func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(429)
		io.WriteString(w, `{"error":{"message":"rate limited","type":"limit"}}`)
	}}
	rec := call(h, "POST", "/api/tabs/1/ai/chat", `{"message":{"text":"a","content":"a"}}`)
	evs := readEvents(t, rec.Body.String())
	if len(evs) != 1 || evs[0].Type != "error" || !strings.Contains(evs[0].Message, "rate limited") {
		t.Fatalf("events = %+v", evs)
	}
	// The question is not kept: the client puts it back in the input.
	if stored := storedMessages(t, h); len(stored) != 0 {
		t.Fatalf("stored = %+v", stored)
	}
}

// syncRecorder is a ResponseRecorder safe to read while the handler writes.
type syncRecorder struct {
	mu  sync.Mutex
	rec *httptest.ResponseRecorder
}

func (s *syncRecorder) Header() http.Header { return s.rec.Header() }
func (s *syncRecorder) WriteHeader(code int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.rec.WriteHeader(code)
}
func (s *syncRecorder) Write(b []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.rec.Write(b)
}
func (s *syncRecorder) Flush() {}
func (s *syncRecorder) body() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.rec.Body.String()
}

func TestAIChatStopKeepsPartialAnswerAndIsExclusive(t *testing.T) {
	h, g := newAITestServer(t)
	g.replies = []http.HandlerFunc{func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		io.WriteString(w, `data: {"choices":[{"delta":{"content":"一半"}}]}`+"\n\n")
		w.(http.Flusher).Flush()
		<-r.Context().Done() // never finishes on its own
	}}

	ctx, cancel := context.WithCancel(context.Background())
	req := httptest.NewRequest("POST", "/api/tabs/1/ai/chat", bytes.NewBufferString(`{"message":{"text":"q","content":"q"}}`)).WithContext(ctx)
	req.Host = "127.0.0.1:4580"
	req.Header.Set("Content-Type", "application/json")
	rec := &syncRecorder{rec: httptest.NewRecorder()}
	finished := make(chan struct{})
	go func() {
		h.ServeHTTP(rec, req)
		close(finished)
	}()

	deadline := time.Now().Add(5 * time.Second)
	for !strings.Contains(rec.body(), "一半") {
		if time.Now().After(deadline) {
			t.Fatal("no delta streamed")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if rec := call(h, "POST", "/api/tabs/1/ai/chat", `{"message":{"text":"again","content":"again"}}`); rec.Code != 409 {
		t.Fatalf("second chat while answering: %d", rec.Code)
	}
	if rec := call(h, "DELETE", "/api/tabs/1/ai/messages", ""); rec.Code != 409 {
		t.Fatalf("clear while answering: %d", rec.Code)
	}

	cancel()
	<-finished
	stored := storedMessages(t, h)
	if len(stored) != 2 || stored[0].Content != "q" || !strings.HasPrefix(stored[1].Content, "一半") || len(stored[1].ToolCalls) != 0 {
		t.Fatalf("stored = %+v", stored)
	}
}

func TestRepairToolCalls(t *testing.T) {
	call := func(id string) ai.ToolCall { return ai.ToolCall{ID: id, Type: "function"} }
	in := []ai.Message{
		{Role: "tool", ToolCallID: "x", Content: "orphan"},
		{Role: "user", Content: "u"},
		{Role: "assistant", ToolCalls: []ai.ToolCall{call("a"), call("b")}},
		{Role: "tool", ToolCallID: "b", Content: "rb"},
		{Role: "tool", ToolCallID: "b", Content: "duplicate"},
		{Role: "tool", ToolCallID: "z", Content: "unknown"},
		{Role: "user", Content: "u2"},
	}
	var got []string
	for _, m := range repairToolCalls(in) {
		got = append(got, m.Role+":"+m.ToolCallID+":"+m.Content)
	}
	want := "user::u|assistant::|tool:b:rb|tool:a:" + interruptedResult + "|user::u2"
	if strings.Join(got, "|") != want {
		t.Fatalf("repaired = %v", got)
	}
}

func TestTrimHistoryDropsWholeTurns(t *testing.T) {
	big := strings.Repeat("x", maxHistoryChars/2)
	in := []ai.Message{
		{Role: "user", Content: big},
		{Role: "assistant", ToolCalls: []ai.ToolCall{{ID: "a"}}},
		{Role: "tool", ToolCallID: "a", Content: big},
		{Role: "user", Content: "recent"},
		{Role: "assistant", Content: "answer"},
	}
	out := trimHistory(in)
	if len(out) != 2 || out[0].Content != "recent" {
		t.Fatalf("trimmed = %+v", out)
	}
	// The current turn alone is never dropped.
	if out := trimHistory([]ai.Message{{Role: "user", Content: big + big + big}}); len(out) != 1 {
		t.Fatal("current turn dropped")
	}
}

func TestChatToolsAreValidJSON(t *testing.T) {
	for _, tool := range chatTools {
		var schema map[string]any
		if err := json.Unmarshal(tool.Function.Parameters, &schema); err != nil || schema["type"] != "object" {
			t.Errorf("%s: %v %v", tool.Function.Name, err, schema)
		}
	}
}
