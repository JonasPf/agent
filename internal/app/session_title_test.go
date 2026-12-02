package app

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

// titleModel answers a conversation's turns with a plain reply and the titler
// with whatever the test gives it, and keeps the titler's request to read what
// it was sent. The two are told apart by their instruction: they run side by
// side, so neither arrives at a known position.
func titleModel(t *testing.T, title func(w http.ResponseWriter)) (*httptest.Server, func() ChatRequest) {
	t.Helper()
	return modelServer(t, func(w http.ResponseWriter, _ *http.Request) { streamText(w, "Done.") }, title)
}

func modelServer(t *testing.T, turn func(http.ResponseWriter, *http.Request), title func(w http.ResponseWriter)) (*httptest.Server, func() ChatRequest) {
	t.Helper()
	var mu sync.Mutex
	var titled ChatRequest
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if strings.Contains(string(body), "You name conversations.") {
			mu.Lock()
			_ = json.Unmarshal(body, &titled)
			mu.Unlock()
			title(w)
			return
		}
		turn(w, r)
	}))
	t.Cleanup(srv.Close)
	return srv, func() ChatRequest {
		mu.Lock()
		defer mu.Unlock()
		return titled
	}
}

func streamText(w http.ResponseWriter, text string) {
	w.Header().Set("Content-Type", "text/event-stream")
	chunk, _ := json.Marshal(map[string]any{"choices": []any{map[string]any{
		"delta": map[string]any{"content": text}}}})
	fmt.Fprintf(w, "data: %s\n\n", chunk)
	fmt.Fprint(w, "data: [DONE]\n\n")
}

// titleApp is an app on the stand-in model, with one new conversation.
func titleApp(t *testing.T, srv *httptest.Server) (*App, *Session) {
	t.Helper()
	a := newTestApp(t)
	a.or = NewOpenRouter("test-key")
	a.or.base = srv.URL
	return a, newSession(t, a)
}

func sayTo(t *testing.T, a *App, sessionID, text string) {
	t.Helper()
	body, _ := json.Marshal(map[string]string{"text": text})
	req := httptest.NewRequest("POST", "/sessions/"+sessionID+"/messages", strings.NewReader(string(body)))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	a.routes().ServeHTTP(w, req)
	if w.Code >= 300 {
		t.Fatalf("send: status %d (%s)", w.Code, w.Body.String())
	}
}

// firstTurn sends a new conversation its first message over the API and waits
// for the turn and its title to finish.
func firstTurn(t *testing.T, srv *httptest.Server, text string) (*App, *Session) {
	t.Helper()
	a, s := titleApp(t, srv)
	sayTo(t, a, s.ID, text)
	settle(t, a, s.ID)
	return a, s
}

const voiceoverRequest = "Make a voiceover for this clip\n\nAttached: clip.mov"

// "A title names the conversation and is never the model's answer to it": a
// first message that reads as a request reached the titler as one, and the
// model's refusal to carry it out became the conversation's name.
func TestATitleIsNeverTheModelsAnswerToTheMessage(t *testing.T) {
	srv, _ := titleModel(t, func(w http.ResponseWriter) {
		streamText(w, "I can't help with this request as stated. I'm not able to:\n- open attachments")
	})
	a, s := firstTurn(t, srv, voiceoverRequest)
	if got, want := sessionTitle(t, a, s.ID), "Make a voiceover for this clip"; got != want {
		t.Errorf("title = %q, want the message's first line %q", got, want)
	}
}

// The titler is told what to do by the system and handed the message as the
// thing to name, so the operator's words are never the instruction it follows.
func TestTheTitlerIsHandedTheMessageToName(t *testing.T) {
	srv, sent := titleModel(t, func(w http.ResponseWriter) { streamText(w, "Voiceover for a clip") })
	firstTurn(t, srv, voiceoverRequest)
	req := sent()
	if len(req.Messages) != 2 {
		t.Fatalf("the titler was sent %d messages, want an instruction and the message to name", len(req.Messages))
	}
	instruction, named := req.Messages[0], req.Messages[1]
	if instruction.Role != "system" {
		t.Errorf("the instruction travels as %q, want system", instruction.Role)
	}
	text, _ := named.Content.(string)
	if named.Role != "user" || !strings.Contains(text, voiceoverRequest) {
		t.Errorf("the message to name is %s %q, want a user message carrying %q", named.Role, text, voiceoverRequest)
	}
	if strings.Contains(text, "six words") {
		t.Errorf("the instruction is in the message to name: %q", text)
	}
}

// A title that fits is kept as the model wrote it.
func TestAShortTitleIsKept(t *testing.T) {
	srv, _ := titleModel(t, func(w http.ResponseWriter) { streamText(w, "Voiceover for a clip") })
	a, s := firstTurn(t, srv, voiceoverRequest)
	if got := sessionTitle(t, a, s.ID); got != "Voiceover for a clip" {
		t.Errorf("title = %q, want the model's %q", got, "Voiceover for a clip")
	}
}

// A title call that fails leaves the message's first line as the title, and
// leaves the agent running: the answer it failed to get is not read.
func TestAFailedTitleFallsBackToTheMessage(t *testing.T) {
	srv, _ := titleModel(t, func(w http.ResponseWriter) {
		http.Error(w, `{"error":{"message":"no such model"}}`, http.StatusBadRequest)
	})
	a, s := firstTurn(t, srv, voiceoverRequest)
	if got, want := sessionTitle(t, a, s.ID), "Make a voiceover for this clip"; got != want {
		t.Errorf("title = %q, want the message's first line %q", got, want)
	}
}

// "A session is titled while its first turn runs": a turn of forty rounds left
// the conversation "New session" for as long as it lasted.
func TestATitleArrivesWhileTheFirstTurnIsStillRunning(t *testing.T) {
	release := make(chan struct{})
	srv, _ := modelServer(t, func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-release:
		case <-r.Context().Done():
		}
		streamText(w, "Done.")
	}, func(w http.ResponseWriter) { streamText(w, "Voiceover for a clip") })
	a, s := titleApp(t, srv)
	sayTo(t, a, s.ID, voiceoverRequest)

	deadline := time.Now().Add(3 * time.Second)
	for sessionTitle(t, a, s.ID) != "Voiceover for a clip" && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	got, busy := sessionTitle(t, a, s.ID), a.Busy(s.ID)
	close(release)
	settle(t, a, s.ID)
	if got != "Voiceover for a clip" || !busy {
		t.Errorf("during the first turn: title = %q, working = %v; want the title while it works", got, busy)
	}
}

// A first turn that fails still leaves a named conversation.
func TestAConversationWhoseFirstTurnFailsIsTitled(t *testing.T) {
	srv, _ := modelServer(t, func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, `{"error":{"message":"no such model"}}`, http.StatusBadRequest)
	}, func(w http.ResponseWriter) { streamText(w, "Voiceover for a clip") })
	a, s := firstTurn(t, srv, voiceoverRequest)
	if got := sessionTitle(t, a, s.ID); got != "Voiceover for a clip" {
		t.Errorf("title = %q after a failed first turn, want %q", got, "Voiceover for a clip")
	}
}

// One left untitled — by a restart, or before titles stopped waiting for the
// turn — is named at its next message, from its first.
func TestAnUntitledConversationIsTitledFromItsFirstMessageAtTheNext(t *testing.T) {
	srv, sent := titleModel(t, func(w http.ResponseWriter) { streamText(w, "Voiceover for a clip") })
	a, s := titleApp(t, srv)
	a.append(s.ID, Entry{Type: "message", Role: "user", Text: voiceoverRequest})
	sayTo(t, a, s.ID, "and what about now?")
	settle(t, a, s.ID)
	if got := sessionTitle(t, a, s.ID); got != "Voiceover for a clip" {
		t.Errorf("title = %q, want %q", got, "Voiceover for a clip")
	}
	req := sent()
	if len(req.Messages) != 2 {
		t.Fatalf("the titler was sent %d messages, want 2", len(req.Messages))
	}
	if text, _ := req.Messages[1].Content.(string); !strings.Contains(text, voiceoverRequest) {
		t.Errorf("the titler was sent %q, want the first message", text)
	}
}

// Stopping a first turn stops its title call with it, and the conversation is
// named after the message.
func TestAConversationWhoseFirstTurnIsStoppedIsTitled(t *testing.T) {
	hold := func(w http.ResponseWriter, r *http.Request) { <-r.Context().Done() }
	var mu sync.Mutex
	asked := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.ReadAll(r.Body)
		mu.Lock()
		asked++
		mu.Unlock()
		hold(w, r)
	}))
	t.Cleanup(srv.Close)
	a, s := titleApp(t, srv)
	sayTo(t, a, s.ID, voiceoverRequest)
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		n := asked
		mu.Unlock()
		if n == 2 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	callAPI(t, a, "POST", "/sessions/"+s.ID+"/cancel", nil)
	settle(t, a, s.ID)
	if got, want := sessionTitle(t, a, s.ID), "Make a voiceover for this clip"; got != want {
		t.Errorf("title = %q after a stopped first turn, want %q", got, want)
	}
}
