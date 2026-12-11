package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"sqloupe/internal/ai"
	"sqloupe/internal/lang"
	"sqloupe/internal/store"
)

func (s *Server) getAIConfig(w http.ResponseWriter, r *http.Request) {
	cfg, err := s.store.GetAIConfig(r.Context())
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, cfg)
}

func (s *Server) putAIConfig(w http.ResponseWriter, r *http.Request) {
	var in store.AIConfigInput
	if err := decode(w, r, &in); err != nil {
		s.fail(w, r, err)
		return
	}
	cfg, err := s.store.PutAIConfig(r.Context(), in)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, cfg)
}

// aiModels lists the gateway's models with the submitted, unsaved settings;
// a nil key means the stored one.
func (s *Server) aiModels(w http.ResponseWriter, r *http.Request) {
	var in store.AIConfigInput
	if err := decode(w, r, &in); err != nil {
		s.fail(w, r, err)
		return
	}
	if err := in.Validate(); err != nil {
		s.fail(w, r, err)
		return
	}
	key := ""
	if in.APIKey != nil {
		key = *in.APIKey
	} else {
		var err error
		if key, err = s.store.AIKey(r.Context()); err != nil {
			s.fail(w, r, err)
			return
		}
	}
	client, err := ai.New(ai.Config{Endpoint: in.Endpoint, APIKey: key, Model: in.Model, ExtraBody: in.ExtraBody})
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{"error": aiErrorMessage(r.Context(), err)})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	models, err := client.Models(ctx)
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{"error": aiErrorMessage(r.Context(), err)})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"models": models})
}

func (s *Server) listAIMessages(w http.ResponseWriter, r *http.Request) {
	id, err := pathID(r)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	msgs, err := s.store.AIMessages(r.Context(), id)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, msgs)
}

func (s *Server) clearAIMessages(w http.ResponseWriter, r *http.Request) {
	id, err := pathID(r)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	if _, loaded := s.aiBusy.Load(id); loaded {
		writeError(w, http.StatusConflict, lang.Pick(r.Context(), "AI 还在回答，先停止再清空", "The AI is still answering: stop it before clearing"))
		return
	}
	if err := s.store.ClearAIMessages(r.Context(), id); err != nil {
		s.fail(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

type chatRequest struct {
	// Message is a new user message: Text as typed, Content with the editor
	// and error context the client adds for the model.
	Message *struct {
		Text    string `json:"text"`
		Content string `json:"content"`
	} `json:"message"`
	// ToolResults answer the tool calls of the previous reply.
	ToolResults []struct {
		ID      string `json:"id"`
		Content string `json:"content"`
	} `json:"toolResults"`
	// Context describes the database (dialect, selected schema, tables); it
	// goes into the system prompt.
	Context string `json:"context"`
	// Knowledge is the connection's knowledge base, as the client lays it out.
	Knowledge string `json:"knowledge"`
	// Connections lists the saved connections, for cross-database scripts;
	// empty when there is only the tab's own.
	Connections string `json:"connections"`
}

// chatEvent is one server-sent event of a chat reply.
type chatEvent struct {
	Type string `json:"type"` // delta | done | error
	ai.Delta
	ToolCalls    []ai.ToolCall `json:"toolCalls,omitempty"`
	FinishReason string        `json:"finishReason,omitempty"`
	Usage        *ai.Usage     `json:"usage,omitempty"`
	Message      string        `json:"message,omitempty"`
}

// aiChat sends the tab's chat plus the new message (or tool results) to the
// model and streams the reply as server-sent events. The tools run in the
// browser, which holds the editor and the catalog; when the reply calls
// them, the client runs them and posts their results here.
func (s *Server) aiChat(w http.ResponseWriter, r *http.Request) {
	tabID, err := pathID(r)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	var req chatRequest
	if err := decode(w, r, &req); err != nil {
		s.fail(w, r, err)
		return
	}
	if (req.Message == nil || strings.TrimSpace(req.Message.Content) == "") && len(req.ToolResults) == 0 {
		s.fail(w, r, badRequest{errors.New("nothing to send")})
		return
	}
	ctx := r.Context()
	if _, err := s.store.GetTab(ctx, tabID); err != nil {
		s.fail(w, r, err)
		return
	}
	if _, busy := s.aiBusy.LoadOrStore(tabID, struct{}{}); busy {
		writeError(w, http.StatusConflict, lang.Pick(ctx, "AI 还在回答上一条消息", "The AI is still answering the previous message"))
		return
	}
	defer s.aiBusy.Delete(tabID)

	client, err := s.aiClient(ctx)
	if err != nil {
		if errors.Is(err, ai.ErrNotConfigured) {
			writeError(w, http.StatusBadRequest, lang.Pick(ctx, "还没有配置 AI：请在设置里填写 API Key", "AI is not set up: add an API key in Settings"))
			return
		}
		s.fail(w, r, err)
		return
	}

	// Read the history, then let go of the database: the single SQLite
	// connection must not be held while the model answers.
	stored, err := s.store.AIMessages(ctx, tabID)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	history := toModelMessages(stored)

	// Tool results are facts (the editor was already changed), so they are
	// kept even if the model then fails. Only answers to open calls count.
	open := openToolCalls(history)
	var results []store.AIMessage
	for _, tr := range req.ToolResults {
		if !open[tr.ID] {
			continue
		}
		delete(open, tr.ID)
		results = append(results, store.AIMessage{Role: "tool", ToolCallID: tr.ID, Content: tr.Content})
		history = append(history, ai.Message{Role: "tool", ToolCallID: tr.ID, Content: tr.Content})
	}
	if req.Message == nil && len(results) == 0 {
		writeError(w, http.StatusConflict, lang.Pick(ctx, "没有等待结果的工具调用", "No tool call is waiting for a result"))
		return
	}
	if err := s.store.AddAIMessages(ctx, tabID, results...); err != nil {
		s.fail(w, r, err)
		return
	}

	var user *store.AIMessage
	if req.Message != nil {
		text := req.Message.Text
		user = &store.AIMessage{Role: "user", Content: req.Message.Content, Display: &text}
		history = append(history, ai.Message{Role: "user", Content: req.Message.Content})
	}

	messages := append([]ai.Message{{Role: "system", Content: systemPrompt(req.Context, req.Knowledge, req.Connections, lang.Of(ctx))}}, trimHistory(repairToolCalls(history))...)

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)
	flusher, _ := w.(http.Flusher)
	send := func(ev chatEvent) {
		raw, _ := json.Marshal(ev)
		fmt.Fprintf(w, "data: %s\n\n", raw)
		if flusher != nil {
			flusher.Flush()
		}
	}

	started := time.Now()
	var partial strings.Builder
	reply, err := client.Stream(ctx, ai.Request{Messages: messages, Tools: chatTools, MaxTokens: 8192}, func(d ai.Delta) {
		partial.WriteString(d.Text)
		send(chatEvent{Type: "delta", Delta: d})
	})
	elapsed := time.Since(started).Milliseconds()
	// Whatever happens, what is kept must be saved even though the client
	// may be gone.
	saveCtx := context.WithoutCancel(ctx)
	keep := func(msgs ...store.AIMessage) {
		if user != nil {
			msgs = append([]store.AIMessage{*user}, msgs...)
		}
		if err := s.store.AddAIMessages(saveCtx, tabID, msgs...); err != nil {
			s.log.Error("save AI chat", "tab", tabID, "err", err)
		}
	}

	switch {
	case err == nil:
		calls, _ := json.Marshal(reply.Message.ToolCalls)
		if len(reply.Message.ToolCalls) == 0 {
			calls = nil
		}
		keep(store.AIMessage{Role: "assistant", Content: reply.Message.Content, Reasoning: reply.Message.ReasoningContent, ToolCalls: calls})
		s.log.Info("ai chat", "tab", tabID, "model", reply.Model, "elapsed_ms", elapsed,
			"finish", reply.FinishReason, "tool_calls", len(reply.Message.ToolCalls), "usage", reply.Usage)
		send(chatEvent{Type: "done", ToolCalls: reply.Message.ToolCalls, FinishReason: reply.FinishReason, Usage: reply.Usage})
	case ctx.Err() != nil:
		// Stopped by the user: keep the question and what was said so far,
		// but no half-received tool calls.
		if partial.Len() > 0 {
			keep(store.AIMessage{Role: "assistant", Content: partial.String() + lang.Pick(ctx, "\n\n（已停止）", "\n\n(stopped)")})
		} else {
			keep()
		}
		s.log.Info("ai chat stopped", "tab", tabID, "elapsed_ms", elapsed)
	default:
		s.log.Error("ai chat failed", "tab", tabID, "elapsed_ms", elapsed, "err", err)
		send(chatEvent{Type: "error", Message: aiErrorMessage(ctx, err)})
	}
}

func (s *Server) aiClient(ctx context.Context) (*ai.Client, error) {
	cfg, err := s.store.GetAIConfig(ctx)
	if err != nil {
		return nil, err
	}
	key, err := s.store.AIKey(ctx)
	if err != nil {
		return nil, err
	}
	return ai.New(ai.Config{Endpoint: cfg.Endpoint, APIKey: key, Model: cfg.Model, ExtraBody: cfg.ExtraBody})
}

// aiErrorMessage says what went wrong with the model API, in ctx's language.
func aiErrorMessage(ctx context.Context, err error) string {
	var apiErr *ai.APIError
	var bad *ai.BadResponseError
	switch {
	case errors.Is(err, ai.ErrNotConfigured):
		return lang.Pick(ctx, "没有填写 API Key", "No API key is set")
	case errors.Is(err, ai.ErrBadExtraBody):
		return lang.Pick(ctx, "额外参数必须是一个 JSON 对象", "Extra parameters must be a JSON object")
	case errors.As(err, &apiErr) && apiErr.Status == 0:
		return lang.Pick(ctx, "模型服务出错：", "The model API reported an error: ") + apiErr.Message
	case errors.As(err, &apiErr):
		return fmt.Sprintf(lang.Pick(ctx, "模型服务返回 %d：%s", "The model API returned %d: %s"), apiErr.Status, apiErr.Message)
	case errors.Is(err, ai.ErrEmptyResponse):
		return lang.Pick(ctx, "模型服务返回了空响应", "The model API returned an empty response")
	case errors.As(err, &bad):
		return fmt.Sprintf(lang.Pick(ctx, "模型服务的响应无法解析：%.200s", "Cannot parse the model API response: %.200s"), bad.Body)
	case errors.Is(err, context.DeadlineExceeded):
		return lang.Pick(ctx, "模型服务响应超时", "The model API timed out")
	default:
		return lang.Pick(ctx, "无法访问模型服务：", "Cannot reach the model API: ") + err.Error()
	}
}

func toModelMessages(stored []store.AIMessage) []ai.Message {
	msgs := make([]ai.Message, 0, len(stored))
	for _, m := range stored {
		msg := ai.Message{Role: m.Role, Content: m.Content, ReasoningContent: m.Reasoning, ToolCallID: m.ToolCallID}
		if len(m.ToolCalls) > 0 {
			json.Unmarshal(m.ToolCalls, &msg.ToolCalls)
		}
		msgs = append(msgs, msg)
	}
	return msgs
}

// openToolCalls returns the ids of the last reply's tool calls that have no
// result yet.
func openToolCalls(msgs []ai.Message) map[string]bool {
	open := map[string]bool{}
	for i := len(msgs) - 1; i >= 0; i-- {
		m := msgs[i]
		if m.Role == "tool" {
			continue
		}
		if m.Role == "assistant" {
			for _, c := range m.ToolCalls {
				open[c.ID] = true
			}
			for _, t := range msgs[i+1:] {
				delete(open, t.ToolCallID)
			}
		}
		break
	}
	return open
}

const interruptedResult = "未执行：对话在工具运行前中断了。"

// repairToolCalls makes the history valid for the API: every tool call is
// followed by its result (a placeholder when the client never sent one, e.g.
// because the page was closed), and results that answer no call are dropped.
func repairToolCalls(msgs []ai.Message) []ai.Message {
	out := make([]ai.Message, 0, len(msgs))
	for i := 0; i < len(msgs); {
		m := msgs[i]
		i++
		if m.Role == "tool" {
			continue // orphan: its call is not directly before it
		}
		out = append(out, m)
		if m.Role != "assistant" || len(m.ToolCalls) == 0 {
			continue
		}
		answered := map[string]bool{}
		for ; i < len(msgs) && msgs[i].Role == "tool"; i++ {
			t := msgs[i]
			if answered[t.ToolCallID] || !hasCall(m.ToolCalls, t.ToolCallID) {
				continue
			}
			answered[t.ToolCallID] = true
			out = append(out, t)
		}
		for _, c := range m.ToolCalls {
			if !answered[c.ID] {
				out = append(out, ai.Message{Role: "tool", ToolCallID: c.ID, Content: interruptedResult})
			}
		}
	}
	return out
}

func hasCall(calls []ai.ToolCall, id string) bool {
	for _, c := range calls {
		if c.ID == id {
			return true
		}
	}
	return false
}

// maxHistoryChars bounds what is resent each turn; older turns are dropped
// whole, from a user message on, so tool calls stay with their results.
const maxHistoryChars = 300_000

func trimHistory(msgs []ai.Message) []ai.Message {
	size := 0
	for _, m := range msgs {
		size += messageSize(m)
	}
	start := 0
	for size > maxHistoryChars {
		next := -1
		for j := start + 1; j < len(msgs); j++ {
			if msgs[j].Role == "user" {
				next = j
				break
			}
		}
		if next < 0 {
			break // only the current turn is left
		}
		for _, m := range msgs[start:next] {
			size -= messageSize(m)
		}
		start = next
	}
	return msgs[start:]
}

func messageSize(m ai.Message) int {
	n := len(m.Content) + len(m.ReasoningContent)
	for _, c := range m.ToolCalls {
		n += len(c.Function.Arguments)
	}
	return n
}
