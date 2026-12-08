package app

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
)

// The two thresholds are the whole trade between cost and retention, and they
// are independent. The first is what a call costs at its most expensive; the
// second is how much of the conversation is never lossy. Each compaction frees
// the difference, so the tail is kept well under the threshold — close together
// would compact constantly for very little gain.
const (
	defaultCompactAtTokens    = 200000
	defaultKeepVerbatimTokens = 10000
	// How often, in tokens of growth, the running summary is rewritten. A
	// constant rather than a setting: nothing ever set it, and a number nobody
	// tunes is a number that belongs in the code that depends on it.
	defaultSummaryEvery = 4000
	// Below this a conversation would fold every few exchanges, paying for a
	// summary each time to save almost nothing.
	minCompactAtTokens = 2000
)

// The cheaper step before a summary: old tool results are the bulk of most
// conversations and the least useful to keep, so they are cleared first, with no
// model call and with every message of what was said left standing. A summary is
// written only when that is not enough.
const (
	// A result this small is kept: its stub would be about as long.
	clearMinTokens = 200
	// A trim must leave the conversation this far under its threshold, as a
	// share of it, or it would be due again within a turn or two and each
	// trim restarts the provider's cache for nothing.
	trimLeavesAtMost = 0.75
	trimEventKind    = "trim"
)

// newestTrim is the sequence number through which tool results are cleared: the
// newest trim event's. Trims are cumulative, each covering what the last did.
func newestTrim(entries []Entry) int {
	through := 0
	for _, e := range entries {
		if e.Type == "event" && e.EventKind == trimEventKind && e.CoversThrough > through {
			through = e.CoversThrough
		}
	}
	return through
}

// clearedResult is what a cleared tool result is sent as. Short ones pass
// through: replacing them would save nothing.
func clearedResult(m ChatMessage) ChatMessage {
	body, ok := m.Content.(string)
	if !ok || estTokens(body) <= clearMinTokens {
		return m
	}
	m.Content = fmt.Sprintf("[result cleared to make room — it was about %d tokens]", estTokens(body))
	return m
}

// planTrim says what clearing old tool results would write, or false when it
// would not be enough: nothing new to clear, or not enough freed to hold off the
// next compaction. Everything up to the turn boundary that leaves the newest
// turns whole is cleared, which is the line a summary would be drawn at.
func planTrim(all []Entry, keep, compactAt int) (Entry, bool) {
	entries := liveEntries(all)
	split := splitPoint(entries, keep)
	if split <= newestTrim(entries) {
		return Entry{}, false
	}
	// Numbered after everything there is, as it will be when written: a compaction
	// keeps only what comes after what it covers, so one numbered zero would be
	// dropped from the very projection that measures it.
	next := 1
	if len(all) > 0 {
		next = all[len(all)-1].Seq + 1
	}
	t := Entry{Seq: next, Type: "event", EventKind: trimEventKind, CoversThrough: split,
		TokensBefore: projectedTokens(entries)}
	t.TokensAfter = projectedTokens(append(slicesClone(entries), t))
	if t.TokensAfter >= t.TokensBefore || float64(t.TokensAfter) > trimLeavesAtMost*float64(compactAt) {
		return Entry{}, false
	}
	t.Text = fmt.Sprintf("old tool results cleared · %s → %s tokens · cache reset",
		formatTokens(t.TokensBefore), formatTokens(t.TokensAfter))
	return t, true
}

func slicesClone(e []Entry) []Entry { return append([]Entry(nil), e...) }

func formatTokens(n int) string {
	s := fmt.Sprint(n)
	for i := len(s) - 3; i > 0; i -= 3 {
		s = s[:i] + "," + s[i:]
	}
	return s
}

// errNothingToCompact is a compaction asked for when there is nothing to fold:
// everything since the last one fits in the tail kept word for word.
var errNothingToCompact = errors.New("nothing to compact")

// checkThresholds refuses a pair that cannot work. A tail more than half the
// threshold leaves a compaction too little to fold, so the session would be over
// its threshold again almost at once and compact on nearly every turn.
func checkThresholds(compactAt, keep int) error {
	if compactAt < minCompactAtTokens {
		return fmt.Errorf("compact_at_tokens must be at least %d tokens", minCompactAtTokens)
	}
	if keep < 0 {
		return fmt.Errorf("keep_verbatim_tokens cannot be negative")
	}
	if keep > compactAt/2 {
		return fmt.Errorf("keep_verbatim_tokens (%d) must be at most half of compact_at_tokens (%d), "+
			"or each compaction frees too little and the next follows almost at once", keep, compactAt)
	}
	return nil
}

// The summariser is asked to edit rather than to re-summarise. Material that has
// been compacted ten times has passed through ten model calls, and a summary
// rewritten each time degrades like a photocopy of a photocopy. Copying
// unchanged lines through confines the loss to what was actually touched.
const compactionSystem = `You are updating a running record of a conversation so it can continue without the original messages.

You will be given the record so far, then the messages since. Produce the updated record.

RULES
1. Copy existing lines through UNCHANGED unless the new messages supersede them. You are editing a document, not rewriting it.
2. Delete a line only when something later contradicts or completes it.
3. State facts as facts. Never "we discussed the database" — write what was decided about it.
4. Keep exact identifiers: file paths, function names, numbers, flags, error text, URLs.
5. Drop pleasantries, and drop reasoning whose conclusion is already recorded.
6. Under 800 tokens. If you must cut, cut oldest Facts first.

OUTPUT — these four headings, in this order, omitting any that would be empty:

## Decisions      what was settled, and the one-line why
## Open           questions unanswered, work in flight
## Facts          paths, names, numbers, shapes discovered
## Rejected       what was tried and did not work, so it is not retried

Output the record and nothing else. No preamble.`

// splitPoint returns the sequence number through which entries should be
// compacted: the newest turn boundary that leaves a tail fitting the budget. A
// turn is a user message and everything after it up to the next one, and it is
// covered whole or not at all — never half an exchange, and never an assistant
// message separated from the tool results it produced.
func splitPoint(entries []Entry, budget int) int {
	var msgs []Entry
	for _, e := range entries {
		if e.Type == "message" {
			msgs = append(msgs, e)
		}
	}
	var starts []int
	for i, e := range msgs {
		if e.Role == "user" {
			starts = append(starts, i)
		}
	}
	if len(starts) == 0 {
		return 0
	}
	// Walk turns backwards, accumulating until the next one would not fit. What
	// is left in front of that is what gets compacted.
	total := 0
	keepFrom := len(starts)
	for i := len(starts) - 1; i >= 0; i-- {
		end := len(msgs)
		if i+1 < len(starts) {
			end = starts[i+1]
		}
		size := 0
		for _, e := range msgs[starts[i]:end] {
			size += estTokens(e.Text) + estTokens(string(e.ToolResult))
			for _, c := range e.ToolCalls {
				size += estTokens(c.Arguments)
			}
		}
		if total+size > budget {
			break
		}
		total += size
		keepFrom = i
	}
	if keepFrom == len(starts) {
		// Not even the newest turn fits the budget — one tool result can be
		// larger than the whole tail. Keep it anyway: a turn is covered whole or
		// not at all, and compacting the exchange the conversation is in the
		// middle of would leave the model with no verbatim context at all.
		keepFrom = len(starts) - 1
	}
	if keepFrom == 0 {
		return 0 // everything fits; nothing to compact
	}
	// Cover through the entry immediately before the first kept turn.
	return msgs[starts[keepFrom]].Seq - 1
}

// countTurns counts user messages, which is how many exchanges a fold stands
// for. It is what the banner reports.
func countTurns(entries []Entry) int {
	n := 0
	for _, e := range entries {
		if e.Type == "message" && e.Role == "user" {
			n++
		}
	}
	return n
}

// acceptSummary refuses a summary that is not smaller than what it replaces. A
// summariser that restates rather than summarises must not be able to grow the
// conversation it was called to shrink.
func acceptSummary(text string, coveredTokens int) bool {
	t := strings.TrimSpace(text)
	return t != "" && estTokens(t) < coveredTokens
}

// buildCompactionInput flattens what the summariser reads: the record so far,
// then the entries since it. The previous compaction's text stands in for
// everything it covered, so the cost of a compaction depends on how much was
// added since the last one and not on how long the conversation has become.
func buildCompactionInput(previous string, head []Entry) string {
	var sb strings.Builder
	if strings.TrimSpace(previous) != "" {
		sb.WriteString("=== THE RECORD SO FAR ===\n")
		sb.WriteString(previous)
		sb.WriteString("\n\n")
	}
	sb.WriteString("=== MESSAGES SINCE ===\n")
	for _, e := range head {
		m, ok := toMessage(e)
		if !ok {
			continue
		}
		fmt.Fprintf(&sb, "[%s] %s\n", m.Role, truncate(messageText(m), 2000))
	}
	return sb.String()
}

// Compact folds the oldest turns of a session into a written summary, in place.
// The session keeps its identifier, its jobs, and its files; the transcript
// gains one entry and loses none.
//
// The prompt is not touched. A session's prompt entry is written when the
// session is created and is what every turn sends for the rest of its life, so
// there is nothing for a compaction to re-photograph (ADR-055).
func (a *App) Compact(ctx context.Context, s *Session) error {
	all := a.store.Entries(s.ID)
	before := a.contextUsed(s.ID, all)
	// What a revert took back is not the conversation, so it is neither folded
	// nor the previous summary to edit.
	entries := liveEntries(all)

	var previous string
	covered := 0
	if i := newestCompaction(entries); i >= 0 {
		previous = entries[i].Text
		covered = entries[i].CoversThrough
	}

	split := splitPoint(entries, s.KeepVerbatimTokens)
	if split <= covered {
		since := "the whole conversation fits"
		if covered > 0 {
			since = "everything since the last compaction fits"
		}
		return fmt.Errorf("%w: %s in the %d tokens kept word for word", errNothingToCompact, since, s.KeepVerbatimTokens)
	}

	var head []Entry
	headTokens := 0
	for _, e := range entries {
		if e.Seq > covered && e.Seq <= split && e.Type == "message" {
			head = append(head, e)
			headTokens += estTokens(e.Text) + estTokens(string(e.ToolResult))
		}
	}
	if len(head) == 0 {
		return fmt.Errorf("%w: what is left to fold holds no messages", errNothingToCompact)
	}

	res, err := a.or.Chat(ctx, ChatRequest{Model: s.Model, Messages: []ChatMessage{
		{Role: "system", Content: compactionSystem},
		{Role: "user", Content: buildCompactionInput(previous, head)},
	}}, nil)
	if err != nil {
		// Stopped is not failed: the operator asked for it, and nothing was
		// folded either way.
		if ctx.Err() != nil {
			a.appendEvent(s.ID, Entry{EventKind: "cancelled",
				Text: "compaction stopped before it finished — nothing was folded"})
			return err
		}
		a.appendEvent(s.ID, Entry{EventKind: "error",
			Text: fmt.Sprintf("compaction failed: %v — the conversation continues uncompacted", err)})
		return err
	}
	text := strings.TrimSpace(res.Text)
	if !acceptSummary(text, headTokens) {
		a.appendEvent(s.ID, Entry{EventKind: "error",
			Text: "compaction produced no saving and was discarded — the conversation continues uncompacted"})
		return fmt.Errorf("summary not smaller than what it covers")
	}

	// The figures are stored rather than recomputed later, so the banner cannot
	// drift if the estimator changes. TokensAfter is measured on the list this
	// compaction is about to produce — projecting the stored entries here would
	// measure the conversation as it still is, before the fold takes effect.
	folded := Entry{
		Type:          "compaction",
		CoversThrough: split,
		Text:          text,
		FoldedTurns:   countTurns(head),
		TokensBefore:  before,
	}
	folded.TokensAfter = projectedTokens(append(a.store.Entries(s.ID), folded))
	a.append(s.ID, folded)

	now := time.Now()
	_, _ = a.store.UpdateSession(s.ID, func(x *Session) {
		x.Cost += res.Usage.Cost
		x.LastCompactedAt = ptrTime(now)
		// The head of what is sent is rewritten, so nothing cached of it is of
		// further use; the next call writes the prefix afresh.
		x.Cache = nil
	})
	a.hub.Broadcast(wsEvent{Kind: "sessions"})
	return nil
}

func ptrTime(t time.Time) *time.Time { return &t }

// maybeCompact folds a session that has passed its size threshold. It runs only
// between turns. A failure leaves the conversation running, over threshold and
// visibly so, and is retried after the next turn; nothing to fold is not a
// failure, and the error saying so is dropped here.
func (a *App) maybeCompact(ctx context.Context, s *Session) {
	// Read as it stands now: the threshold may have moved during the turn.
	if s = a.store.Session(s.ID); s == nil || s.CompactAtTokens <= 0 {
		return
	}
	entries := a.store.Entries(s.ID)
	if a.contextUsed(s.ID, entries) < s.CompactAtTokens {
		return
	}
	// Clearing old tool results costs nothing and loses no message, so it goes
	// first; a summary is for when that does not bring the conversation under.
	if t, ok := planTrim(entries, s.KeepVerbatimTokens, s.CompactAtTokens); ok {
		a.append(s.ID, t)
		_, _ = a.store.UpdateSession(s.ID, func(x *Session) { x.Cache = nil })
		a.hub.Broadcast(wsEvent{Kind: "sessions"})
		return
	}
	_ = a.Compact(ctx, s)
}
