package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// maxUpload is the largest file a session may hold. An archive carries a whole
// working directory and its transcript, so maxArchive has to be larger than
// that, or a session exported from the files screen could not be imported back.
// A request adds a multipart boundary and part headers around what it carries;
// uploadEnvelope is room for those, so that a file of exactly the limit is not
// refused for its wrapping. What the file itself weighs is still counted as it
// is written.
const (
	maxUpload      = 250 << 20
	maxArchive     = 2 * maxUpload
	uploadEnvelope = 64 << 10
)

func (a *App) routes() http.Handler {
	mux := http.NewServeMux()

	mux.HandleFunc("GET /sessions", a.hSessions)
	mux.HandleFunc("POST /sessions", a.hCreateSession)
	mux.HandleFunc("GET /sessions/{id}", a.hSession)
	mux.HandleFunc("PATCH /sessions/{id}", a.hPatchSession)
	mux.HandleFunc("DELETE /sessions/{id}", a.hDeleteSession)
	mux.HandleFunc("GET /sessions/{id}/transcript", a.hTranscript)
	mux.HandleFunc("POST /sessions/{id}/messages", a.hSendMessage)
	mux.HandleFunc("POST /sessions/{id}/cancel", a.hCancel)
	mux.HandleFunc("POST /sessions/{id}/fork", a.hFork)
	mux.HandleFunc("POST /sessions/{id}/compact", a.hCompact)
	mux.HandleFunc("PUT /sessions/{id}/compaction", a.hEditCompaction)
	mux.HandleFunc("POST /sessions/{id}/revert", a.hRevert)
	mux.HandleFunc("POST /sessions/{id}/read", a.hMarkRead)
	mux.HandleFunc("GET /sessions/{id}/files", a.hSessionFiles)
	mux.HandleFunc("POST /sessions/{id}/files", a.hUpload)
	mux.HandleFunc("GET /sessions/{id}/files/{path...}", a.hSessionFile)
	mux.HandleFunc("DELETE /sessions/{id}/files/{path...}", a.hDeleteSessionFile)
	mux.HandleFunc("GET /sessions/{id}/export", a.hExportSession)
	mux.HandleFunc("POST /sessions/import", a.hImportSession)
	mux.HandleFunc("GET /sessions/{id}/apps/{seq}", a.hApp)
	mux.HandleFunc("POST /sessions/{id}/apps/{seq}/call", a.hAppCall)
	mux.HandleFunc("POST /sessions/{id}/questions/{call}", a.hAnswerQuestion)
	mux.HandleFunc("GET /search", a.hSearch)

	mux.HandleFunc("GET /jobs", a.hJobs)
	mux.HandleFunc("POST /jobs", a.hCreateJob)
	mux.HandleFunc("GET /jobs/{id}", a.hJob)
	mux.HandleFunc("GET /jobs/{id}/runs", a.hJobRuns)
	mux.HandleFunc("PATCH /jobs/{id}", a.hPatchJob)
	mux.HandleFunc("DELETE /jobs/{id}", a.hDeleteJob)
	mux.HandleFunc("DELETE /jobs", a.hClearJobs)

	mux.HandleFunc("GET /tools", a.hTools)
	mux.HandleFunc("POST /tools/reload", a.hReload)

	mux.HandleFunc("GET /plugins", a.hPlugins)
	mux.HandleFunc("POST /plugins", a.hInstallPlugin)
	mux.HandleFunc("POST /plugins/inspect", a.hInspectPlugin)
	mux.HandleFunc("POST /plugins/remote", a.hAddRemote)
	mux.HandleFunc("POST /plugins/{name}/signin", a.hSignIn)
	mux.HandleFunc("GET /oauth/callback", a.hOAuthCallback)
	mux.HandleFunc("GET /plugins/{name}/resources", a.hPluginResources)
	mux.HandleFunc("GET /sessions/{id}/prompts", a.hSessionPrompts)
	mux.HandleFunc("POST /sessions/{id}/prompts/complete", a.hCompletePrompt)
	mux.HandleFunc("POST /sessions/{id}/prompts/use", a.hUsePrompt)
	mux.HandleFunc("GET /plugins/{name}/resources/read", a.hReadPluginResource)
	mux.HandleFunc("PUT /plugins/{name}/config", a.hConfigurePlugin)
	mux.HandleFunc("DELETE /plugins/{name}", a.hDeletePlugin)

	mux.HandleFunc("GET /skills", a.hSkills)
	mux.HandleFunc("POST /skills", a.hSaveSkill)
	mux.HandleFunc("POST /skills/install", a.hInstallSkill)
	mux.HandleFunc("GET /skills/{name}", a.hSkill)
	mux.HandleFunc("PUT /skills/{name}", a.hSaveSkill)
	mux.HandleFunc("DELETE /skills/{name}", a.hDeleteSkill)

	mux.HandleFunc("GET /personas", a.hPersonas)
	mux.HandleFunc("POST /personas", a.hSavePersona)
	mux.HandleFunc("GET /personas/{name}", a.hPersona)
	mux.HandleFunc("PUT /personas/{name}", a.hSavePersona)
	mux.HandleFunc("DELETE /personas/{name}", a.hDeletePersona)

	mux.HandleFunc("GET /models", a.hModels)
	mux.HandleFunc("GET /preferences", a.hPreferences)
	mux.HandleFunc("PUT /preferences/accent", a.hSetAccent)
	mux.HandleFunc("GET /metrics", a.hMetrics)
	mux.HandleFunc("GET /push", a.hPush)
	mux.HandleFunc("POST /push/devices", a.hRegisterPush)
	mux.HandleFunc("DELETE /push/devices/{id}", a.hForgetPush)
	mux.HandleFunc("POST /push/test", a.hTestPush)
	mux.HandleFunc("GET /status", a.hStatus)
	mux.HandleFunc("GET /version", a.hVersion)
	mux.HandleFunc("/ws", a.handleWS)

	mux.Handle("/", revalidated(http.FileServer(http.Dir(a.cfg.WebDir))))
	return compressed(ownSite(mux))
}

// revalidated makes the browser ask before reusing an interface asset. The
// scripts have no version in their URLs, so a heuristically cached app.js runs
// against markup it no longer matches — which fails silently, looking like a bug
// in the page rather than a stale copy of it. no-cache still allows a 304, so
// an unchanged asset costs one conditional request.
func revalidated(h http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-cache")
		h.ServeHTTP(w, r)
	})
}

// The interface ships its serif as woff2, which the standard library's table
// of types does not name; served without a type, a browser that checks would
// refuse it.
func init() { _ = mime.AddExtensionType(".woff2", "font/woff2") }

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func fail(w http.ResponseWriter, code int, format string, args ...any) {
	writeJSON(w, code, map[string]string{"error": fmt.Sprintf(format, args...)})
}

func readJSON(r *http.Request, v any) error {
	return json.NewDecoder(io.LimitReader(r.Body, 1<<24)).Decode(v)
}

// enrich fills the derived fields the interface shows, for one session asked
// about on its own: what it holds on disk is measured now.
func (a *App) enrich(s *Session) *Session {
	jobs := -1
	if js, err := a.store.SessionJobs(s.ID); err == nil {
		jobs = len(js)
	}
	return a.derive(s, jobs, true)
}

// derive fills the derived fields. jobs is the session's job count, or -1 when
// it could not be read.
func (a *App) derive(s *Session, jobs int, fresh bool) *Session {
	out := *s
	entries := a.store.Entries(s.ID)
	out.EntryCount = len(entries)
	out.Unread = unreadAfter(entries, s.ReadThrough)
	out.ContextUsed = a.contextUsed(s.ID, entries)
	out.DiskBytes = a.sessionDiskBytes(s.ID, fresh)
	if fresh {
		// Only for the one session a page opens: the list would read every
		// session's snapshot directory on every count that moved.
		out.Snapshots = a.snapshotSeqs(s.ID)
	}
	if jobs >= 0 {
		out.JobCount = jobs
	}
	if s.PromptTokens > 0 {
		out.CacheHitRate = float64(s.CachedTokens) / float64(s.PromptTokens)
	}
	out.WorkingSeconds = a.workingSeconds(s.ID)
	return &out
}

// hSessions is the list every page reads whenever a count it shows moves, so it
// counts every session's jobs in one query and reads what each holds on disk
// from what is kept rather than walking every directory each time.
func (a *App) hSessions(w http.ResponseWriter, r *http.Request) {
	all := a.store.Sessions()
	counts, err := a.store.JobCounts()
	out := make([]*Session, 0, len(all))
	for _, s := range all {
		jobs := counts[s.ID]
		if err != nil {
			jobs = -1
		}
		out = append(out, a.derive(s, jobs, false))
	}
	writeJSON(w, 200, out)
}

// optionalSet is a set of names as it arrives over the wire, with three states
// a plain []string cannot hold apart: absent, meaning inherit; null, meaning
// every one of them; or a list, meaning exactly those.
type optionalSet struct {
	set     []string
	present bool
}

func (o *optionalSet) UnmarshalJSON(b []byte) error {
	o.present = true
	if string(b) == "null" {
		o.set = nil
		return nil
	}
	return json.Unmarshal(b, &o.set)
}

// configRequest is a session configuration as requested. Layering it over a base
// is what makes a rotation that changes one field keep the rest.
type configRequest struct {
	Model         string      `json:"model"`
	EnabledTools  optionalSet `json:"enabled_tools"`
	EnabledSkills optionalSet `json:"enabled_skills"`
	// Persona is a pointer for the same reason the sets carry a presence flag:
	// absent means inherit, and the zero value is a choice somebody may have
	// made.
	Persona *string `json:"persona"`
}

func (c configRequest) applyTo(base SessionConfig) SessionConfig {
	if c.Model != "" {
		base.Model = c.Model
	}
	if c.Persona != nil {
		base.Persona = *c.Persona
	}
	if c.EnabledTools.present {
		base.EnabledTools = c.EnabledTools.set
	}
	if c.EnabledSkills.present {
		base.EnabledSkills = c.EnabledSkills.set
	}
	return base
}

// startRequest is what a conversation can be started or forked with beside its
// configuration: everything else about it that can be set, so that nothing has
// to be set from its details afterwards.
type startRequest struct {
	Title              *string            `json:"title"`
	CompactAtTokens    *int               `json:"compact_at_tokens"`
	KeepVerbatimTokens *int               `json:"keep_verbatim_tokens"`
	Env                map[string]*string `json:"env"`
}

// check refuses a start that could not be applied, before anything is created.
// compactAt and keep are what the conversation would start with otherwise.
func (st startRequest) check(compactAt, keep int) error {
	if st.CompactAtTokens != nil || st.KeepVerbatimTokens != nil {
		if st.CompactAtTokens != nil {
			compactAt = *st.CompactAtTokens
		}
		if st.KeepVerbatimTokens != nil {
			keep = *st.KeepVerbatimTokens
		}
		if err := checkThresholds(compactAt, keep); err != nil {
			return err
		}
	}
	return checkEnvChange(st.Env)
}

// applyStart gives a conversation just created what it was started with. A
// blank title is no title, and the one it has stands: generated later for a
// new conversation, the origin's for a fork.
func (a *App) applyStart(id string, st startRequest) (*Session, error) {
	title := ""
	if st.Title != nil {
		title = strings.TrimSpace(*st.Title)
	}
	if _, err := a.store.UpdateSession(id, func(x *Session) {
		if title != "" {
			x.Title = title
		}
		if st.CompactAtTokens != nil {
			x.CompactAtTokens = *st.CompactAtTokens
		}
		if st.KeepVerbatimTokens != nil {
			x.KeepVerbatimTokens = *st.KeepVerbatimTokens
		}
	}); err != nil {
		return nil, err
	}
	if _, err := a.store.ChangeSessionEnv(id, st.Env); err != nil {
		return nil, err
	}
	return a.store.Session(id), nil
}

// readStart decodes a body that may be empty, refusing one that is not JSON
// rather than starting something other than what was asked for.
func readStart(r *http.Request, v any) error {
	if err := readJSON(r, v); err != nil && !errors.Is(err, io.EOF) {
		return err
	}
	return nil
}

func (a *App) hCreateSession(w http.ResponseWriter, r *http.Request) {
	var in struct {
		configRequest
		startRequest
		From string `json:"from"`
	}
	if err := readStart(r, &in); err != nil {
		fail(w, 400, "%v", err)
		return
	}
	var seed *Session
	if in.From != "" {
		seed = a.store.Session(in.From)
	}
	from := ""
	if seed != nil {
		from = seed.ID
	}
	if err := in.startRequest.check(a.defaultThresholds()); err != nil {
		fail(w, 400, "%v", err)
		return
	}
	s, err := a.NewSession(in.applyTo(a.baseConfig(seed)), from)
	if err != nil {
		fail(w, 500, "%v", err)
		return
	}
	if s, err = a.applyStart(s.ID, in.startRequest); err != nil {
		fail(w, 500, "%v", err)
		return
	}
	// Naming a model for a new conversation is choosing it, so the next one
	// starts there too.
	a.rememberModel(in.Model)
	a.hub.Broadcast(wsEvent{Kind: "sessions"})
	writeJSON(w, 201, a.enrich(s))
}

func (a *App) hSession(w http.ResponseWriter, r *http.Request) {
	s := a.store.Session(r.PathValue("id"))
	if s == nil {
		fail(w, 404, "no such session")
		return
	}
	// No redirection: a session is never superseded, so an identifier always
	// addresses the conversation it named.
	writeJSON(w, 200, map[string]any{"session": a.enrich(s)})
}

func (a *App) hPatchSession(w http.ResponseWriter, r *http.Request) {
	s := a.store.Session(r.PathValue("id"))
	if s == nil {
		fail(w, 404, "no such session")
		return
	}
	var in struct {
		Title         *string     `json:"title"`
		Model         *string     `json:"model"`
		EnabledTools  optionalSet `json:"enabled_tools"`
		EnabledSkills optionalSet `json:"enabled_skills"`
		Persona       *string     `json:"persona"`
		// The thresholds are how the conversation is kept, not what it is: no
		// prompt reads them, so they can change at any point in its life. Nor
		// does any prompt read the variables, which reach the next tool call.
		CompactAtTokens    *int               `json:"compact_at_tokens"`
		KeepVerbatimTokens *int               `json:"keep_verbatim_tokens"`
		Env                map[string]*string `json:"env"`
	}
	if err := readJSON(r, &in); err != nil {
		fail(w, 400, "%v", err)
		return
	}
	// Everything that can refuse the request is decided before anything is
	// applied, so a refused request changes nothing — not even the part of it
	// that would have been allowed on its own.
	if in.Model != nil || in.EnabledTools.present || in.EnabledSkills.present || in.Persona != nil {
		// A configuration is chosen before the session exists and fixed once it
		// does. There is one answer here, not two. The persona is part of it: it
		// is a section of the prompt, and the prompt is written once.
		fail(w, 409, "a session's model, tools, skills, and persona are fixed for its life; "+
			"POST /sessions/%s/fork to copy this conversation into a new session under a new configuration", s.ID)
		return
	}
	compactAt, keep := s.CompactAtTokens, s.KeepVerbatimTokens
	thresholds := in.CompactAtTokens != nil || in.KeepVerbatimTokens != nil
	if in.CompactAtTokens != nil {
		compactAt = *in.CompactAtTokens
	}
	if in.KeepVerbatimTokens != nil {
		keep = *in.KeepVerbatimTokens
	}
	if thresholds {
		if err := checkThresholds(compactAt, keep); err != nil {
			fail(w, 400, "%v", err)
			return
		}
	}
	if err := checkEnvChange(in.Env); err != nil {
		fail(w, 400, "%v", err)
		return
	}
	// A conversation with no title is harder to find again than one whose
	// title has gone stale, so a blank is not a rename.
	var title string
	if in.Title != nil {
		if title = strings.TrimSpace(*in.Title); title == "" {
			fail(w, 400, "a title cannot be blank")
			return
		}
	}

	updated, err := a.store.UpdateSession(s.ID, func(x *Session) {
		if in.Title != nil {
			x.Title = title
		}
		if thresholds {
			x.CompactAtTokens, x.KeepVerbatimTokens = compactAt, keep
		}
	})
	if err != nil {
		fail(w, 404, "%v", err)
		return
	}
	if len(in.Env) > 0 {
		before, err := a.store.ChangeSessionEnv(s.ID, in.Env)
		if err != nil {
			fail(w, 500, "%v", err)
			return
		}
		// Written where it happened, by name: what the next tool call can reach
		// changed, and the conversation is where that is looked for.
		if text := describeEnvChange(before, in.Env); text != "" {
			a.appendEvent(s.ID, Entry{EventKind: "env", Text: text})
		}
		updated = a.store.Session(s.ID)
	}
	a.hub.Broadcast(wsEvent{Kind: "sessions"})
	writeJSON(w, 200, a.enrich(updated))
}

func (a *App) hDeleteSession(w http.ResponseWriter, r *http.Request) {
	if err := a.DeleteSession(r.PathValue("id")); err != nil {
		fail(w, 500, "%v", err)
		return
	}
	a.hub.Broadcast(wsEvent{Kind: "sessions"})
	w.WriteHeader(204)
}

func (a *App) hTranscript(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if a.store.Session(id) == nil {
		fail(w, 404, "no such session")
		return
	}
	entries := a.store.Entries(id)
	// A page catching up asks from the index after the last entry it holds. One
	// already up to date asks from the end, and is owed nothing, not everything.
	if from := r.URL.Query().Get("from"); from != "" {
		n, _ := strconv.Atoi(from)
		if n > len(entries) {
			n = len(entries)
		}
		if n > 0 {
			entries = entries[n:]
		}
	}
	writeJSON(w, 200, entries)
}

func (a *App) hSendMessage(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Text string `json:"text"`
	}
	if err := readJSON(r, &in); err != nil {
		fail(w, 400, "%v", err)
		return
	}
	if strings.TrimSpace(in.Text) == "" {
		fail(w, 400, "text is required")
		return
	}
	if err := a.SendUserMessage(r.PathValue("id"), in.Text); err != nil {
		fail(w, 404, "%v", err)
		return
	}
	w.WriteHeader(202)
}

// hCancel stops the turn a session is running. A turn runs for as long as its
// work takes, so this is how one that is going nowhere is ended.
func (a *App) hCancel(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if a.store.Session(id) == nil {
		fail(w, 404, "no such session")
		return
	}
	if !a.StopTurn(id) {
		fail(w, 409, "this conversation is not working on anything")
		return
	}
	writeJSON(w, 200, map[string]any{"stopped": true})
}

// hFork copies a conversation into a new session. Any configuration field left
// out keeps the origin's, so branching a conversation and changing its
// configuration are the same request.
func (a *App) hFork(w http.ResponseWriter, r *http.Request) {
	s := a.store.Session(r.PathValue("id"))
	if s == nil {
		fail(w, 404, "no such session")
		return
	}
	var in struct {
		configRequest
		startRequest
		// Before is the point to fork from; left out, the whole conversation.
		Before *int `json:"before"`
	}
	if err := readStart(r, &in); err != nil {
		fail(w, 400, "%v", err)
		return
	}
	if err := in.startRequest.check(s.CompactAtTokens, s.KeepVerbatimTokens); err != nil {
		fail(w, 400, "%v", err)
		return
	}
	before := 0
	if in.Before != nil {
		if *in.Before <= 0 {
			fail(w, 400, "before must name an entry: a message that started a turn, or a revert")
			return
		}
		before = *in.Before
	}
	fork, err := a.Fork(s, in.applyTo(s.SessionConfig), before)
	if errors.Is(err, errCannotFork) {
		fail(w, 400, "%v", err)
		return
	}
	if err != nil {
		fail(w, 500, "%v", err)
		return
	}
	if fork, err = a.applyStart(fork.ID, in.startRequest); err != nil {
		fail(w, 500, "%v", err)
		return
	}
	// Forking onto another model is choosing it; a fork that keeps the model
	// says nothing about what the next conversation should run on.
	if in.Model != s.Model {
		a.rememberModel(in.Model)
	}
	writeJSON(w, 201, a.enrich(fork))
}

// hCompact folds a session now rather than at its threshold, for a conversation
// that has grown expensive before it would have folded on its own. It takes its
// place on the session's queue like a message: compaction happens only between
// turns, so one asked for mid-turn folds when that turn ends, and while it runs
// the session is working and can be stopped like any turn.
func (a *App) hCompact(w http.ResponseWriter, r *http.Request) {
	s := a.store.Session(r.PathValue("id"))
	if s == nil {
		fail(w, 404, "no such session")
		return
	}
	done := make(chan error, 1)
	a.enqueue(s.ID, func(ctx context.Context) {
		live := a.store.Session(s.ID)
		if live == nil {
			done <- fmt.Errorf("the session was deleted before it could compact")
			return
		}
		done <- a.Compact(ctx, live)
	})
	err := <-done
	switch {
	case errors.Is(err, errNothingToCompact):
		fail(w, 409, "%v", err)
		return
	case err != nil:
		fail(w, 500, "%v", err)
		return
	}
	writeJSON(w, 200, a.enrich(a.store.Session(s.ID)))
}

// hEditCompaction corrects a summary that left something out. The transcript is
// append-only, so an edit is not a rewrite: it appends a new compaction covering
// the same range, which supersedes the old one because only the newest projects.
// What the summariser originally wrote stays on disk beside the correction.
func (a *App) hEditCompaction(w http.ResponseWriter, r *http.Request) {
	s := a.store.Session(r.PathValue("id"))
	if s == nil {
		fail(w, 404, "no such session")
		return
	}
	var in struct {
		Text string `json:"text"`
	}
	if err := readJSON(r, &in); err != nil || strings.TrimSpace(in.Text) == "" {
		fail(w, 400, "text is required")
		return
	}
	entries := liveEntries(a.store.Entries(s.ID))
	i := newestCompaction(entries)
	if i < 0 {
		fail(w, 409, "this session has not compacted, so there is no summary to edit")
		return
	}
	prev := entries[i]
	a.append(s.ID, Entry{
		Type:          "compaction",
		CoversThrough: prev.CoversThrough,
		Text:          strings.TrimSpace(in.Text),
		FoldedTurns:   prev.FoldedTurns,
		TokensBefore:  prev.TokensBefore,
		TokensAfter:   prev.TokensAfter,
	})
	writeJSON(w, 200, a.enrich(s))
}

// hRevert takes a conversation back to before one of its user messages. Nothing
// is removed: one event is appended and the projection stops sending what it
// took back, which stays on disk and in the index.
func (a *App) hRevert(w http.ResponseWriter, r *http.Request) {
	s := a.store.Session(r.PathValue("id"))
	if s == nil {
		fail(w, 404, "no such session")
		return
	}
	var in struct {
		Seq *int `json:"seq"`
	}
	if err := readJSON(r, &in); err != nil || in.Seq == nil {
		fail(w, 400, "seq is required: the user message to revert to before")
		return
	}
	_, err := a.Revert(s.ID, *in.Seq)
	switch {
	case errors.Is(err, errRevertWhileWorking):
		fail(w, 409, "%v", err)
		return
	case errors.Is(err, errCannotRevert):
		fail(w, 400, "%v", err)
		return
	case err != nil:
		fail(w, 500, "%v", err)
		return
	}
	writeJSON(w, 200, a.enrich(a.store.Session(s.ID)))
}

func (a *App) hMarkRead(w http.ResponseWriter, r *http.Request) {
	s := a.store.Session(r.PathValue("id"))
	if s == nil {
		fail(w, 404, "no such session")
		return
	}
	// Through names the last entry the operator was shown. Without it, the read
	// covers everything there is, which is what a client that cannot say means.
	var in struct {
		Through *int `json:"through"`
	}
	if r.ContentLength != 0 {
		if err := readJSON(r, &in); err != nil && err != io.EOF {
			fail(w, 400, "bad body: %v", err)
			return
		}
	}
	through := 0
	if in.Through != nil {
		through = *in.Through
	} else if entries := a.store.Entries(s.ID); len(entries) > 0 {
		through = entries[len(entries)-1].Seq
	}
	// Every page showing a conversation reads each entry as it arrives, so most
	// reads pass nothing but tool results and clear no count. Only one that
	// does changes what a list shows, and only then are pages sent to read it.
	cleared, _ := a.store.MarkRead(s.ID, through)
	if cleared {
		a.hub.Broadcast(wsEvent{Kind: "sessions"})
	}
	writeJSON(w, 200, map[string]bool{"cleared": cleared})
}

func (a *App) hSearch(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query().Get("q")
	if q == "" {
		fail(w, 400, "q is required")
		return
	}
	limit := 50
	if n, err := strconv.Atoi(r.URL.Query().Get("limit")); err == nil && n > 0 {
		limit = n
	}
	// Scope defaults to nothing here; the caller says what it wants. The tool is
	// where the default-to-this-session rule lives, because it is the tool the
	// model programmes against.
	hits, err := a.store.Search(q, r.URL.Query().Get("session"), limit)
	if err != nil {
		fail(w, 400, "%v", err)
		return
	}
	writeJSON(w, 200, hits)
}

// hJobRuns is a job's own history: every wake, what it did, and when. It is
// the answer to "has this been running?", which used to need reading the
// conversation the job fires into.
func (a *App) hJobRuns(w http.ResponseWriter, r *http.Request) {
	runs, err := a.store.JobRuns(r.PathValue("id"))
	if err != nil {
		fail(w, 500, "%v", err)
		return
	}
	writeJSON(w, 200, runs)
}

// priceJobs attaches each job's estimate. The catalogue call is cached for a
// day and a failure only costs the money figures, so a job list never depends
// on reaching OpenRouter.
func (a *App) priceJobs(ctx context.Context, jobs []*Job) []*Job {
	prices := map[string]float64{}
	// No catalogue is not an error: the token figures stand on their own, and a
	// job list must never fail because a price was unavailable.
	if a.or != nil {
		if models, err := a.or.Models(ctx); err == nil {
			for _, m := range models {
				prices[m.ID] = m.PromptPrice
			}
		}
	}
	out := make([]*Job, 0, len(jobs))
	for _, j := range jobs {
		out = append(out, a.priceJob(j, prices))
	}
	return out
}

func (a *App) priceJob(j *Job, prices map[string]float64) *Job {
	copied := *j
	tokens := 0
	price := 0.0
	if s := a.store.Session(j.SessionID); s != nil {
		// What a wake actually sends is the system prompt plus the conversation.
		// Counting only the conversation would put a new session's cost at zero,
		// when its every turn already carries a few thousand tokens of prompt.
		tokens = a.contextUsed(s.ID, a.store.Entries(s.ID))
		if p, ok := a.promptEntry(s.ID); ok {
			tokens += sectionsTotal(p.Sections)
		}
		price = prices[s.Model]
	}
	est := estimateJob(j.Schedule, j.Check != "", tokens, price)
	copied.Estimate = &est
	return &copied
}

func (a *App) hJobs(w http.ResponseWriter, r *http.Request) {
	jobs, err := a.store.Jobs()
	if err != nil {
		fail(w, 500, "%v", err)
		return
	}
	if sid := r.URL.Query().Get("session_id"); sid != "" {
		var out []*Job
		for _, j := range jobs {
			if j.SessionID == sid {
				out = append(out, j)
			}
		}
		jobs = out
	}
	writeJSON(w, 200, a.priceJobs(r.Context(), jobs))
}

func (a *App) hCreateJob(w http.ResponseWriter, r *http.Request) {
	var spec JobSpec
	if err := readJSON(r, &spec); err != nil {
		fail(w, 400, "%v", err)
		return
	}
	j, err := a.CreateJob(spec)
	if err != nil {
		fail(w, 400, "%v", err)
		return
	}
	writeJSON(w, 201, a.priceJobs(r.Context(), []*Job{j})[0])
}

func (a *App) hJob(w http.ResponseWriter, r *http.Request) {
	j, err := a.store.Job(r.PathValue("id"))
	if err != nil || j == nil {
		fail(w, 404, "no such job")
		return
	}
	writeJSON(w, 200, a.priceJobs(r.Context(), []*Job{j})[0])
}

func (a *App) hPatchJob(w http.ResponseWriter, r *http.Request) {
	j, err := a.store.Job(r.PathValue("id"))
	if err != nil || j == nil {
		fail(w, 404, "no such job")
		return
	}
	var in jobEdit
	if err := readJSON(r, &in); err != nil {
		fail(w, 400, "%v", err)
		return
	}
	if err := a.editJob(j, in); err != nil {
		code := 400
		if errors.Is(err, errJobNotStored) {
			code = 500
		}
		fail(w, code, "%v", err)
		return
	}
	writeJSON(w, 200, a.priceJobs(r.Context(), []*Job{j})[0])
}

// jobEdit is what about a job can be changed; a field left out stays.
type jobEdit struct {
	Schedule    *string `json:"schedule"`
	Check       *string `json:"check"`
	Prompt      *string `json:"prompt"`
	AfterActing *string `json:"after_acting"`
}

// errJobNotStored is an edit that was acceptable and could not be written.
var errJobNotStored = errors.New("the job could not be stored")

// editJob applies an edit to a job and stores it. An edit that is refused
// changes nothing.
func (a *App) editJob(j *Job, in jobEdit) error {
	if in.AfterActing != nil && *in.AfterActing != afterStop && *in.AfterActing != afterContinue {
		return fmt.Errorf("after_acting must be %q or %q", afterStop, afterContinue)
	}
	if in.Schedule != nil {
		next, err := nextRun(*in.Schedule, time.Now())
		if err != nil {
			return err
		}
		j.Schedule, j.NextRunAt = *in.Schedule, next
	}
	if in.Check != nil {
		j.Check = *in.Check
	}
	if in.Prompt != nil {
		j.Prompt = *in.Prompt
	}
	if in.AfterActing != nil {
		j.AfterActing = *in.AfterActing
	}
	if err := a.store.PutJob(j); err != nil {
		return fmt.Errorf("%w: %v", errJobNotStored, err)
	}
	a.hub.Broadcast(wsEvent{Kind: "jobs"})
	return nil
}

func (a *App) hDeleteJob(w http.ResponseWriter, r *http.Request) {
	if err := a.store.DeleteJob(r.PathValue("id")); err != nil {
		fail(w, 500, "%v", err)
		return
	}
	a.hub.Broadcast(wsEvent{Kind: "jobs"})
	w.WriteHeader(204)
}

// hClearJobs deletes finished jobs in one action, so a session that has left a
// row behind every ten minutes can be read again. The state is named by the
// caller and only a finished job is ever deleted: a bare DELETE of the
// collection would otherwise be one keystroke from removing every schedule the
// agent holds, and it is refused instead.
func (a *App) hClearJobs(w http.ResponseWriter, r *http.Request) {
	if status := r.URL.Query().Get("status"); status != jobDone {
		fail(w, 400, "status must be %q: nothing else is deleted in bulk", jobDone)
		return
	}
	n, err := a.store.DeleteJobsByStatus(jobDone, r.URL.Query().Get("session_id"))
	if err != nil {
		fail(w, 500, "%v", err)
		return
	}
	if n > 0 {
		a.hub.Broadcast(wsEvent{Kind: "jobs"})
	}
	writeJSON(w, 200, map[string]int{"deleted": n})
}

func (a *App) hTools(w http.ResponseWriter, r *http.Request) {
	sess := a.store.Session(r.URL.Query().Get("session_id"))
	tools := a.tools.All()
	out := make([]map[string]any, 0, len(tools))
	for _, t := range tools {
		enabled := true
		if sess != nil {
			enabled = sess.toolEnabled(t.Name)
		}
		entry := map[string]any{"name": t.Name, "description": t.Description, "parameters": t.Parameters,
			"sent": t.schema(), "builtin": t.Builtin, "loaded_at": t.LoadedAt,
			"enabled": enabled}
		// A builtin has no manifest, and runs inside the agent rather than in
		// the sandbox, so it has nothing of its own to show.
		if !t.Builtin {
			entry["agent"] = t.Agent
		}
		if t.bundle != nil {
			entry["bundle"] = t.bundle.label()
			// Whether its result opens a page, and whether only a page may
			// call it, in which case the model is not sent it.
			entry["app"] = t.app.URI != ""
			entry["page_only"] = !t.app.forModel
			// What its server says of it, for the operator alone.
			if t.title != "" {
				entry["title"] = t.title
			}
			if len(t.hints) > 0 {
				entry["hints"] = t.hints
			}
		}
		out = append(out, entry)
	}
	// The sandbox is the same for every tool program, so it is said once; each
	// tool's agent block says what its manifest adds.
	writeJSON(w, 200, map[string]any{"tools": out, "sandbox": a.sandbox.Reach(),
		"failures": a.tools.Failures()})
}

func (a *App) hReload(w http.ResponseWriter, r *http.Request) {
	loaded, failures := a.ReloadTools(r.URL.Query().Get("session_id"))
	writeJSON(w, 200, map[string]any{"loaded": loaded, "failures": failures})
}

func (a *App) hSkills(w http.ResponseWriter, r *http.Request) {
	sess := a.store.Session(r.URL.Query().Get("session_id"))
	skills := a.skills.All()
	out := make([]map[string]any, 0, len(skills))
	for _, s := range skills {
		enabled := s.DefaultEnabled
		if sess != nil {
			enabled = a.hasSkill(sess, s)
		}
		out = append(out, map[string]any{"name": s.Name, "description": s.Description,
			"bytes": s.Bytes, "files": 1 + len(s.Files), "default_enabled": s.DefaultEnabled,
			"enabled": enabled, "editable": s.Editable})
	}
	writeJSON(w, 200, map[string]any{"skills": out, "failures": a.skills.Failures()})
}

func (a *App) hSkill(w http.ResponseWriter, r *http.Request) {
	s := a.skills.Get(r.PathValue("name"))
	if s == nil {
		http.NotFound(w, r)
		return
	}
	writeJSON(w, 200, skillDoc(s))
}

// skillDoc is one skill as the interface shows it: its main file as written,
// and every file beside it.
func skillDoc(s *Skill) map[string]any {
	files := s.Files
	if files == nil {
		files = []SkillFile{}
	}
	return map[string]any{"name": s.Name, "description": s.Description,
		"body": s.Body, "source": s.Source, "main": s.Main(), "files": files, "bytes": s.Bytes,
		"default_enabled": s.DefaultEnabled, "editable": s.Editable}
}

// hSaveSkill writes one of the operator's skills. A skill that ships in the
// image is refused rather than copied into the writable root, because the copy
// would shadow the original until the next deployment brought it back.
//
// A saved skill reaches the sessions started after it, not the ones already
// running: a session's skills are fixed from its first turn.
func (a *App) hSaveSkill(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Name           string `json:"name"`
		Description    string `json:"description"`
		Body           string `json:"body"`
		DefaultEnabled *bool  `json:"default_enabled"`
		// Files left out are the files the skill has, so a client that does
		// not know a skill can have them does not delete them by saving.
		Files *[]SkillFile `json:"files"`
	}
	if err := readJSON(r, &in); err != nil {
		fail(w, 400, "%v", err)
		return
	}
	var files []SkillFile
	if name := r.PathValue("name"); name != "" {
		in.Name = name
		if existing := a.skills.Get(name); existing != nil && in.Files == nil {
			files = existing.Files
		}
	} else if a.skills.Get(in.Name) != nil {
		// A POST is a new skill. Under a name already taken it would replace
		// one without a word; a skill is changed by a PUT to its own address.
		fail(w, 409, "a skill named %q already exists; open it to change it, or choose another name", in.Name)
		return
	}
	// A skill nobody chose is in every conversation, so a new one arrives on by
	// default the way a shipped one does.
	on := true
	if in.DefaultEnabled != nil {
		on = *in.DefaultEnabled
	}
	if in.Files != nil {
		files = *in.Files
	}
	if err := a.skills.Save(in.Name, in.Description, in.Body, on, files); err != nil {
		fail(w, 409, "%v", err)
		return
	}
	a.hub.Broadcast(wsEvent{Kind: "skills"})
	s := a.skills.Get(in.Name)
	if s == nil {
		fail(w, 500, "the skill was written but does not load")
		return
	}
	writeJSON(w, 200, skillDoc(s))
}

func (a *App) hDeleteSkill(w http.ResponseWriter, r *http.Request) {
	if err := a.skills.Delete(r.PathValue("name")); err != nil {
		fail(w, 409, "%v", err)
		return
	}
	a.hub.Broadcast(wsEvent{Kind: "skills"})
	w.WriteHeader(204)
}

func (a *App) hPersonas(w http.ResponseWriter, r *http.Request) {
	all := a.personas.All()
	out := make([]map[string]any, 0, len(all))
	for _, p := range all {
		out = append(out, map[string]any{"name": p.Name, "description": p.Description,
			"bytes": p.Bytes, "editable": p.Editable})
	}
	writeJSON(w, 200, map[string]any{"personas": out, "failures": a.personas.Failures()})
}

func (a *App) hPersona(w http.ResponseWriter, r *http.Request) {
	p := a.personas.Get(r.PathValue("name"))
	if p == nil {
		http.NotFound(w, r)
		return
	}
	writeJSON(w, 200, map[string]any{"name": p.Name, "description": p.Description,
		"body": p.Body, "source": p.Source, "editable": p.Editable})
}

// hSavePersona writes one of the operator's personas. The built-in is refused:
// it is the fallback a session with no choice runs on, and it has to stay.
func (a *App) hSavePersona(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Name        string `json:"name"`
		Description string `json:"description"`
		Body        string `json:"body"`
	}
	if err := readJSON(r, &in); err != nil {
		fail(w, 400, "%v", err)
		return
	}
	if name := r.PathValue("name"); name != "" {
		in.Name = name
	} else if in.Name != "" && a.personas.Get(in.Name) != nil {
		fail(w, 409, "a persona named %q already exists; open it to change it, or choose another name", in.Name)
		return
	}
	if err := a.personas.Save(in.Name, in.Description, in.Body); err != nil {
		fail(w, 409, "%v", err)
		return
	}
	a.hub.Broadcast(wsEvent{Kind: "personas"})
	p := a.personas.Get(in.Name)
	if p == nil {
		fail(w, 500, "the persona was written but does not load")
		return
	}
	writeJSON(w, 200, map[string]any{"name": p.Name, "description": p.Description,
		"body": p.Body, "editable": p.Editable})
}

func (a *App) hDeletePersona(w http.ResponseWriter, r *http.Request) {
	if err := a.personas.Delete(r.PathValue("name")); err != nil {
		fail(w, 409, "%v", err)
		return
	}
	a.hub.Broadcast(wsEvent{Kind: "personas"})
	w.WriteHeader(204)
}

// hUpload writes a file into the session's working directory, where its tools
// run. An upload writes no transcript entry: the file is the record.
func (a *App) hUpload(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if a.store.Session(id) == nil {
		fail(w, 404, "no such session")
		return
	}
	if r.ContentLength > maxUpload+uploadEnvelope {
		fail(w, 413, "files larger than 250 MB are refused")
		return
	}
	// A body sent in chunks states no length, and a form is read whole, to
	// disk, before the file in it is looked at.
	r.Body = http.MaxBytesReader(w, r.Body, maxUpload+uploadEnvelope)
	if err := r.ParseMultipartForm(32 << 20); err != nil {
		fail(w, 400, "%v", err)
		return
	}
	file, hdr, err := r.FormFile("file")
	if err != nil {
		fail(w, 400, "%v", err)
		return
	}
	defer file.Close()
	rel, n, err := a.writeNewWorkspaceFile(id, filepath.Base(hdr.Filename), file)
	if err != nil {
		fail(w, 400, "%v", err)
		return
	}
	writeJSON(w, 201, map[string]any{"path": rel, "bytes": n})
}

func (a *App) hSessionFiles(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if a.store.Session(id) == nil {
		fail(w, 404, "no such session")
		return
	}
	var files []SessionFile
	var err error
	if asked := r.URL.Query()["path"]; len(asked) > maxFilesAsked {
		fail(w, 400, "at most %d paths at a time", maxFilesAsked)
		return
	} else if len(asked) > 0 {
		files, err = a.sessionFilesNamed(id, asked)
	} else {
		files, err = a.sessionFiles(id)
	}
	if err != nil {
		fail(w, 500, "%v", err)
		return
	}
	writeJSON(w, 200, files)
}

func (a *App) hSessionFile(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if a.store.Session(id) == nil {
		fail(w, 404, "no such session")
		return
	}
	rel, err := workspacePath(id, r.PathValue("path"))
	if err != nil {
		fail(w, 400, "%v", err)
		return
	}
	root, err := a.workspaceRoot(id)
	if err != nil {
		fail(w, 500, "%v", err)
		return
	}
	defer root.Close()
	f, err := root.Open(rel)
	if err != nil {
		failFile(w, err)
		return
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || info.IsDir() {
		fail(w, 400, "%s is a directory, not a file", rel)
		return
	}
	confineFile(w, rel)
	http.ServeContent(w, r, path.Base(rel), info.ModTime(), f)
}

// filePolicy is what a file from a working directory may do when a browser opens
// it. Such a file is whatever the agent wrote or fetched, and it is served from
// the agent's own address, where the operator's login opens every route, so it
// runs as nobody: scripts work, and it can see what it holds and reach nothing
// else.
const filePolicy = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; " +
	"style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; " +
	"form-action 'none'; base-uri 'none'"

// confineFile sets what a file is opened under. A PDF goes without the sandbox:
// a browser will not show one in a sandbox, and does not run it on this origin.
func confineFile(w http.ResponseWriter, rel string) {
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if !strings.EqualFold(path.Ext(rel), ".pdf") {
		w.Header().Set("Content-Security-Policy", filePolicy)
	}
}

func (a *App) hDeleteSessionFile(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if a.store.Session(id) == nil {
		fail(w, 404, "no such session")
		return
	}
	rel, err := workspacePath(id, r.PathValue("path"))
	if err != nil {
		fail(w, 400, "%v", err)
		return
	}
	root, err := a.workspaceRoot(id)
	if err != nil {
		fail(w, 500, "%v", err)
		return
	}
	defer root.Close()
	// A link is removed as itself, never as what it names; a link on the way
	// to the path that leads out of the directory is refused.
	if err := root.Remove(rel); err != nil {
		failFile(w, err)
		return
	}
	a.workspaceChanged(id)
	w.WriteHeader(204)
}

// failFile answers a file request the session's directory refused: a file
// that is not there is not found, and anything else — a path through a link
// that leads out of the directory among them — is a request that cannot be
// served.
func failFile(w http.ResponseWriter, err error) {
	if errors.Is(err, fs.ErrNotExist) {
		fail(w, 404, "%v", err)
		return
	}
	fail(w, 400, "%v", err)
}

// hExportSession serves everything the session owns as one zip.
func (a *App) hExportSession(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	s := a.store.Session(id)
	if s == nil {
		fail(w, 404, "no such session")
		return
	}
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", fmt.Sprintf("attachment; filename=%q", "session-"+id+".zip"))
	if err := a.ExportSession(w, id); err != nil {
		// The archive has already begun; the truncated download is the signal.
		return
	}
}

// hImportSession restores a session from an archive, under the identifier the
// archive carries.
func (a *App) hImportSession(w http.ResponseWriter, r *http.Request) {
	if r.ContentLength > maxArchive+uploadEnvelope {
		fail(w, 413, "archives larger than 500 MB are refused")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxArchive+uploadEnvelope)
	var body io.Reader = io.LimitReader(r.Body, maxArchive+1)
	if strings.HasPrefix(r.Header.Get("Content-Type"), "multipart/") {
		if err := r.ParseMultipartForm(32 << 20); err != nil {
			fail(w, 400, "%v", err)
			return
		}
		file, _, err := r.FormFile("file")
		if err != nil {
			fail(w, 400, "%v", err)
			return
		}
		defer file.Close()
		body = file
	}
	// An archive is spilled to a file rather than held in memory: at this size
	// reading one in would cost the container more than it has.
	tmp, err := os.CreateTemp(a.cfg.DataDir, "import-*.zip")
	if err != nil {
		fail(w, 500, "%v", err)
		return
	}
	defer os.Remove(tmp.Name())
	defer tmp.Close()
	n, err := io.Copy(tmp, body)
	if err != nil {
		fail(w, 400, "%v", err)
		return
	}
	if n > maxArchive {
		fail(w, 413, "archives larger than 500 MB are refused")
		return
	}
	s, missing, err := a.ImportSession(tmp, n)
	if err != nil {
		code := 400
		if strings.Contains(err.Error(), "already here") {
			code = 409
		}
		fail(w, code, "%v", err)
		return
	}
	writeJSON(w, 201, struct {
		*Session
		PackagesMissing []string `json:"packages_missing,omitempty"`
	}{a.enrich(s), missing})
}

func (a *App) hModels(w http.ResponseWriter, r *http.Request) {
	models, err := a.or.Models(r.Context())
	if err != nil {
		fail(w, 502, "%v", err)
		return
	}
	writeJSON(w, 200, filterModels(models, r.URL.Query().Get("q")))
}

func (a *App) hStatus(w http.ResponseWriter, r *http.Request) {
	out := map[string]any{
		"breaker":   a.sched.State(),
		"sandbox":   a.sandbox,
		"workspace": a.cfg.Workspace,
	}
	// The credit is what the gateway last said, never a wait on it: this is
	// the first request a page coming back makes, and the health check's.
	if k := a.or.KnownKey(func() { a.hub.Broadcast(wsEvent{Kind: "status"}) }); k != nil {
		out["key"] = k
	}
	writeJSON(w, 200, out)
}
