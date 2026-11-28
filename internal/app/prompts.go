package app

import (
	"context"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// A plugin's server may offer prompts: messages it makes for the operator to
// send, filled in from arguments it can suggest values for (ADR-098). They are
// the operator's to choose, so they are offered where the operator writes, in
// the composer under /, from the plugins the conversation has tools of. What
// the server makes of one is sent as the operator's message; the model never
// lists or picks a prompt.

// promptWait bounds asking a server for its prompts, for values, or for a
// prompt: the operator is waiting on each.
const promptWait = 20 * time.Second

type promptArgument struct {
	Name        string `json:"name"`
	Title       string `json:"title,omitempty"`
	Description string `json:"description,omitempty"`
	Required    bool   `json:"required"`
}

type promptListed struct {
	Server      string           `json:"server"`
	Name        string           `json:"name"`
	Title       string           `json:"title,omitempty"`
	Description string           `json:"description,omitempty"`
	Arguments   []promptArgument `json:"arguments"`
}

// promptServer is the plugin of a conversation a request names, if its server
// offers prompts, or nil having said why.
func (a *App) promptServer(w http.ResponseWriter, sessionID, server string) *bundle {
	b := a.conversationPlugins(sessionID)[server]
	if b == nil || !b.prompts {
		fail(w, 404, "%s is not a plugin of this conversation that offers prompts", server)
		return nil
	}
	return b
}

// hSessionPrompts lists the prompts of a conversation's plugins, each asked
// as for a call. One that cannot be asked is named with why.
func (a *App) hSessionPrompts(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if a.store.Session(id) == nil {
		fail(w, 404, "no such session")
		return
	}
	plugins := a.conversationPlugins(id)
	var names []string
	for name, b := range plugins {
		if b.prompts {
			names = append(names, name)
		}
	}
	slices.Sort(names)
	out := []promptListed{}
	failures := []LoadFailure{}
	for _, name := range names {
		b := plugins[name]
		listed, err := withServer(r.Context(), a, id, b, func(ctx context.Context, cs *mcp.ClientSession) ([]promptListed, error) {
			var out []promptListed
			for p, err := range cs.Prompts(ctx, nil) {
				if err != nil {
					return nil, err
				}
				x := promptListed{Server: name, Name: p.Name, Title: p.Title, Description: p.Description, Arguments: []promptArgument{}}
				for _, arg := range p.Arguments {
					x.Arguments = append(x.Arguments, promptArgument{arg.Name, arg.Title, arg.Description, arg.Required})
				}
				if out = append(out, x); len(out) == maxListed {
					break
				}
			}
			return out, nil
		})
		if err != nil {
			failures = append(failures, LoadFailure{Dir: name, Reason: err.Error()})
			continue
		}
		out = append(out, listed...)
	}
	writeJSON(w, 200, map[string]any{"prompts": out, "failures": failures})
}

// withServer starts a conversation's plugin's server, as for a call, and runs
// do with it.
func withServer[T any](ctx context.Context, a *App, sessionID string, b *bundle,
	do func(context.Context, *mcp.ClientSession) (T, error)) (T, error) {
	var zero T
	ctx, cancel := context.WithTimeout(ctx, promptWait)
	defer cancel()
	cs, stderr, stop, err := a.tools.serveIn(ctx, &ToolCtx{App: a, SessionID: sessionID}, b, nil)
	if err != nil {
		return zero, fmt.Errorf("its server did not start: %s%s", b.hide(err), said(stderr))
	}
	defer stop()
	out, err := do(ctx, cs)
	if err != nil {
		return zero, fmt.Errorf("%s", b.hide(err))
	}
	return out, nil
}

// hCompletePrompt asks a prompt's server for values of one of its arguments,
// from what has been typed and the arguments already filled in. A server that
// offers none answers none.
func (a *App) hCompletePrompt(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var in struct {
		Server    string            `json:"server"`
		Name      string            `json:"name"`
		Argument  string            `json:"argument"`
		Value     string            `json:"value"`
		Arguments map[string]string `json:"arguments"`
	}
	if err := readJSON(r, &in); err != nil {
		fail(w, 400, "%v", err)
		return
	}
	b := a.promptServer(w, id, in.Server)
	if b == nil {
		return
	}
	if !b.completions {
		writeJSON(w, 200, map[string]any{"values": []string{}})
		return
	}
	values, err := withServer(r.Context(), a, id, b, func(ctx context.Context, cs *mcp.ClientSession) ([]string, error) {
		params := &mcp.CompleteParams{Ref: &mcp.CompleteReference{Type: "ref/prompt", Name: in.Name},
			Argument: mcp.CompleteParamsArgument{Name: in.Argument, Value: in.Value}}
		if len(in.Arguments) > 0 {
			params.Context = &mcp.CompleteContext{Arguments: in.Arguments}
		}
		res, err := cs.Complete(ctx, params)
		if err != nil {
			return nil, err
		}
		return res.Completion.Values, nil
	})
	if err != nil {
		fail(w, 502, "%s did not suggest values: %v", in.Server, err)
		return
	}
	if values == nil {
		values = []string{}
	}
	writeJSON(w, 200, map[string]any{"values": values[:min(len(values), 20)]})
}

// hUsePrompt gets a prompt from its server, filled in with the operator's
// arguments, and sends it as the operator's message.
func (a *App) hUsePrompt(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var in struct {
		Server    string            `json:"server"`
		Name      string            `json:"name"`
		Arguments map[string]string `json:"arguments"`
	}
	if err := readJSON(r, &in); err != nil {
		fail(w, 400, "%v", err)
		return
	}
	b := a.promptServer(w, id, in.Server)
	if b == nil {
		return
	}
	type got struct {
		known, missing bool
		text           string
	}
	res, err := withServer(r.Context(), a, id, b, func(ctx context.Context, cs *mcp.ClientSession) (got, error) {
		var prompt *mcp.Prompt
		for p, err := range cs.Prompts(ctx, nil) {
			if err != nil {
				return got{}, err
			}
			if p.Name == in.Name {
				prompt = p
				break
			}
		}
		if prompt == nil {
			return got{}, nil
		}
		for _, arg := range prompt.Arguments {
			if arg.Required && strings.TrimSpace(in.Arguments[arg.Name]) == "" {
				return got{known: true, missing: true, text: arg.Name}, nil
			}
		}
		out, err := cs.GetPrompt(ctx, &mcp.GetPromptParams{Name: in.Name, Arguments: in.Arguments})
		if err != nil {
			return got{}, err
		}
		if out.NeedsInput() {
			return got{}, fmt.Errorf("the prompt asks something of its own first, which prompts here cannot answer yet")
		}
		return got{known: true, text: a.promptText(id, b.Name, out)}, nil
	})
	switch {
	case err != nil:
		fail(w, 502, "%s did not give %s: %v", in.Server, in.Name, err)
	case !res.known:
		fail(w, 404, "%s offers no prompt named %s", in.Server, in.Name)
	case res.missing:
		fail(w, 400, "%s needs %s", in.Name, res.text)
	case strings.TrimSpace(res.text) == "":
		fail(w, 502, "%s made nothing of %s", in.Server, in.Name)
	default:
		if err := a.SendUserMessage(id, res.text); err != nil {
			fail(w, 404, "%v", err)
			return
		}
		writeJSON(w, 200, map[string]any{"ok": true, "text": res.text})
	}
}

// promptText is what a server made of a prompt, as the operator's message: its
// messages' text, a part that is not text saved as a result's is, and whose
// each is when there are several.
func (a *App) promptText(sessionID, server string, out *mcp.GetPromptResult) string {
	save := saveIn(absOr(a.ensureWorkspace(sessionID)), server)
	var parts []string
	for _, m := range out.Messages {
		if m == nil || m.Content == nil {
			continue
		}
		text := bundleText(&mcp.CallToolResult{Content: []mcp.Content{m.Content}}, server, save)
		if len(out.Messages) > 1 {
			text = "[" + string(m.Role) + "]\n" + text
		}
		parts = append(parts, text)
	}
	return strings.Join(parts, "\n\n")
}
