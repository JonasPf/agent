package app

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
)

// promptsApp is an agent with the rich and shell bundles, on a model that
// answers "Done.", and a conversation with the tools given, or all of them.
func promptsApp(t *testing.T, tools []string) (*App, *Session) {
	t.Helper()
	bundles := t.TempDir()
	writeBundle(t, bundles, "rich", richManifest)
	writeBundle(t, bundles, "shell", shellManifest)
	a, failures := bundleApp(t, bundles)
	if len(failures) > 0 {
		t.Fatalf("the bundles did not load: %+v", failures)
	}
	srv := scriptedModel(t, toolStep{text: "Done."})
	a.or.base = srv.URL
	s, _ := a.NewSession(SessionConfig{Model: "test/model", EnabledTools: tools}, "")
	return a, s
}

type listedPrompt struct {
	Server      string `json:"server"`
	Name        string `json:"name"`
	Title       string `json:"title"`
	Description string `json:"description"`
	Arguments   []struct {
		Name        string `json:"name"`
		Description string `json:"description"`
		Required    bool   `json:"required"`
	} `json:"arguments"`
}

func listPrompts(t *testing.T, a *App, s *Session) []listedPrompt {
	t.Helper()
	w := callAPI(t, a, "GET", "/sessions/"+s.ID+"/prompts", nil)
	if w.Code != http.StatusOK {
		t.Fatalf("listing prompts = %d %s", w.Code, w.Body)
	}
	var out struct {
		Prompts []listedPrompt `json:"prompts"`
	}
	_ = json.Unmarshal(w.Body.Bytes(), &out)
	return out.Prompts
}

// "A conversation lists the prompts of its plugins whose servers offer them,
// each with its plugin, description and arguments. Completing an argument
// asks its server for values. Using a prompt with its arguments sends what
// its server makes of them as the operator's message, and the turn goes on
// from it; a prompt of several messages says whose each is, and a resource in
// it is its text."
func TestAConversationsPluginsPromptsAreListedCompletedAndUsed(t *testing.T) {
	a, s := promptsApp(t, nil)
	prompts := listPrompts(t, a, s)
	var summarize *listedPrompt
	for i, p := range prompts {
		if p.Server != "rich" {
			t.Errorf("a plugin that offers no prompts is listed: %+v", p)
		}
		if p.Name == "summarize" {
			summarize = &prompts[i]
		}
	}
	if len(prompts) != 2 || summarize == nil || summarize.Title != "Summarize" ||
		summarize.Description != "Summarize what is known about a topic." || len(summarize.Arguments) != 2 ||
		summarize.Arguments[0].Name != "topic" || !summarize.Arguments[0].Required || summarize.Arguments[1].Required {
		t.Fatalf("prompts = %+v, want rich's two, summarize with a required topic", prompts)
	}

	w := callAPI(t, a, "POST", "/sessions/"+s.ID+"/prompts/complete", map[string]any{"server": "rich", "name": "summarize",
		"argument": "topic", "value": "ap"})
	var done struct {
		Values []string `json:"values"`
	}
	_ = json.Unmarshal(w.Body.Bytes(), &done)
	if w.Code != http.StatusOK || strings.Join(done.Values, ",") != "apples,apricots" {
		t.Errorf("completing ap = %d %s, want apples and apricots", w.Code, w.Body)
	}

	w = callAPI(t, a, "POST", "/sessions/"+s.ID+"/prompts/use", map[string]any{"server": "rich", "name": "summarize",
		"arguments": map[string]string{"topic": "apples", "length": "2"}})
	if w.Code != http.StatusOK {
		t.Fatalf("using summarize = %d %s", w.Code, w.Body)
	}
	settle(t, a, s.ID)
	var said, answered bool
	for _, e := range a.store.Entries(s.ID) {
		said = said || e.Role == "user" && e.Text == "Summarize what you know about apples in 2 sentences."
		answered = answered || e.Role == "assistant" && e.Text == "Done."
	}
	if !said || !answered {
		t.Errorf("after using summarize: said %v, answered %v:\n%+v", said, answered, a.store.Entries(s.ID))
	}

	if w := callAPI(t, a, "POST", "/sessions/"+s.ID+"/prompts/use", map[string]any{"server": "rich", "name": "review"}); w.Code != http.StatusOK {
		t.Fatalf("using review = %d %s", w.Code, w.Body)
	}
	settle(t, a, s.ID)
	var review string
	for _, e := range a.store.Entries(s.ID) {
		if e.Role == "user" && strings.Contains(e.Text, "Review these notes.") {
			review = e.Text
		}
	}
	for _, want := range []string{"[user]", "Review these notes.", "a note", "[assistant]", "I will read them closely."} {
		if !strings.Contains(review, want) {
			t.Errorf("review was sent as %q, want %q in it", review, want)
		}
	}
}

// "A prompt is not used without the arguments it requires, nor one the
// conversation's plugins do not offer; a conversation without the plugin's
// tools lists none of its prompts."
func TestAPromptIsUsedOnlyAsItsServerOffersIt(t *testing.T) {
	a, s := promptsApp(t, nil)
	before := len(a.store.Entries(s.ID))
	for _, c := range []struct {
		body map[string]any
		code int
	}{
		{map[string]any{"server": "rich", "name": "summarize", "arguments": map[string]string{"length": "2"}}, http.StatusBadRequest},
		{map[string]any{"server": "rich", "name": "nothing"}, http.StatusNotFound},
		{map[string]any{"server": "shell", "name": "summarize"}, http.StatusNotFound},
	} {
		if w := callAPI(t, a, "POST", "/sessions/"+s.ID+"/prompts/use", c.body); w.Code != c.code {
			t.Errorf("using %v = %d %s, want %d", c.body, w.Code, w.Body, c.code)
		}
	}
	if after := len(a.store.Entries(s.ID)); after != before {
		t.Errorf("a prompt that was refused wrote %d entries", after-before)
	}

	without, ws := promptsApp(t, []string{"sh"})
	if prompts := listPrompts(t, without, ws); len(prompts) != 0 {
		t.Errorf("a conversation without rich's tools lists %+v", prompts)
	}
	if w := callAPI(t, without, "POST", "/sessions/"+ws.ID+"/prompts/use", map[string]any{"server": "rich", "name": "review"}); w.Code != http.StatusNotFound {
		t.Errorf("using a prompt of a plugin the conversation does not have = %d, want 404", w.Code)
	}
}
