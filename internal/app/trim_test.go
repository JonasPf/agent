package app

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// reasoningModel answers with a stream of thought and then an answer, and keeps
// what it was sent.
func reasoningModel(t *testing.T, thought, reply string) (*httptest.Server, *[]string) {
	t.Helper()
	var seen []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		seen = append(seen, string(body))
		w.Header().Set("Content-Type", "text/event-stream")
		for _, d := range []map[string]any{{"reasoning": thought[:len(thought)/2]}, {"reasoning": thought[len(thought)/2:]}, {"content": reply}} {
			chunk, _ := json.Marshal(map[string]any{"choices": []any{map[string]any{"delta": d}}})
			fmt.Fprintf(w, "data: %s\n\n", chunk)
		}
		fmt.Fprint(w, "data: [DONE]\n\n")
	}))
	t.Cleanup(srv.Close)
	return srv, &seen
}

// The model's thinking is kept with its answer so it can be read, and is never
// sent back: it would cost tokens on every call for something the model wrote
// to itself.
func TestThinkingIsKeptForReadingAndNotSentBack(t *testing.T) {
	a := newTestApp(t)
	srv, seen := reasoningModel(t, "weighing the flue against the chimney", "Repoint the chimney.")
	a.or = NewOpenRouter("test-key")
	a.or.base = srv.URL
	s, _ := a.NewSession(SessionConfig{Model: "test/model"}, "")

	if err := a.runTurn(context.Background(), s, turnOpts{UserText: "What needs doing?"}); err != nil {
		t.Fatal(err)
	}
	var got *Entry
	for _, e := range a.store.Entries(s.ID) {
		if e.Role == "assistant" {
			e := e
			got = &e
		}
	}
	if got == nil || got.Reasoning != "weighing the flue against the chimney" {
		t.Fatalf("the thinking was not kept with the answer: %+v", got)
	}
	if err := a.runTurn(context.Background(), s, turnOpts{UserText: "And then?"}); err != nil {
		t.Fatal(err)
	}
	if last := (*seen)[len(*seen)-1]; strings.Contains(last, "weighing the flue") {
		t.Fatalf("the next call carried the model's earlier thinking: %s", last)
	}
}

func clearedStub(m ChatMessage) bool {
	s, _ := m.Content.(string)
	return strings.HasPrefix(s, "[result cleared")
}

// A trim stands for tool results up to its sequence number, and no further.
// Small results are left, since their stub would not be shorter.
func TestProjectionClearsOnlyOldBulkyToolResults(t *testing.T) {
	big, _ := json.Marshal(map[string]any{"content": strings.Repeat("page text ", 500)})
	small, _ := json.Marshal(map[string]any{"ok": true})
	entries := []Entry{
		{Seq: 1, Type: "message", Role: "user", Text: "go"},
		{Seq: 2, Type: "message", Role: "assistant", ToolCalls: []ToolCall{{ID: "a", Name: "web_browse", Arguments: "{}"}}},
		{Seq: 3, Type: "message", Role: "tool", ToolCallID: "a", ToolName: "web_browse", ToolResult: big},
		{Seq: 4, Type: "message", Role: "tool", ToolCallID: "a", ToolName: "web_browse", ToolResult: small},
		{Seq: 5, Type: "event", EventKind: trimEventKind, CoversThrough: 4, Text: "cleared"},
		{Seq: 6, Type: "message", Role: "tool", ToolCallID: "b", ToolName: "web_browse", ToolResult: big},
	}
	var tools []ChatMessage
	for _, m := range Project(entries) {
		if m.Role == "tool" {
			tools = append(tools, m)
		}
	}
	if len(tools) != 3 {
		t.Fatalf("want 3 tool messages, got %d", len(tools))
	}
	if !clearedStub(tools[0]) {
		t.Error("an old bulky result was sent in full")
	}
	if clearedStub(tools[1]) {
		t.Error("a result smaller than its stub was cleared")
	}
	if clearedStub(tools[2]) {
		t.Error("a result after the trim was cleared")
	}
}

// Past the threshold, old tool results are cleared before anything is folded:
// no model call, and every message still there.
func TestPassingTheThresholdClearsToolResultsBeforeSummarising(t *testing.T) {
	a := newTestApp(t)
	srv, seen := recordingModel(t, "## Decisions\n- never reached")
	a.or = NewOpenRouter("test-key")
	a.or.base = srv.URL
	s, _ := a.NewSession(SessionConfig{Model: "test/model"}, "")
	s.CompactAtTokens = 8000
	s.KeepVerbatimTokens = 500
	_ = a.store.PutSession(s)
	growWithToolResults(t, a, s, 10)
	before := projectedTokens(a.store.Entries(s.ID))
	if before < s.CompactAtTokens {
		t.Fatalf("setup grew only %d tokens", before)
	}

	a.maybeCompact(context.Background(), s)

	entries := a.store.Entries(s.ID)
	if newestCompaction(entries) >= 0 {
		t.Fatal("a summary was written when clearing results was enough")
	}
	if newestTrim(entries) == 0 {
		t.Fatal("old tool results were not cleared")
	}
	if len(*seen) != 0 {
		t.Fatalf("clearing asked the model for something: %d calls", len(*seen))
	}
	if after := projectedTokens(entries); after >= before {
		t.Fatalf("nothing was freed: %d → %d", before, after)
	}
	if got := a.store.Entries(s.ID)[len(entries)-1]; got.EventKind != trimEventKind || got.TokensBefore != before {
		t.Fatalf("the trim does not say what it did: %+v", got)
	}
}

// When clearing results is not enough — the bulk is what was said, not what was
// fetched — a summary is written as before.
func TestSummarisesWhenClearingToolResultsIsNotEnough(t *testing.T) {
	a := newTestApp(t)
	srv, _ := recordingModel(t, "## Decisions\n- fibre only")
	a.or = NewOpenRouter("test-key")
	a.or.base = srv.URL
	s, _ := a.NewSession(SessionConfig{Model: "test/model"}, "")
	s.CompactAtTokens = 3000
	s.KeepVerbatimTokens = 500
	_ = a.store.PutSession(s)
	growWithTalk(t, a, s, 12)

	a.maybeCompact(context.Background(), s)

	if newestCompaction(a.store.Entries(s.ID)) < 0 {
		t.Fatal("no summary was written for a conversation that is all talk")
	}
}

// A conversation that has already compacted can be trimmed again: a compaction
// keeps only what is numbered after it, so the trim must be measured as it will
// be written, after everything.
func TestAFurtherTrimIsPlannedAfterACompaction(t *testing.T) {
	big, _ := json.Marshal(map[string]any{"content": strings.Repeat("page text ", 500)})
	entries := []Entry{
		{Seq: 1, Type: "message", Role: "user", Text: "old"},
		{Seq: 2, Type: "compaction", CoversThrough: 1, Text: "summary"},
	}
	seq := 3
	for i := 0; i < 8; i++ {
		entries = append(entries,
			Entry{Seq: seq, Type: "message", Role: "user", Text: "next"},
			Entry{Seq: seq + 1, Type: "message", Role: "assistant", ToolCalls: []ToolCall{{ID: "c", Name: "t", Arguments: "{}"}}},
			Entry{Seq: seq + 2, Type: "message", Role: "tool", ToolCallID: "c", ToolName: "t", ToolResult: big})
		seq += 3
	}
	tr, ok := planTrim(entries, 500, 20000)
	if !ok {
		t.Fatal("no trim was planned for a conversation that has compacted before")
	}
	if tr.TokensAfter >= tr.TokensBefore {
		t.Fatalf("the trim frees nothing: %d → %d", tr.TokensBefore, tr.TokensAfter)
	}
}

// A fork's copy is renumbered, and a trim's range moves with it.
func TestAForkMovesATrimsRangeWithTheCopy(t *testing.T) {
	copied := []Entry{
		{Seq: 4, Type: "message", Role: "user"},
		{Seq: 5, Type: "message", Role: "tool"},
		{Seq: 6, Type: "event", EventKind: trimEventKind, CoversThrough: 5},
	}
	renumberCovers(copied, 10)
	if copied[2].CoversThrough != 11 {
		t.Fatalf("the trim covers through %d in the copy; want 11", copied[2].CoversThrough)
	}
}
