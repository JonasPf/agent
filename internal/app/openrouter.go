package app

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const openRouterBase = "https://openrouter.ai/api/v1"

// ModelInfo is what a model is chosen by: what it costs, how much it holds, what
// it accepts, and how capable it measured.
type ModelInfo struct {
	ID                  string   `json:"id"`
	Name                string   `json:"name"`
	Description         string   `json:"description,omitempty"`
	Created             int64    `json:"created,omitempty"`
	ContextLength       int      `json:"context_length"`
	MaxCompletionTokens int      `json:"max_completion_tokens,omitempty"`
	InputModalities     []string `json:"input_modalities,omitempty"`
	// Prices are dollars per token, as the gateway reports them.
	PromptPrice    float64 `json:"prompt_price"`
	CompPrice      float64 `json:"completion_price"`
	CacheReadPrice float64 `json:"cache_read_price,omitempty"`
	Reasoning      bool    `json:"reasoning"`
	// The indices are Artificial Analysis's, passed through by the gateway. They
	// are pointers because a model nobody measured has no score, and zero is a
	// score: it would rank the unmeasured as the least capable.
	IntelligenceIndex *float64 `json:"intelligence_index,omitempty"`
	CodingIndex       *float64 `json:"coding_index,omitempty"`
	AgenticIndex      *float64 `json:"agentic_index,omitempty"`
}

type KeyInfo struct {
	Label     string   `json:"label"`
	Usage     float64  `json:"usage"`
	Limit     *float64 `json:"limit"`
	Remaining *float64 `json:"remaining"`
}

type OpenRouter struct {
	key    string
	base   string // openRouterBase unless a test points it elsewhere
	client *http.Client
	// retryBase is the first wait between attempts; a test sets it to zero.
	retryBase time.Duration

	mu      sync.Mutex
	models  []ModelInfo
	fetched time.Time
	// catalog is every model the gateway lists, of every kind, for
	// call_model; models above is the ones a conversation can run on.
	catalog   []CatalogModel
	catalogAt time.Time
	keyInfo   *KeyInfo
	keyAt     time.Time
	// keyAsked is when a background fetch of the key was last started, so a
	// gateway that is down is asked once a minute rather than on every status.
	keyAsked time.Time
}

func NewOpenRouter(key string) *OpenRouter {
	return &OpenRouter{key: key, base: openRouterBase, retryBase: 2 * time.Second,
		client: &http.Client{Timeout: 10 * time.Minute}}
}

const (
	// A model call fails for two different reasons and only one is worth trying
	// again: the upstream was briefly unreachable, or the account cannot make the
	// call at all. Three attempts covers a blip and a rate limit without turning
	// an outage into a long wait, which the scheduler's own backoff handles.
	chatAttempts = 3
	// inFlightAttempts is for credit held by calls still running, which takes
	// as long as they do: with the doubling wait, about a minute.
	inFlightAttempts = 6
	// chatBudget bounds the whole call, retries included, so a job on a twenty
	// minute cadence cannot be held by one turn for an hour.
	chatBudget = 15 * time.Minute
)

// statusError is a non-200 the caller may want to classify. PermanentError is
// the subset that must never be retried.
type statusError struct {
	code       int
	msg        string
	retryAfter time.Duration
	// inFlight says the balance is reserved by calls still running, the one 402
	// that passes without the operator doing anything.
	inFlight bool
}

func (e *statusError) Error() string { return e.msg }

// retryableChat reports whether trying the same request again could succeed.
// Anything unrecognised is treated as worth one more attempt: a network that
// broke mid-handshake reports itself in too many ways to enumerate, and the
// attempt is cheap next to a reminder that never arrives.
func retryableChat(err error) bool {
	var perm *PermanentError
	if errors.As(err, &perm) {
		return false
	}
	var st *statusError
	if errors.As(err, &st) {
		return st.inFlight || st.code == 408 || st.code == 409 || st.code == 425 ||
			st.code == 429 || st.code >= 500
	}
	return !errors.Is(err, context.Canceled)
}

// Chat calls the model, retrying a failure that could plausibly go away. It
// stops retrying the moment the answer starts arriving: the deltas are already
// on the operator's screen, and a second attempt would say the first half
// twice.
func (o *OpenRouter) Chat(ctx context.Context, req ChatRequest, onDelta func(string)) (*ChatResult, error) {
	ctx, cancel := context.WithTimeout(ctx, chatBudget)
	defer cancel()

	var last error
	attempts := chatAttempts
	for attempt := 1; attempt <= attempts; attempt++ {
		if attempt > 1 {
			if err := o.waitBeforeRetry(ctx, attempt, last); err != nil {
				return nil, last
			}
		}
		res, started, err := o.chatOnce(ctx, req, onDelta)
		if err == nil {
			return res, nil
		}
		last = err
		var st *statusError
		if errors.As(err, &st) && st.inFlight {
			attempts = inFlightAttempts
		}
		if started || ctx.Err() != nil || !retryableChat(err) {
			return nil, err
		}
	}
	return nil, fmt.Errorf("after %d attempts: %w", attempts, last)
}

// waitBeforeRetry sleeps between attempts, honouring a Retry-After the upstream
// asked for and otherwise doubling.
func (o *OpenRouter) waitBeforeRetry(ctx context.Context, attempt int, last error) error {
	wait := o.retryBase * time.Duration(1<<(attempt-2))
	var st *statusError
	if errors.As(last, &st) && st.retryAfter > 0 {
		wait = st.retryAfter
	}
	if wait <= 0 {
		return ctx.Err()
	}
	t := time.NewTimer(wait)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}

func (o *OpenRouter) do(ctx context.Context, method, path string, body any) (*http.Response, error) {
	return o.doURL(ctx, method, o.base+path, body)
}

// doURL is do for an address outside the versioned API: the decision endpoint
// is the gateway's alpha, beside it rather than under it.
func (o *OpenRouter) doURL(ctx context.Context, method, url string, body any) (*http.Response, error) {
	var r io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		r = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, url, r)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+o.key)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("HTTP-Referer", "https://github.com/local/agent")
	req.Header.Set("X-Title", "agent")
	return o.client.Do(req)
}

// Models returns tool-calling models, cached and refreshed daily.
func (o *OpenRouter) Models(ctx context.Context) ([]ModelInfo, error) {
	o.mu.Lock()
	if time.Since(o.fetched) < 24*time.Hour && len(o.models) > 0 {
		m := o.models
		o.mu.Unlock()
		return m, nil
	}
	o.mu.Unlock()

	resp, err := o.do(ctx, "GET", "/models", nil)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	var payload struct {
		Data []struct {
			ID                  string   `json:"id"`
			Name                string   `json:"name"`
			Description         string   `json:"description"`
			Created             int64    `json:"created"`
			ContextLength       int      `json:"context_length"`
			SupportedParameters []string `json:"supported_parameters"`
			Architecture        struct {
				InputModalities []string `json:"input_modalities"`
			} `json:"architecture"`
			TopProvider struct {
				MaxCompletionTokens int `json:"max_completion_tokens"`
			} `json:"top_provider"`
			Pricing struct {
				Prompt         string `json:"prompt"`
				Completion     string `json:"completion"`
				InputCacheRead string `json:"input_cache_read"`
			} `json:"pricing"`
			Benchmarks struct {
				ArtificialAnalysis struct {
					Intelligence *float64 `json:"intelligence_index"`
					Coding       *float64 `json:"coding_index"`
					Agentic      *float64 `json:"agentic_index"`
				} `json:"artificial_analysis"`
			} `json:"benchmarks"`
		} `json:"data"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
		return nil, err
	}
	var out []ModelInfo
	for _, m := range payload.Data {
		if !contains(m.SupportedParameters, "tools") {
			continue
		}
		p, _ := strconv.ParseFloat(m.Pricing.Prompt, 64)
		c, _ := strconv.ParseFloat(m.Pricing.Completion, 64)
		cr, _ := strconv.ParseFloat(m.Pricing.InputCacheRead, 64)
		aa := m.Benchmarks.ArtificialAnalysis
		out = append(out, ModelInfo{ID: m.ID, Name: m.Name, Description: m.Description,
			Created: m.Created, ContextLength: m.ContextLength,
			MaxCompletionTokens: m.TopProvider.MaxCompletionTokens,
			InputModalities:     m.Architecture.InputModalities,
			PromptPrice:         p, CompPrice: c, CacheReadPrice: cr,
			Reasoning:         contains(m.SupportedParameters, "reasoning"),
			IntelligenceIndex: aa.Intelligence, CodingIndex: aa.Coding, AgenticIndex: aa.Agentic})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	o.mu.Lock()
	o.models, o.fetched = out, time.Now()
	o.mu.Unlock()
	return out, nil
}

// filterModels narrows a catalogue to the models matching a free-text query.
// The query is split on whitespace and every term must appear, case-folded, in
// the model's id or display name, so "claude 4.5" finds claude-sonnet-4.5 and
// "anthropic/" finds a whole provider. An empty query keeps everything, and
// the catalogue's own order is preserved either way.
func filterModels(models []ModelInfo, q string) []ModelInfo {
	terms := strings.Fields(strings.ToLower(q))
	out := make([]ModelInfo, 0, len(models))
	for _, m := range models {
		hay := strings.ToLower(m.ID + " " + m.Name)
		if matchesAll(hay, terms) {
			out = append(out, m)
		}
	}
	return out
}

func matchesAll(hay string, terms []string) bool {
	for _, t := range terms {
		if !strings.Contains(hay, t) {
			return false
		}
	}
	return true
}

// keyFetchTimeout bounds a background fetch of the key. Nothing waits on it,
// but a fetch that never ends would keep the next one from starting.
const keyFetchTimeout = 15 * time.Second

// KnownKey is the key's figures as last fetched, or nil if they never have
// been, and it never waits on the gateway: it answers /status, which is what a
// page coming back and the container's health check both ask first. When the
// figures are an hour old or missing it fetches them in the background, and
// calls fresh once they arrive so pages can read them.
func (o *OpenRouter) KnownKey(fresh func()) *KeyInfo {
	o.mu.Lock()
	k := o.keyInfo
	stale := k == nil || time.Since(o.keyAt) >= time.Hour
	ask := stale && time.Since(o.keyAsked) >= time.Minute
	if ask {
		o.keyAsked = time.Now()
	}
	o.mu.Unlock()
	if ask {
		go func() {
			ctx, cancel := context.WithTimeout(context.Background(), keyFetchTimeout)
			defer cancel()
			if _, err := o.Key(ctx); err == nil && fresh != nil {
				fresh()
			}
		}()
	}
	return k
}

func (o *OpenRouter) Key(ctx context.Context) (*KeyInfo, error) {
	o.mu.Lock()
	if time.Since(o.keyAt) < time.Hour && o.keyInfo != nil {
		k := o.keyInfo
		o.mu.Unlock()
		return k, nil
	}
	o.mu.Unlock()
	resp, err := o.do(ctx, "GET", "/key", nil)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	var payload struct {
		Data struct {
			Label    string   `json:"label"`
			Usage    float64  `json:"usage"`
			Limit    *float64 `json:"limit"`
			LimitRem *float64 `json:"limit_remaining"`
		} `json:"data"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
		return nil, err
	}
	k := &KeyInfo{Label: payload.Data.Label, Usage: payload.Data.Usage,
		Limit: payload.Data.Limit, Remaining: payload.Data.LimitRem}
	o.mu.Lock()
	o.keyInfo, o.keyAt = k, time.Now()
	o.mu.Unlock()
	return k, nil
}

type ToolSchema struct {
	Type     string       `json:"type"`
	Function ToolSchemaFn `json:"function"`
}

type ToolSchemaFn struct {
	Name        string `json:"name"`
	Description string `json:"description"`
	Parameters  any    `json:"parameters"`
}

type ChatRequest struct {
	Model    string        `json:"model"`
	Messages []ChatMessage `json:"messages"`
	Tools    []ToolSchema  `json:"tools,omitempty"`
	Stream   bool          `json:"stream"`
	Usage    struct {
		Include bool `json:"include"`
	} `json:"usage"`
	// Reasoning asks a model that reasons for an effort: low, medium, or high.
	Reasoning *ReasoningOpt `json:"reasoning,omitempty"`
}

type ReasoningOpt struct {
	Effort string `json:"effort"`
}

type ChatResult struct {
	Text string
	// Reasoning is what the model thought before answering, for the operator to
	// read. It is never sent back: the projection carries only what was said.
	Reasoning string
	ToolCalls []ToolCall
	Usage     Usage
	Err       error
}

// retryAfter reads the header of that name, which a rate limiter uses to say
// when it will answer again. Only the seconds form is honoured; a date form is
// ignored in favour of the ordinary backoff.
func retryAfter(h string) time.Duration {
	if h == "" {
		return 0
	}
	if n, err := strconv.Atoi(strings.TrimSpace(h)); err == nil && n >= 0 {
		return time.Duration(n) * time.Second
	}
	return 0
}

// PermanentError marks a failure that must not be retried.
type PermanentError struct{ msg string }

func (e *PermanentError) Error() string { return e.msg }

// Chat streams a completion. onDelta receives token text as it arrives.
// chatOnce is one attempt. It reports whether any of the answer reached the
// caller, because that is what decides whether the attempt can be repeated.
func (o *OpenRouter) chatOnce(ctx context.Context, req ChatRequest, onDelta func(string)) (*ChatResult, bool, error) {
	req.Stream = true
	req.Usage.Include = true
	start := time.Now()
	started := false
	resp, err := o.do(ctx, "POST", "/chat/completions", req)
	if err != nil {
		return nil, started, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		msg := fmt.Sprintf("openrouter %d: %s", resp.StatusCode, strings.TrimSpace(string(b)))
		inFlight := resp.StatusCode == 402 && strings.Contains(msg, `"in_flight_budget_exhausted"`)
		switch resp.StatusCode {
		case 401, 402, 403, 404:
			if inFlight {
				break
			}
			return nil, started, &PermanentError{msg}
		}
		return nil, started, &statusError{code: resp.StatusCode, msg: msg,
			retryAfter: retryAfter(resp.Header.Get("Retry-After")), inFlight: inFlight}
	}

	res := &ChatResult{}
	calls := map[int]*ToolCall{}
	var order []int
	// The answer and each call's arguments arrive a few characters at a time.
	// Joined with +=, every piece copied everything before it, and a write call
	// carrying a large file in ten-byte pieces copied it thousands of times.
	var text, thought strings.Builder
	args := map[int]*strings.Builder{}
	sc := bufio.NewScanner(resp.Body)
	sc.Buffer(make([]byte, 1<<16), 1<<24)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		data := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		if data == "[DONE]" {
			break
		}
		var chunk struct {
			Provider string `json:"provider"`
			Choices  []struct {
				Delta struct {
					Content string `json:"content"`
					// Providers name the stream of thought differently.
					Reasoning        string `json:"reasoning"`
					ReasoningContent string `json:"reasoning_content"`
					ToolCalls        []struct {
						Index    int    `json:"index"`
						ID       string `json:"id"`
						Function struct {
							Name      string `json:"name"`
							Arguments string `json:"arguments"`
						} `json:"function"`
					} `json:"tool_calls"`
				} `json:"delta"`
			} `json:"choices"`
			Usage *struct {
				PromptTokens     int     `json:"prompt_tokens"`
				CompletionTokens int     `json:"completion_tokens"`
				Cost             float64 `json:"cost"`
				PromptDetails    *struct {
					CachedTokens int `json:"cached_tokens"`
				} `json:"prompt_tokens_details"`
			} `json:"usage"`
			Error *struct {
				Message string `json:"message"`
				Code    any    `json:"code"`
			} `json:"error"`
		}
		if err := json.Unmarshal([]byte(data), &chunk); err != nil {
			continue
		}
		if chunk.Error != nil {
			return nil, started, fmt.Errorf("openrouter: %s", chunk.Error.Message)
		}
		if chunk.Provider != "" {
			res.Usage.Provider = chunk.Provider
		}
		if chunk.Usage != nil {
			res.Usage.PromptTokens = chunk.Usage.PromptTokens
			res.Usage.CompletionTokens = chunk.Usage.CompletionTokens
			res.Usage.Cost = chunk.Usage.Cost
			if chunk.Usage.PromptDetails != nil {
				res.Usage.CachedTokens = chunk.Usage.PromptDetails.CachedTokens
			}
		}
		for _, ch := range chunk.Choices {
			// Thought arrives before the answer and does not make a retry
			// impossible: nothing the operator is shown has begun.
			if ch.Delta.Reasoning != "" {
				thought.WriteString(ch.Delta.Reasoning)
			} else if ch.Delta.ReasoningContent != "" {
				thought.WriteString(ch.Delta.ReasoningContent)
			}
			if ch.Delta.Content != "" {
				// The answer has begun: from here the attempt cannot be repeated.
				started = true
				text.WriteString(ch.Delta.Content)
				if onDelta != nil {
					onDelta(ch.Delta.Content)
				}
			}
			for _, tc := range ch.Delta.ToolCalls {
				started = true
				c, ok := calls[tc.Index]
				if !ok {
					c = &ToolCall{}
					calls[tc.Index] = c
					args[tc.Index] = &strings.Builder{}
					order = append(order, tc.Index)
				}
				if tc.ID != "" {
					c.ID = tc.ID
				}
				if tc.Function.Name != "" {
					c.Name += tc.Function.Name
				}
				args[tc.Index].WriteString(tc.Function.Arguments)
			}
		}
	}
	if err := sc.Err(); err != nil {
		return nil, started, err
	}
	res.Text = text.String()
	res.Reasoning = thought.String()
	sort.Ints(order)
	for _, i := range order {
		c := calls[i]
		c.Arguments = args[i].String()
		if c.ID == "" {
			c.ID = fmt.Sprintf("call_%d_%d", start.UnixNano(), i)
		}
		if strings.TrimSpace(c.Arguments) == "" {
			c.Arguments = "{}"
		}
		res.ToolCalls = append(res.ToolCalls, *c)
	}
	if secs := time.Since(start).Seconds(); secs > 0 {
		res.Usage.TokensPerSecond = float64(res.Usage.CompletionTokens) / secs
	}
	return res, started, nil
}

func contains(s []string, v string) bool {
	for _, x := range s {
		if x == v {
			return true
		}
	}
	return false
}
