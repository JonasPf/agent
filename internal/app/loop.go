package app

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"time"
)

// maxRounds is how many times one turn calls the model. A research task takes
// tens; a turn that reaches a hundred is one that will not stop by itself.
const maxRounds = 100

// maxRepeats is how many rounds running a turn may make the same calls and be
// refused the same way before it stops. A provider that dropped a tool call's
// arguments had the model send one broken call 96 times, until the round
// limit: the fourth identical refusal tells nothing the third did not.
const maxRepeats = 3

type turnOpts struct {
	UserText string
	JobID    string
	// DueAt is when a job wake was scheduled for. It is not time.Now(): the two
	// differ whenever the host slept, the session was busy, or the run was
	// retried, and the difference is what tells the agent its reminder is stale.
	DueAt time.Time
	// Retry is a call to try again with the operator's answers before the
	// model is asked anything: the turn an answer to a tool's question starts.
	Retry *questionRetry
}

// runTurn assembles a request from the session, calls the model, dispatches tool
// calls, appends results, and repeats until the model stops calling tools.
func (a *App) runTurn(ctx context.Context, s *Session, opts turnOpts) error {
	promptEntry, ok := a.promptEntry(s.ID)
	if !ok {
		return fmt.Errorf("session %s has no prompt entry", s.ID)
	}

	msgs := []ChatMessage{a.systemChatMessage(s, promptEntry.Sections)}
	msgs = append(msgs, Project(a.store.Entries(s.ID))...)

	user := Entry{Type: "message", Role: "user", Text: opts.UserText, JobID: opts.JobID,
		DueAt: opts.DueAt}
	if opts.JobID != "" {
		user.Status = "fired"
	}
	// Every entry is stored as it is produced. A run is never held back pending
	// an outcome: what the agent did is what the transcript says it did.
	emit := func(e Entry) Entry { return a.append(s.ID, e) }
	stored := emit(user)

	// The files as they are now, before anything this turn does to them: what
	// a revert to before this message puts back, and what a fork from before
	// it starts from (ADR-082). Taken here, at the start, so that what changed
	// them since the last turn — an upload for this message, a job's check —
	// is in it, and so that no way a turn can end has to remember to take one.
	if err := a.snapshotBeforeTurn(s.ID, stored.Seq); err != nil {
		a.appendEvent(s.ID, Entry{EventKind: "snapshot_failed", Text: fmt.Sprintf(
			"the files could not be snapshotted before this turn: %v. A revert to before it, "+
				"or a fork from there, will not have them", err)})
	}

	// The gate asks whether a further call is expected while a cache would
	// live, so it is asked once this turn's own message is stored: an operator
	// who has just written is talking now. Asked before, the first message of
	// a conversation, and the first after a pause, wrote no marker, and every
	// round of that turn paid full price for what the round before had sent.
	ttl := ""
	if needsExplicitCacheMarker(s.Model) {
		ttl = a.cacheTTL(s)
		msgs = withCacheMarker(msgs, ttl)
	}
	marked := hasCacheMarker(msgs)

	// The turn's own user message reaches the model through the projection, like
	// every earlier one. Building it here as well was how a job wake arrived
	// stripped of the marker that says the operator is not there to read a reply.
	if m, ok := toMessage(stored); ok {
		msgs = append(msgs, m)
	}

	tc := &ToolCtx{App: a, SessionID: s.ID, JobID: opts.JobID}
	if opts.Retry != nil {
		call, result := a.retryCall(ctx, tc, opts.Retry)
		emit(Entry{Type: "message", Role: "assistant", ToolCalls: []ToolCall{call}, JobID: opts.JobID})
		body, _ := json.Marshal(result)
		emit(Entry{Type: "message", Role: "tool", ToolCallID: call.ID, ToolName: call.Name,
			ToolResult: body, ToolApp: result.page, Stderr: result.stderr, Question: result.question, JobID: opts.JobID})
		msgs = append(msgs, ChatMessage{Role: "assistant", ToolCalls: []wireCall{{ID: call.ID, Type: "function",
			Function: wireFunction{Name: call.Name, Arguments: call.Arguments}}}},
			ChatMessage{Role: "tool", ToolCallID: call.ID, Name: call.Name, Content: string(body)})
		// Asked again, the turn ends again, on the new question.
		if result.question != nil {
			a.hub.Broadcast(wsEvent{Kind: "sessions"})
			return nil
		}
	}
	var lastRefusal string
	repeats := 0

	// A turn runs until the model stops calling tools, or for maxRounds rounds.
	// It was bounded at twelve, which a task of any size passes in a minute or
	// two; the turn then ended having written nothing, and the conversation went
	// quiet with no reason given. Unbounded, a runaway was then seen: 728 calls
	// in one turn, and 335 in two that slept in a loop. So the bound is back,
	// far above what a task takes, and the stop is an entry rather than silence.
	for round := 1; ; round++ {
		req := ChatRequest{Model: s.Model, Messages: msgs, Tools: a.tools.SchemasFor(s)}
		a.hub.Broadcast(wsEvent{Kind: "turn_start", SessionID: s.ID})
		res, err := a.or.Chat(ctx, req, func(d string) {
			a.hub.Broadcast(wsEvent{Kind: "delta", SessionID: s.ID, Text: d})
		})
		a.hub.Broadcast(wsEvent{Kind: "turn_end", SessionID: s.ID})
		if err != nil {
			return err
		}

		usageNow := res.Usage
		ns, err := a.store.UpdateSession(s.ID, func(x *Session) {
			x.Cost += usageNow.Cost
			x.PromptTokens += usageNow.PromptTokens
			x.CachedTokens += usageNow.CachedTokens
			noteCache(x, ttl, marked, usageNow, time.Now())
		})
		if err != nil {
			// The session is gone; there is nobody to finish the turn for.
			return err
		}
		s = ns

		usage := res.Usage
		assistant := Entry{Type: "message", Role: "assistant", Text: res.Text,
			Reasoning: res.Reasoning, ToolCalls: res.ToolCalls, JobID: opts.JobID, Usage: &usage}
		if opts.JobID != "" {
			assistant.Status = "fired"
		}
		emit(assistant)

		if len(res.ToolCalls) == 0 {
			break
		}
		m := ChatMessage{Role: "assistant"}
		if res.Text != "" {
			m.Content = res.Text
		}
		for _, c := range res.ToolCalls {
			m.ToolCalls = append(m.ToolCalls, wireCall{ID: c.ID, Type: "function",
				Function: wireFunction{Name: c.Name, Arguments: c.Arguments}})
		}
		msgs = append(msgs, m)

		results := make([]toolResult, 0, len(res.ToolCalls))
		for _, c := range res.ToolCalls {
			result := a.tools.Call(ctx, tc, c.Name, json.RawMessage(c.Arguments))
			results = append(results, result)
			body, _ := json.Marshal(result)
			emit(Entry{Type: "message", Role: "tool", ToolCallID: c.ID, ToolName: c.Name,
				ToolResult: body, ToolApp: result.page, Stderr: result.stderr, Question: result.question,
				JobID: opts.JobID})
			msgs = append(msgs, ChatMessage{Role: "tool", ToolCallID: c.ID, Name: c.Name,
				Content: string(body)})
		}
		// A tool whose server waits on the operator ends the turn: there is
		// nothing to carry on from until they answer (ADR-094).
		if slices.ContainsFunc(results, func(r toolResult) bool { return r.question != nil }) {
			break
		}
		// The results are stored before either stop, so the transcript ends on
		// what the tools returned and the next message carries on from there.
		refusal := roundRefusal(res.ToolCalls, results)
		switch {
		case refusal == "":
			repeats = 0
		case refusal == lastRefusal:
			repeats++
		default:
			repeats = 1
		}
		lastRefusal = refusal
		if repeats == maxRepeats {
			first := res.ToolCalls[0]
			a.appendEvent(s.ID, Entry{EventKind: "repeat_limit", Text: fmt.Sprintf(
				"stopped after the same call failed the same way %d rounds running — %s: %s; "+
					"send \"continue\" to carry on, or say what to change",
				maxRepeats, first.Name, results[0].Error)})
			break
		}
		if round == maxRounds {
			a.appendEvent(s.ID, Entry{EventKind: "round_limit", Text: fmt.Sprintf(
				"stopped after %d rounds of tool calls without an answer; send \"continue\" to carry on",
				maxRounds)})
			break
		}
	}

	a.maybeCompact(ctx, s)
	a.hub.Broadcast(wsEvent{Kind: "sessions"})
	return nil
}

// roundRefusal is what a round asked for and was refused, when every call in
// it failed: each call's name, its arguments with the keys in order, and its
// error. A round in which anything succeeded refuses nothing, and is "". Two
// rounds with the same refusal asked for the same thing and were told the same
// no.
func roundRefusal(calls []ToolCall, results []toolResult) string {
	var b strings.Builder
	for i, c := range calls {
		if results[i].OK {
			return ""
		}
		args := c.Arguments
		var v any
		if json.Unmarshal([]byte(c.Arguments), &v) == nil {
			if canon, err := json.Marshal(v); err == nil {
				args = string(canon)
			}
		}
		fmt.Fprintf(&b, "%s\x00%s\x00%s\x00", c.Name, args, results[i].Error)
	}
	return b.String()
}

// systemChatMessage renders the prompt in force. It carries no cache marker:
// a marker names a prefix, so one at the end of the message list already covers
// the system prompt and everything after it.
func (a *App) systemChatMessage(s *Session, sections []Section) ChatMessage {
	return ChatMessage{Role: "system", Content: systemMessage(sections)}
}

// withCacheMarker puts one marker on the last message. A marker names a prefix —
// everything from the start of the request up to and including it — and a
// conversation only ever grows at the bottom, so each call reads the prefix the
// previous call wrote and writes one slightly longer. Only what was added since
// the last call is paid for in full.
//
// An empty ttl means the caller decided no further call is expected before the
// cache would expire, and a write nobody reads is the one way this loses money.
func withCacheMarker(msgs []ChatMessage, ttl string) []ChatMessage {
	if ttl == "" || len(msgs) == 0 {
		return msgs
	}
	out := make([]ChatMessage, len(msgs))
	copy(out, msgs)
	last := &out[len(out)-1]
	text, ok := last.Content.(string)
	if !ok {
		// Nothing to attach a marker to without changing what is sent. A message
		// carrying only tool calls is one of these, and skipping it costs a cache
		// write rather than correctness.
		return msgs
	}
	last.Content = []any{map[string]any{"type": "text", "text": text,
		"cache_control": map[string]any{"type": "ephemeral", "ttl": ttl}}}
	return out
}

// hasCacheMarker says whether a request carries the marker withCacheMarker
// writes. It is not written when there is nothing it could be attached to.
func hasCacheMarker(msgs []ChatMessage) bool {
	if len(msgs) == 0 {
		return false
	}
	parts, ok := msgs[len(msgs)-1].Content.([]any)
	if !ok {
		return false
	}
	for _, p := range parts {
		if m, ok := p.(map[string]any); ok && m["cache_control"] != nil {
			return true
		}
	}
	return false
}

// noteCache records what a call left the provider holding, for the status
// line's count of it. A call that carried the agent's marker wrote or read the
// prefix it names and restarted its lifetime; a provider that caches on its own
// holds what was sent, for as long as it chooses. A call to a provider that
// needs a marker and was sent none leaves whatever was held to lapse as it
// would have.
func noteCache(s *Session, ttl string, marked bool, u Usage, now time.Time) {
	if u.PromptTokens <= 0 {
		return
	}
	switch {
	case !needsExplicitCacheMarker(s.Model):
		s.Cache = &SessionCache{Tokens: u.PromptTokens, KeptBy: "provider"}
	case marked:
		d, err := time.ParseDuration(ttl)
		if err != nil {
			return
		}
		s.Cache = &SessionCache{Tokens: u.PromptTokens, ExpiresAt: now.Add(d), KeptBy: "agent"}
	}
}

// needsExplicitCacheMarker is false for providers that cache automatically.
func needsExplicitCacheMarker(model string) bool {
	return strings.HasPrefix(model, "anthropic/") || strings.HasPrefix(model, "google/")
}

// cacheTTL returns the cache lifetime to request, or "" for no cache write.
// A write costs more than a read, so it is requested only when a further call
// is expected within its lifetime.
func (a *App) cacheTTL(s *Session) string {
	if time.Since(a.lastUserTurn(s.ID)) < 5*time.Minute {
		return "5m"
	}
	jobs, err := a.store.SessionJobs(s.ID)
	if err != nil {
		return ""
	}
	for _, j := range jobs {
		if j.Check != "" {
			continue // a deterministic check makes no model call
		}
		if d := time.Until(j.NextRunAt); d > 0 && d < time.Hour {
			return "1h"
		}
	}
	return ""
}

func (a *App) lastUserTurn(sessionID string) time.Time {
	entries := a.store.Entries(sessionID)
	for i := len(entries) - 1; i >= 0; i-- {
		if entries[i].Type == "message" && entries[i].Role == "user" && entries[i].JobID == "" {
			return entries[i].CreatedAt
		}
	}
	return time.Time{}
}

// stoppedWhere says where a stopped turn got to, from what it wrote before it
// was stopped. A turn stopped while it was still queued never reached the model,
// and "part way through" would be describing work that never began.
func stoppedWhere(written []Entry) string {
	for _, e := range written {
		if e.Type == "message" && e.Role != "user" {
			return "stopped, part way through"
		}
	}
	return "stopped before the agent began"
}

// SendUserMessage queues a user turn behind anything already running.
func (a *App) SendUserMessage(sessionID, text string) error {
	return a.sendTurn(sessionID, turnOpts{UserText: text})
}

// sendTurn queues a turn the operator started behind anything already running.
func (a *App) sendTurn(sessionID string, opts turnOpts) error {
	text := opts.UserText
	s := a.store.Session(sessionID)
	if s == nil {
		return fmt.Errorf("no session %s", sessionID)
	}
	a.enqueue(s.ID, func(ctx context.Context) {
		live := a.store.Session(s.ID)
		if live == nil {
			return
		}
		// Named beside the turn, not after it: a long first turn left the
		// conversation "New session" while it ran, and one that failed left it
		// so for good. The queue waits for the title all the same, so the
		// conversation is not idle with one still on its way.
		titled := a.startTitle(ctx, live.ID, text)
		defer titled()
		before := len(a.store.Entries(live.ID))
		if err := a.runTurn(ctx, live, opts); err != nil {
			// A turn the operator stopped did not fail: it ended where they
			// said. The transcript has to tell the two apart, or a stop reads
			// as the agent breaking.
			if ctx.Err() != nil {
				// A session deleted under its turn has nobody left to tell.
				if a.store.Session(live.ID) == nil {
					return
				}
				a.appendEvent(live.ID, Entry{EventKind: "cancelled",
					Text: stoppedWhere(a.entriesSince(live.ID, before))})
				a.hub.Broadcast(wsEvent{Kind: "sessions"})
				return
			}
			a.appendEvent(live.ID, Entry{EventKind: "error", Text: "turn failed: " + err.Error()})
			// What the turn wrote before it failed is in the conversation, and
			// is sent again with every call of the next turn unless folded now.
			a.maybeCompact(ctx, live)
		}
	})
	return nil
}
