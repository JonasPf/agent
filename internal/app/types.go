package app

import (
	"encoding/json"
	"time"
)

// Entry is one line of a transcript. Entries are append-only and never rewritten.
type Entry struct {
	Seq  int    `json:"seq"`
	Type string `json:"type"` // message | event
	Role string `json:"role,omitempty"`
	Text string `json:"text,omitempty"`
	// Reasoning is the model's own thinking before it answered, kept to be read
	// and never sent back to it. The page shows it folded.
	Reasoning  string          `json:"reasoning,omitempty"`
	ToolCalls  []ToolCall      `json:"tool_calls,omitempty"`
	ToolCallID string          `json:"tool_call_id,omitempty"`
	ToolName   string          `json:"tool_name,omitempty"`
	ToolResult json.RawMessage `json:"tool_result,omitempty"`
	// ToolApp is the whole result of a tool whose bundle gives it a page
	// (ADR-090), as its server answered it. It is for the page: the model is
	// sent ToolResult, which holds the result's text.
	ToolApp json.RawMessage `json:"tool_app,omitempty"`
	Stderr  string          `json:"stderr,omitempty"`
	// Question is what a bundle's server asked the operator before it could
	// answer this call (MCP's multi round-trip requests). The call waits for
	// it: the answer tries it again.
	Question *ToolQuestion `json:"question,omitempty"`
	JobID    string        `json:"job_id,omitempty"`
	// DueAt is when a wake was scheduled for, which is not when it happened. A
	// host that sleeps takes the scheduler with it, and a reminder delivered two
	// hours late reads as current unless it says otherwise.
	DueAt       time.Time `json:"due_at,omitzero"`
	Status      string    `json:"status,omitempty"`     // fired | not_fired
	EventKind   string    `json:"event_kind,omitempty"` // job_check, job_error, error, fork, forked_from
	Usage       *Usage    `json:"usage,omitempty"`
	Sections    []Section `json:"sections,omitempty"`
	CarriedFrom string    `json:"carried_from,omitempty"`
	// CoversThrough is the last sequence number a compaction entry stands for.
	// The projection drops everything at or before it and sends this entry's
	// text instead, so a compaction is a rule rather than a rewrite: the covered
	// entries are still on disk, still searchable, and still readable.
	CoversThrough int `json:"covers_through,omitempty"`
	// RevertsFrom is the first sequence number a revert event takes back. The
	// projection drops everything from it up to the event, so a revert is a
	// rule like a compaction: what it took back is still on disk and still
	// searchable. It is always a user message, so it is never zero.
	RevertsFrom int `json:"reverts_from,omitempty"`
	// FoldedTurns, TokensBefore, and TokensAfter are what the banner reports.
	// They are stored rather than recomputed so the figures shown cannot drift
	// if the estimator changes.
	FoldedTurns  int       `json:"folded_turns,omitempty"`
	TokensBefore int       `json:"tokens_before,omitempty"`
	TokensAfter  int       `json:"tokens_after,omitempty"`
	CreatedAt    time.Time `json:"created_at"`
}

// JobRun is one wake, kept on the job rather than in the session it fired into.
// A job outlives the conversation that created it, and the operator asks "has
// this been running?" at the job, not in a transcript.
type JobRun struct {
	ID        string    `json:"id"`
	JobID     string    `json:"job_id"`
	SessionID string    `json:"session_id"`
	At        time.Time `json:"at"`
	DueAt     time.Time `json:"due_at,omitzero"`
	// Outcome is jobFired, jobSkipped, or jobFailed.
	Outcome string `json:"outcome"`
	// Message is what the wake produced: what the agent said, why the check said
	// no, or what went wrong. The transcript holds the whole exchange; this is
	// what makes the log readable without going there.
	Message string `json:"message"`
}

const (
	jobScheduled = "scheduled"
	jobDone      = "done"

	jobFired   = "fired"
	jobSkipped = "skipped"
	jobFailed  = "failed"
)

type ToolCall struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

type Usage struct {
	PromptTokens     int     `json:"prompt_tokens"`
	CompletionTokens int     `json:"completion_tokens"`
	CachedTokens     int     `json:"cached_tokens"`
	Cost             float64 `json:"cost"`
	TokensPerSecond  float64 `json:"tokens_per_second"`
	// Provider is who the gateway routed the call to. One model is served by
	// many providers, chosen call by call, and a broken deployment at one of
	// them answers in garbage while the rest answer well; nothing else in the
	// transcript tells the two apart.
	Provider string `json:"provider,omitempty"`
}

type Section struct {
	Name   string `json:"name"`
	Text   string `json:"text"`
	Tokens int    `json:"tokens"`
}

// SessionConfig is everything about a session that shapes its system prompt: the
// model that reads it, the tools defined in it, the skills indexed in it. It is
// chosen before the conversation starts and fixed from the session's first turn.
// Changing it after that means rotating into a successor that carries the
// conversation over.
type SessionConfig struct {
	Model         string   `json:"model"`
	EnabledTools  []string `json:"enabled_tools"`  // nil means every tool
	EnabledSkills []string `json:"enabled_skills"` // nil means every skill on by default when it started
	// Persona names the opening section of the system prompt. Empty is the
	// built-in one, which is what every session had before there was a choice.
	Persona string `json:"persona,omitempty"`
}

// SessionCache is what a session's provider holds of it: the prefix its last
// call sent, and, where the agent wrote the cache marker itself and so chose
// the lifetime, when that prefix lapses. A provider that caches on its own
// reports no lifetime, and none is invented for it.
type SessionCache struct {
	Tokens    int       `json:"tokens"`
	ExpiresAt time.Time `json:"expires_at,omitzero"`
	// KeptBy is "agent" for a prefix held by the agent's own marker, and
	// "provider" for one the provider keeps without being asked.
	KeptBy string `json:"kept_by"`
}

// Session metadata. Stored as meta.json beside the transcript, so SQLite is derived.
// The config is embedded, so it flattens into the same JSON object it always was.
type Session struct {
	ID    string `json:"id"`
	Title string `json:"title"`
	SessionConfig
	// Env names the variables this conversation's tools and checks receive
	// (ADR-068). Names only: the values are kept apart, for the agent alone,
	// and changed with Store.ChangeSessionEnv, which keeps this in step.
	Env []string `json:"env,omitempty"`
	// LegacyGrants is what a session written before ADR-068 was granted from
	// the agent's environment. It is read once, turned into variables of the
	// session's own, and cleared.
	LegacyGrants []string `json:"granted_env,omitempty"`
	// Cache is what the provider holds of this conversation since its last
	// call, or nil when nothing is known to be held.
	Cache *SessionCache `json:"cache,omitempty"`
	// ReadThrough is the last sequence number the operator was shown. What is
	// unread is derived from it rather than counted, so a reminder, a reply, and
	// a read racing one another can never leave the count wrong.
	ReadThrough int `json:"read_through"`
	// Unread is the number of assistant messages after ReadThrough. Derived;
	// what is stored of it is only read once, to place ReadThrough for a session
	// written before there was one.
	Unread int `json:"unread"`
	// ForkedFrom names the session this one was copied from. There is no
	// corresponding forward pointer: a fork does not supersede its origin, which
	// stays active and keeps its jobs, so no identifier ever comes to address
	// different content and nothing has to be followed forward.
	ForkedFrom string `json:"forked_from"`
	// Packages are what this conversation installed from Nix, by their exact
	// store paths (ADR-072). They live in the shared store, not in the
	// working directory; a fork, an import, and a restart put back these
	// paths rather than asking the release again.
	Packages []Package `json:"packages,omitempty"`
	// CompactAtTokens and KeepVerbatimTokens are the whole trade between cost and
	// retention, and they are independent: the first is what a call costs at its
	// most expensive, the second is how much of the conversation is never lossy.
	CompactAtTokens    int        `json:"compact_at_tokens"`
	KeepVerbatimTokens int        `json:"keep_verbatim_tokens"`
	LastCompactedAt    *time.Time `json:"last_compacted_at"`
	Cost               float64    `json:"cost"`
	PromptTokens       int        `json:"prompt_tokens"`
	CachedTokens       int        `json:"cached_tokens"`
	CreatedAt          time.Time  `json:"created_at"`
	LastActiveAt       time.Time  `json:"last_active_at"`

	// Derived, not persisted.

	EntryCount int   `json:"entry_count"`
	DiskBytes  int64 `json:"disk_bytes"` // transcript plus working directory
	// Snapshots are the entries whose files are kept (ADR-082): a revert to
	// before one puts them back, and a fork can start before one.
	Snapshots    []int   `json:"snapshots,omitempty"`
	ContextUsed  int     `json:"context_used"`
	JobCount     int     `json:"job_count"`
	CacheHitRate float64 `json:"cache_hit_rate"`
	// WorkingSeconds is how long a turn has been running or queued, absent when
	// none is, so a conversation opened mid-turn counts from the right place.
	WorkingSeconds *float64 `json:"working_seconds,omitempty"`
}

func (s *Session) toolEnabled(name string) bool {
	return inSet(s.EnabledTools, name)
}

// skillEnabled decides what a new prompt indexes. It is asked of a skill rather
// than a name, because a session that did not choose its skills starts with the
// ones that are on by default, and only the skill says whether it is. Once the
// prompt is written, App.hasSkill says what the session has.
func (s *Session) skillEnabled(sk *Skill) bool {
	if s.EnabledSkills == nil {
		return sk.DefaultEnabled
	}
	return inSet(s.EnabledSkills, sk.Name)
}

// sameAs reports whether two configurations would produce the same prompt.
func (c SessionConfig) sameAs(o SessionConfig) bool {
	return c.Model == o.Model && sameSet(c.EnabledTools, o.EnabledTools) &&
		sameSet(c.EnabledSkills, o.EnabledSkills) &&
		c.Persona == o.Persona
}

func sameSet(a, b []string) bool {
	if (a == nil) != (b == nil) || len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func inSet(set []string, name string) bool {
	if set == nil {
		return true
	}
	for _, v := range set {
		if v == name {
			return true
		}
	}
	return false
}

type Job struct {
	ID        string `json:"id"`
	SessionID string `json:"session_id"`

	// The three settings that decide everything. A job has no kind: a check gates
	// whether a wake acts, and after_acting says whether the job survives a wake
	// that did.
	Schedule string `json:"schedule"`
	Check    string `json:"check"`
	Prompt   string `json:"prompt"`
	// AfterActing is afterStop or afterContinue. It is named for the moment it
	// applies to rather than for the schedule: called "repeat", models read it as
	// a question about cadence and answered it from the request's own "check
	// every two minutes", ending a finished watch that should have stopped.
	AfterActing string `json:"after_acting"`

	// Status is jobScheduled until the job has nothing left to do, then jobDone.
	// A finished job is kept rather than deleted: its log is the record of what
	// it did, and deleting the row would delete the answer along with it.
	Status string `json:"status"`
	// Estimate is computed on the way out, never stored: what this job will send
	// and what that costs, so a cadence is chosen with the price in view.
	Estimate   *JobEstimate `json:"estimate,omitempty"`
	RunCount   int          `json:"run_count"`
	FailCount  int          `json:"fail_count"`
	NextRunAt  time.Time    `json:"next_run_at"`
	LastStatus string       `json:"last_status"`
	CreatedAt  time.Time    `json:"created_at"`
}

const (
	afterStop     = "stop"
	afterContinue = "continue"
)

func estTokens(s string) int { return (len(s) + 3) / 4 }
