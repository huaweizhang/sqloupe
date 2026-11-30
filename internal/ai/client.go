// Package ai is a thin client for an OpenAI-compatible chat completions API,
// such as DeepSeek's own API or a gateway in front of several models.
//
// It only issues requests and parses responses: streaming deltas, tool calls
// assembled from their fragments, usage and errors. Prompts and the tool loop
// belong to the caller.
package ai

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"time"
)

// Defaults for a new installation: DeepSeek's public API.
const (
	DefaultEndpoint = "https://api.deepseek.com"
	DefaultModel    = "deepseek-flash"
)

// DeepSeekExtraBody turns off DeepSeek's hidden thinking, which otherwise runs
// before every visible answer and costs far more time and tokens than writing
// SQL needs. Both switches are documented by DeepSeek; gateways honour them
// unevenly, so both are sent.
const DeepSeekExtraBody = `{"thinking":{"type":"disabled"},"reasoning_effort":"none"}`

// DefaultExtraBody is what an empty extra-body setting means for model:
// DeepSeekExtraBody for DeepSeek models, nothing extra for any other, since
// those fields mean something else to other models or are rejected outright.
func DefaultExtraBody(model string) string {
	if model == "" {
		model = DefaultModel
	}
	if strings.Contains(strings.ToLower(model), "deepseek") {
		return DeepSeekExtraBody
	}
	return "{}"
}

// ErrNotConfigured is returned when no API key is set.
var ErrNotConfigured = errors.New("AI is not configured")

// ErrBadExtraBody is returned for an extra-body setting that is not a JSON object.
var ErrBadExtraBody = errors.New("extra parameters must be a JSON object")

// ErrEmptyResponse is returned when the gateway answers with nothing.
var ErrEmptyResponse = errors.New("the model API returned an empty response")

// BadResponseError is a gateway answer that is neither SSE nor JSON.
type BadResponseError struct{ Body string }

func (e *BadResponseError) Error() string {
	return fmt.Sprintf("cannot parse the model API response: %.200s", e.Body)
}

type Config struct {
	Endpoint string
	APIKey   string
	Model    string
	// ExtraBody is a JSON object merged into every request body; fields the
	// client sets itself (model, messages, stream, tools, ...) override it.
	// "" means DefaultExtraBody(Model); "{}" sends nothing extra.
	ExtraBody string
}

type Client struct {
	cfg   Config
	extra map[string]any
	http  *http.Client
}

func New(cfg Config) (*Client, error) {
	if strings.TrimSpace(cfg.APIKey) == "" {
		return nil, ErrNotConfigured
	}
	extra, err := ParseExtraBody(cfg.ExtraBody, cfg.Model)
	if err != nil {
		return nil, err
	}
	cfg.Endpoint = strings.TrimRight(strings.TrimSpace(cfg.Endpoint), "/")
	if cfg.Endpoint == "" {
		cfg.Endpoint = DefaultEndpoint
	}
	if cfg.Model == "" {
		cfg.Model = DefaultModel
	}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	// No overall timeout: a streamed answer may take minutes. The caller's
	// context ends it; only a gateway that never starts answering is cut off.
	transport.ResponseHeaderTimeout = 2 * time.Minute
	return &Client{cfg: cfg, extra: extra, http: &http.Client{Transport: transport}}, nil
}

func (c *Client) Model() string { return c.cfg.Model }

// ParseExtraBody validates the extra-body setting for model ("" = the
// model's default).
func ParseExtraBody(raw, model string) (map[string]any, error) {
	if strings.TrimSpace(raw) == "" {
		raw = DefaultExtraBody(model)
	}
	var m map[string]any
	if err := json.Unmarshal([]byte(raw), &m); err != nil || m == nil {
		return nil, ErrBadExtraBody
	}
	return m, nil
}

// Message is one chat message in the OpenAI wire format.
type Message struct {
	Role    string `json:"role"` // system | user | assistant | tool
	Content string `json:"content"`
	// ReasoningContent is DeepSeek's thinking text. When thinking is on it
	// must be sent back with assistant messages inside a tool loop.
	ReasoningContent string     `json:"reasoning_content,omitempty"`
	ToolCalls        []ToolCall `json:"tool_calls,omitempty"`
	ToolCallID       string     `json:"tool_call_id,omitempty"`
}

// MarshalJSON sends an assistant message that only calls tools with null
// content, the form every OpenAI-compatible server accepts.
func (m Message) MarshalJSON() ([]byte, error) {
	type plain Message
	if m.Role == "assistant" && m.Content == "" && len(m.ToolCalls) > 0 {
		return json.Marshal(struct {
			plain
			Content *string `json:"content"`
		}{plain: plain(m)})
	}
	return json.Marshal(plain(m))
}

type ToolCall struct {
	ID       string       `json:"id"`
	Type     string       `json:"type"` // function
	Function FunctionCall `json:"function"`
}

type FunctionCall struct {
	Name string `json:"name"`
	// Arguments is a JSON object as text; it may be invalid and must be
	// validated by whoever runs the tool.
	Arguments string `json:"arguments"`
}

type Tool struct {
	Type     string   `json:"type"` // function
	Function Function `json:"function"`
}

type Function struct {
	Name        string          `json:"name"`
	Description string          `json:"description"`
	Parameters  json.RawMessage `json:"parameters"`
}

type Request struct {
	Messages  []Message
	Tools     []Tool
	MaxTokens int
}

type Usage struct {
	PromptTokens     int `json:"prompt_tokens"`
	CompletionTokens int `json:"completion_tokens"`
	TotalTokens      int `json:"total_tokens"`
	// The part of the prompt served from the gateway's cache, which costs
	// less: DeepSeek reports it as prompt_cache_hit_tokens, OpenAI in
	// prompt_tokens_details.
	PromptCacheHitTokens int                  `json:"prompt_cache_hit_tokens,omitempty"`
	PromptTokensDetails  *PromptTokensDetails `json:"prompt_tokens_details,omitempty"`
}

type PromptTokensDetails struct {
	CachedTokens int `json:"cached_tokens"`
}

// Reply is the assistant message a request produced.
type Reply struct {
	Message      Message `json:"message"`
	FinishReason string  `json:"finishReason"`
	Model        string  `json:"model"`
	Usage        *Usage  `json:"usage,omitempty"`
}

// Delta is a piece of a reply as it streams in.
type Delta struct {
	Text      string `json:"text,omitempty"`
	Reasoning string `json:"reasoning,omitempty"`
	// Tool is set while a tool call's arguments arrive.
	Tool *ToolDelta `json:"tool,omitempty"`
}

type ToolDelta struct {
	Index     int    `json:"index"`
	Name      string `json:"name,omitempty"`
	Arguments string `json:"arguments,omitempty"`
}

// APIError is a non-2xx answer from the gateway, or an error it streamed.
type APIError struct {
	Status  int
	Message string
	Type    string
}

func (e *APIError) Error() string {
	if e.Status == 0 {
		return "model API error: " + e.Message
	}
	return fmt.Sprintf("model API returned %d: %s", e.Status, e.Message)
}

// Models lists the model ids the gateway offers.
func (c *Client) Models(ctx context.Context) ([]string, error) {
	req, err := c.newRequest(ctx, http.MethodGet, "/v1/models", nil)
	if err != nil {
		return nil, err
	}
	res, err := c.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	body, err := io.ReadAll(io.LimitReader(res.Body, 8<<20))
	if err != nil {
		return nil, err
	}
	if res.StatusCode/100 != 2 {
		return nil, apiError(res.StatusCode, body)
	}
	var list struct {
		Data []struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	if err := json.Unmarshal(body, &list); err != nil {
		return nil, &BadResponseError{Body: string(body)}
	}
	ids := make([]string, 0, len(list.Data))
	for _, m := range list.Data {
		ids = append(ids, m.ID)
	}
	slices.Sort(ids)
	return ids, nil
}

// Stream sends a chat request with stream: true and calls onDelta for each
// piece of the answer as it arrives. A gateway that ignores stream and answers
// with one JSON body is handled too.
func (c *Client) Stream(ctx context.Context, r Request, onDelta func(Delta)) (Reply, error) {
	body := make(map[string]any, len(c.extra)+6)
	for k, v := range c.extra {
		body[k] = v
	}
	body["model"] = c.cfg.Model
	body["messages"] = r.Messages
	body["stream"] = true
	body["stream_options"] = map[string]any{"include_usage": true}
	if len(r.Tools) > 0 {
		body["tools"] = r.Tools
	} else {
		delete(body, "tools")
	}
	if r.MaxTokens > 0 {
		body["max_tokens"] = r.MaxTokens
	}
	raw, err := json.Marshal(body)
	if err != nil {
		return Reply{}, err
	}

	req, err := c.newRequest(ctx, http.MethodPost, "/v1/chat/completions", raw)
	if err != nil {
		return Reply{}, err
	}
	res, err := c.http.Do(req)
	if err != nil {
		return Reply{}, err
	}
	defer res.Body.Close()
	if res.StatusCode/100 != 2 {
		b, _ := io.ReadAll(io.LimitReader(res.Body, 64<<10))
		return Reply{}, apiError(res.StatusCode, b)
	}

	acc := newAccumulator(onDelta)
	if err := acc.read(res.Body); err != nil {
		return Reply{}, err
	}
	reply := acc.reply()
	if reply.Model == "" {
		reply.Model = c.cfg.Model
	}
	return reply, nil
}

func (c *Client) newRequest(ctx context.Context, method, path string, body []byte) (*http.Request, error) {
	var rd io.Reader
	if body != nil {
		rd = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.cfg.Endpoint+path, rd)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+c.cfg.APIKey)
	req.Header.Set("Accept", "text/event-stream, application/json")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("X-Request-ID", "SQLOUPE:"+requestID())
	return req, nil
}

func requestID() string {
	b := make([]byte, 12)
	rand.Read(b)
	return hex.EncodeToString(b)
}

func apiError(status int, body []byte) *APIError {
	var parsed struct {
		Error struct {
			Message string `json:"message"`
			Type    string `json:"type"`
		} `json:"error"`
	}
	if json.Unmarshal(body, &parsed) == nil && parsed.Error.Message != "" {
		return &APIError{Status: status, Message: parsed.Error.Message, Type: parsed.Error.Type}
	}
	msg := strings.TrimSpace(string(body))
	if msg == "" {
		msg = http.StatusText(status)
	}
	if len(msg) > 500 {
		msg = msg[:500] + "…"
	}
	return &APIError{Status: status, Message: msg}
}

// chunk is one streamed event, or a whole non-streamed response (which has
// message where a chunk has delta).
type chunk struct {
	Model   string `json:"model"`
	Choices []struct {
		Delta        *wireDelta `json:"delta"`
		Message      *wireDelta `json:"message"`
		FinishReason string     `json:"finish_reason"`
	} `json:"choices"`
	Usage *Usage `json:"usage"`
	Error *struct {
		Message string `json:"message"`
		Type    string `json:"type"`
	} `json:"error"`
}

type wireDelta struct {
	Content          string `json:"content"`
	ReasoningContent string `json:"reasoning_content"`
	ToolCalls        []struct {
		Index    *int   `json:"index"`
		ID       string `json:"id"`
		Type     string `json:"type"`
		Function struct {
			Name      string `json:"name"`
			Arguments string `json:"arguments"`
		} `json:"function"`
	} `json:"tool_calls"`
}

type accumulator struct {
	onDelta   func(Delta)
	events    int
	content   strings.Builder
	reasoning strings.Builder
	calls     []ToolCall
	finish    string
	model     string
	usage     *Usage
	// raw keeps the body while no SSE event has been seen, in case the
	// gateway ignored stream: true and sent one JSON document.
	raw bytes.Buffer
}

func newAccumulator(onDelta func(Delta)) *accumulator {
	if onDelta == nil {
		onDelta = func(Delta) {}
	}
	return &accumulator{onDelta: onDelta}
}

const maxRawBody = 16 << 20

func (a *accumulator) read(body io.Reader) error {
	// A Reader, not a Scanner: a single line (a non-streamed body, or a big
	// tool call) can be longer than any fixed line limit.
	br := bufio.NewReaderSize(body, 64<<10)
	for {
		line, err := br.ReadString('\n')
		if line != "" {
			if done, perr := a.line(line); perr != nil {
				return perr
			} else if done {
				return nil
			}
		}
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return err
		}
	}
	if a.events == 0 {
		return a.whole()
	}
	return nil
}

// line handles one line of the body; done reports the [DONE] marker.
func (a *accumulator) line(line string) (done bool, err error) {
	trimmed := strings.TrimRight(line, "\r\n")
	data, ok := strings.CutPrefix(trimmed, "data:")
	if !ok {
		if a.events == 0 && a.raw.Len() < maxRawBody {
			a.raw.WriteString(line)
		}
		return false, nil
	}
	a.events++
	data = strings.TrimSpace(data)
	if data == "[DONE]" {
		return true, nil
	}
	var ch chunk
	if json.Unmarshal([]byte(data), &ch) != nil {
		return false, nil // a malformed event is skipped, as accio does
	}
	return false, a.apply(ch, true)
}

// whole parses a body that held no SSE events as a single JSON response.
func (a *accumulator) whole() error {
	text := bytes.TrimSpace(a.raw.Bytes())
	if len(text) == 0 {
		return ErrEmptyResponse
	}
	var ch chunk
	if err := json.Unmarshal(text, &ch); err != nil {
		return &BadResponseError{Body: string(text)}
	}
	return a.apply(ch, false)
}

func (a *accumulator) apply(ch chunk, streamed bool) error {
	if ch.Error != nil && ch.Error.Message != "" {
		return &APIError{Message: ch.Error.Message, Type: ch.Error.Type}
	}
	if ch.Model != "" {
		a.model = ch.Model
	}
	if ch.Usage != nil {
		a.usage = ch.Usage
	}
	if len(ch.Choices) == 0 {
		return nil // e.g. the final usage-only chunk
	}
	choice := ch.Choices[0]
	if choice.FinishReason != "" {
		a.finish = choice.FinishReason
	}
	d := choice.Delta
	if d == nil {
		d = choice.Message
	}
	if d == nil {
		return nil
	}
	if d.ReasoningContent != "" {
		a.reasoning.WriteString(d.ReasoningContent)
		a.onDelta(Delta{Reasoning: d.ReasoningContent})
	}
	if d.Content != "" {
		a.content.WriteString(d.Content)
		a.onDelta(Delta{Text: d.Content})
	}
	for i, tc := range d.ToolCalls {
		index := i
		if tc.Index != nil {
			index = *tc.Index
		} else if streamed && len(d.ToolCalls) == 1 && len(a.calls) > 0 && tc.ID == "" {
			// No index and no id: a continuation of the last call.
			index = len(a.calls) - 1
		} else if streamed {
			index = len(a.calls)
		}
		for len(a.calls) <= index {
			a.calls = append(a.calls, ToolCall{Type: "function"})
		}
		call := &a.calls[index]
		if tc.ID != "" {
			call.ID = tc.ID
		}
		if tc.Function.Name != "" {
			call.Function.Name += tc.Function.Name
		}
		call.Function.Arguments += tc.Function.Arguments
		a.onDelta(Delta{Tool: &ToolDelta{Index: index, Name: tc.Function.Name, Arguments: tc.Function.Arguments}})
	}
	return nil
}

func (a *accumulator) reply() Reply {
	calls := make([]ToolCall, 0, len(a.calls))
	for i, c := range a.calls {
		if c.Function.Name == "" {
			continue // a fragment that never named its tool
		}
		if c.ID == "" {
			c.ID = fmt.Sprintf("call_%d_%s", i, requestID()[:8])
		}
		calls = append(calls, c)
	}
	return Reply{
		Message: Message{
			Role:             "assistant",
			Content:          a.content.String(),
			ReasoningContent: a.reasoning.String(),
			ToolCalls:        calls,
		},
		FinishReason: a.finish,
		Model:        a.model,
		Usage:        a.usage,
	}
}
