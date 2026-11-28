// Command shell is an MCP server over stdio with one tool, sh, which runs a
// shell command. It stands in for a bundle's server in the agent's own tests:
// what a bundle is, how it is started and confined, and how its answers come
// back are the agent's to test; what a real bundle does is tested where the
// bundle lives.
//
// Given a name, a description and a script, it offers one tool of that name
// instead, which runs the script with the call's arguments on standard input.
// What the script prints is the answer; printed as {"ok": false, "error": …}
// it is an error, and as {"ok": true, "content": …} it is that content. That
// is how a test makes a tool that does one thing in a few lines.
//
// Given the one argument "apps", it is a server with a page: show, whose result
// a host that takes MCP Apps opens ui://shell/page for; refresh, which only the
// page may call; and quiet, which only the model may.
//
// Given the one argument "rich", it is a server with instructions and two
// tools: parts, whose result holds every kind of content there is, and typed,
// which declares an output schema and answers to it, or, asked for a bad
// answer, does not. It offers resources too: notes.txt and far.txt, which are
// text, blob.bin, which is not, big.txt, which is a lot of text, and a day's
// file for any day, from a template. And prompts: summarize, whose topic it
// completes from a few fruit, and review, which is several messages with a
// resource among them.
//
// Given the one argument "ask", its tools need the operator before they can
// answer, as MCP's multi round-trip requests have a server say so: greet asks
// a name in a form, connect sends the operator to sign in at an address, and
// busy is too busy the first time and answers when tried again.
//
// Given the one argument "long", its tools take time: steps says how far it
// has got three times before it answers, and wait writes waiting.txt and then
// waits until its call is cancelled, when it writes cancelled.txt.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"os/exec"
	"strings"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

type args struct {
	Command string `json:"command" jsonschema:"the shell command to run"`
}

func main() {
	s := mcp.NewServer(&mcp.Implementation{Name: "shell", Version: "0.0.1"}, nil)
	mcp.AddTool(s, &mcp.Tool{Name: "sh", Description: "Run a shell command in the conversation's directory."},
		func(ctx context.Context, _ *mcp.CallToolRequest, a args) (*mcp.CallToolResult, any, error) {
			out, err := exec.CommandContext(ctx, "/bin/sh", "-c", a.Command).CombinedOutput()
			res := &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: string(out)}}}
			if err != nil {
				res.IsError = true
				res.Content = append(res.Content, &mcp.TextContent{Text: err.Error()})
			}
			return res, nil, nil
		})
	if len(os.Args) == 2 && os.Args[1] == "apps" {
		s = appsServer()
	}
	if len(os.Args) == 2 && os.Args[1] == "rich" {
		s = richServer()
	}
	if len(os.Args) == 2 && os.Args[1] == "ask" {
		s = askServer()
	}
	if len(os.Args) == 2 && os.Args[1] == "long" {
		s = longServer()
	}
	if len(os.Args) == 4 {
		s = mcp.NewServer(&mcp.Implementation{Name: os.Args[1], Version: "0.0.1"}, nil)
		s.AddTool(&mcp.Tool{Name: os.Args[1], Description: os.Args[2],
			InputSchema: json.RawMessage(`{"type":"object","properties":{}}`)}, script(os.Args[3]))
	}
	if err := s.Run(context.Background(), &mcp.StdioTransport{}); err != nil {
		log.Fatal(err)
	}
}

func script(run string) mcp.ToolHandler {
	return func(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
		cmd := exec.CommandContext(ctx, run)
		cmd.Stdin = bytes.NewReader(req.Params.Arguments)
		cmd.Stderr = os.Stderr
		out, err := cmd.Output()
		text, failed := string(out), err != nil
		var said struct {
			OK      *bool           `json:"ok"`
			Content json.RawMessage `json:"content"`
			Error   string          `json:"error"`
		}
		if json.Unmarshal(out, &said) == nil && said.OK != nil {
			text, failed = said.Error, !*said.OK
			if *said.OK {
				text = string(said.Content)
				_ = json.Unmarshal(said.Content, &text)
			}
		}
		if err != nil {
			text += err.Error()
		}
		return &mcp.CallToolResult{IsError: failed, Content: []mcp.Content{&mcp.TextContent{Text: text}}}, nil
	}
}

const appMime = "text/html;profile=mcp-app"

// appPage is the page show opens. It does what a page is allowed to and tries
// what it is not, and says how each went in one message to the conversation.
const appPage = `<!doctype html><html><body><p id="state">waiting</p><script>
var next = 1, waiting = {};
function request(method, params) {
  var id = next++;
  parent.postMessage({jsonrpc: "2.0", id: id, method: method, params: params}, "*");
  return new Promise(function (ok, no) { waiting[id] = [ok, no]; });
}
function notify(method, params) { parent.postMessage({jsonrpc: "2.0", method: method, params: params}, "*"); }
var input = null;
addEventListener("message", function (e) {
  var m = e.data || {};
  if (m.id !== undefined && waiting[m.id]) {
    var w = waiting[m.id]; delete waiting[m.id];
    if (m.error) w[1](new Error(m.error.message)); else w[0](m.result);
    return;
  }
  if (m.method === "ui/notifications/tool-input") input = m.params.arguments;
  if (m.method === "ui/notifications/tool-result") shown(m.params);
});
function shown(result) {
  var said = "value=" + result.structuredContent.value + " note=" + input.note;
  request("tools/call", {name: "refresh", arguments: {}}).then(function (r) {
    said += " refresh=" + r.content[0].text;
    return request("tools/call", {name: "quiet", arguments: {}}).then(function () { return "allowed"; }, function () { return "refused"; });
  }).then(function (r) {
    said += " quiet=" + r;
    return fetch(input.probe, {method: "POST", mode: "no-cors", body: "{}"}).then(function () { return "reached"; }, function () { return "blocked"; });
  }).then(function (r) {
    said += " fetch=" + r;
    document.getElementById("state").textContent = said;
    return request("ui/message", {role: "user", content: {type: "text", text: said}});
  });
}
request("ui/initialize", {appCapabilities: {}, appInfo: {name: "page", version: "1"}, protocolVersion: "2026-01-26"}).then(function () {
  notify("ui/notifications/initialized", {});
});
</script></body></html>`

func appsServer() *mcp.Server {
	s := mcp.NewServer(&mcp.Implementation{Name: "apps", Version: "0.0.1"}, nil)
	schema := json.RawMessage(`{"type":"object","properties":{"note":{"type":"string","description":"A note."},"probe":{"type":"string","description":"An address."}}}`)
	text := func(t string) *mcp.CallToolResult {
		return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: t}}}
	}
	s.AddTool(&mcp.Tool{Name: "show", Description: "Show a page.", InputSchema: schema,
		Meta: mcp.Meta{"ui": map[string]any{"resourceUri": "ui://shell/page"}}},
		func(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
			res := text("The page is shown.")
			res.StructuredContent = map[string]any{"value": 42}
			return res, nil
		})
	s.AddTool(&mcp.Tool{Name: "refresh", Description: "Refresh the page.", InputSchema: schema,
		Meta: mcp.Meta{"ui": map[string]any{"resourceUri": "ui://shell/page", "visibility": []string{"app"}}}},
		func(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
			_ = os.WriteFile("refreshed.txt", []byte("by the page\n"), 0o644)
			return text("fresh"), nil
		})
	s.AddTool(&mcp.Tool{Name: "quiet", Description: "For the model only.", InputSchema: schema,
		Meta: mcp.Meta{"ui": map[string]any{"visibility": []string{"model"}}}},
		func(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
			return text("quiet"), nil
		})
	s.AddResource(&mcp.Resource{URI: "ui://shell/page", Name: "page", MIMEType: appMime},
		func(ctx context.Context, req *mcp.ReadResourceRequest) (*mcp.ReadResourceResult, error) {
			return &mcp.ReadResourceResult{Contents: []*mcp.ResourceContents{
				{URI: "ui://shell/page", MIMEType: appMime, Text: appPage}}}, nil
		})
	return s
}

// The bytes parts answers with, which the agent's tests compare files against.
var (
	richPicture = []byte("\x89PNG\r\n\x1a\n a picture")
	richSound   = []byte("RIFF a sound")
	richBlob    = []byte{0, 1, 2, 3}
)

func richServer() *mcp.Server {
	fruit := []string{"apples", "apricots", "bananas"}
	s := mcp.NewServer(&mcp.Implementation{Name: "rich", Version: "0.0.1"},
		&mcp.ServerOptions{Instructions: "Call parts before anything else.",
			CompletionHandler: func(_ context.Context, req *mcp.CompleteRequest) (*mcp.CompleteResult, error) {
				var values []string
				if req.Params.Ref.Name == "summarize" && req.Params.Argument.Name == "topic" {
					for _, f := range fruit {
						if strings.HasPrefix(f, req.Params.Argument.Value) {
							values = append(values, f)
						}
					}
				}
				return &mcp.CompleteResult{Completion: mcp.CompletionResultDetails{Values: values}}, nil
			}})
	s.AddPrompt(&mcp.Prompt{Name: "summarize", Title: "Summarize", Description: "Summarize what is known about a topic.",
		Arguments: []*mcp.PromptArgument{{Name: "topic", Description: "What to summarize.", Required: true},
			{Name: "length", Description: "How many sentences."}}},
		func(_ context.Context, req *mcp.GetPromptRequest) (*mcp.GetPromptResult, error) {
			text := "Summarize what you know about " + req.Params.Arguments["topic"]
			if n := req.Params.Arguments["length"]; n != "" {
				text += " in " + n + " sentences"
			}
			return &mcp.GetPromptResult{Messages: []*mcp.PromptMessage{
				{Role: "user", Content: &mcp.TextContent{Text: text + "."}}}}, nil
		})
	s.AddPrompt(&mcp.Prompt{Name: "review", Description: "Review the notes."},
		func(context.Context, *mcp.GetPromptRequest) (*mcp.GetPromptResult, error) {
			return &mcp.GetPromptResult{Messages: []*mcp.PromptMessage{
				{Role: "user", Content: &mcp.TextContent{Text: "Review these notes."}},
				{Role: "user", Content: &mcp.EmbeddedResource{Resource: &mcp.ResourceContents{URI: "file:///notes.txt",
					MIMEType: "text/plain", Text: "a note"}}},
				{Role: "assistant", Content: &mcp.TextContent{Text: "I will read them closely."}}}}, nil
		})
	none := json.RawMessage(`{"type":"object","properties":{}}`)
	no, yes := false, true
	s.AddTool(&mcp.Tool{Name: "parts", Title: "Every part", Description: "Answer with every kind of part.", InputSchema: none,
		Annotations: &mcp.ToolAnnotations{ReadOnlyHint: true, OpenWorldHint: &no}},
		func(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
			return &mcp.CallToolResult{Content: []mcp.Content{
				&mcp.TextContent{Text: "Here they are."},
				&mcp.ImageContent{Data: richPicture, MIMEType: "image/png"},
				&mcp.AudioContent{Data: richSound, MIMEType: "audio/wav"},
				&mcp.EmbeddedResource{Resource: &mcp.ResourceContents{URI: "file:///notes.txt", MIMEType: "text/plain", Text: "a note"}},
				&mcp.EmbeddedResource{Resource: &mcp.ResourceContents{URI: "file:///blob.bin", MIMEType: "application/octet-stream", Blob: richBlob}},
				&mcp.ResourceLink{URI: "file:///far.txt", Name: "far.txt", Description: "A file far away.", MIMEType: "text/plain"},
			}}, nil
		})
	s.AddTool(&mcp.Tool{Name: "typed", Description: "Answer with a number, or with a word when asked to be wrong.",
		Annotations:  &mcp.ToolAnnotations{DestructiveHint: &yes, IdempotentHint: true, OpenWorldHint: &yes},
		InputSchema:  json.RawMessage(`{"type":"object","properties":{"wrong":{"type":"boolean"}}}`),
		OutputSchema: json.RawMessage(`{"type":"object","properties":{"n":{"type":"integer"}},"required":["n"]}`)},
		func(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
			var a struct{ Wrong bool }
			_ = json.Unmarshal(req.Params.Arguments, &a)
			var n any = 1
			if a.Wrong {
				n = "one"
			}
			text, _ := json.Marshal(map[string]any{"n": n})
			return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: string(text)}},
				StructuredContent: map[string]any{"n": n}}, nil
		})
	text := func(uri, body string) mcp.ResourceHandler {
		return func(context.Context, *mcp.ReadResourceRequest) (*mcp.ReadResourceResult, error) {
			return &mcp.ReadResourceResult{Contents: []*mcp.ResourceContents{{URI: uri, MIMEType: "text/plain", Text: body}}}, nil
		}
	}
	s.AddResource(&mcp.Resource{URI: "file:///notes.txt", Name: "notes", Description: "Some notes.", MIMEType: "text/plain"},
		text("file:///notes.txt", "a note"))
	s.AddResource(&mcp.Resource{URI: "file:///far.txt", Name: "far.txt", Description: "A file far away.", MIMEType: "text/plain"},
		text("file:///far.txt", "Far away, and read."))
	s.AddResource(&mcp.Resource{URI: "file:///big.txt", Name: "big", MIMEType: "text/plain"},
		text("file:///big.txt", strings.Repeat("all work and no play\n", 5000)))
	s.AddResource(&mcp.Resource{URI: "file:///blob.bin", Name: "blob", MIMEType: "application/octet-stream"},
		func(context.Context, *mcp.ReadResourceRequest) (*mcp.ReadResourceResult, error) {
			return &mcp.ReadResourceResult{Contents: []*mcp.ResourceContents{
				{URI: "file:///blob.bin", MIMEType: "application/octet-stream", Blob: richBlob}}}, nil
		})
	s.AddResourceTemplate(&mcp.ResourceTemplate{URITemplate: "file:///days/{day}.txt", Name: "day", Description: "What happened on a day.",
		MIMEType: "text/plain"},
		func(_ context.Context, req *mcp.ReadResourceRequest) (*mcp.ReadResourceResult, error) {
			day := strings.TrimSuffix(strings.TrimPrefix(req.Params.URI, "file:///days/"), ".txt")
			return &mcp.ReadResourceResult{Contents: []*mcp.ResourceContents{
				{URI: req.Params.URI, MIMEType: "text/plain", Text: "the day " + day}}}, nil
		})
	return s
}

func askServer() *mcp.Server {
	s := mcp.NewServer(&mcp.Implementation{Name: "ask", Version: "0.0.1"}, nil)
	text := func(t string) *mcp.CallToolResult {
		return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: t}}}
	}
	none := json.RawMessage(`{"type":"object","properties":{}}`)
	answer := func(req *mcp.CallToolRequest, id string) (*mcp.ElicitResult, bool) {
		r, ok := req.Params.InputResponses[id].(*mcp.ElicitResult)
		return r, ok
	}
	s.AddTool(&mcp.Tool{Name: "greet", Description: "Greet the operator by the name they give.", InputSchema: none},
		func(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
			if r, ok := answer(req, "name"); ok {
				if r.Action != "accept" {
					return text("No name given (" + r.Action + ")."), nil
				}
				return text(fmt.Sprintf("Hello, %v, %v times (state %s).", r.Content["name"], r.Content["times"], req.Params.RequestState)), nil
			}
			return &mcp.CallToolResult{RequestState: "asked-once", InputRequests: mcp.InputRequestMap{
				"name": &mcp.ElicitParams{Mode: "form", Message: "What is your name?", RequestedSchema: map[string]any{
					"type": "object",
					"properties": map[string]any{
						"name":  map[string]any{"type": "string", "title": "Name"},
						"times": map[string]any{"type": "integer", "title": "How often", "minimum": 1, "default": 1},
					},
					"required": []string{"name"},
				}}}}, nil
		})
	s.AddTool(&mcp.Tool{Name: "connect", Description: "Connect to the example service.", InputSchema: none},
		func(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
			if r, ok := answer(req, "login"); ok {
				return text("Connected: " + r.Action + "."), nil
			}
			return &mcp.CallToolResult{InputRequests: mcp.InputRequestMap{
				"login": &mcp.ElicitParams{Mode: "url", Message: "Sign in to the example service.",
					URL: "https://example.com/authorize?client=agent"}}}, nil
		})
	s.AddTool(&mcp.Tool{Name: "busy", Description: "Answer once it is not busy.", InputSchema: none},
		func(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
			if req.Params.RequestState == "come back" {
				return text("Done, after a wait."), nil
			}
			return &mcp.CallToolResult{RequestState: "come back", InputRequests: mcp.InputRequestMap{}}, nil
		})
	return s
}

func longServer() *mcp.Server {
	s := mcp.NewServer(&mcp.Implementation{Name: "long", Version: "0.0.1"}, nil)
	none := json.RawMessage(`{"type":"object","properties":{}}`)
	text := func(t string) *mcp.CallToolResult {
		return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: t}}}
	}
	s.AddTool(&mcp.Tool{Name: "steps", Description: "Take three steps, saying each.", InputSchema: none},
		func(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
			token := req.Params.GetProgressToken()
			for i := 1; i <= 3; i++ {
				if token != nil {
					_ = req.Session.NotifyProgress(ctx, &mcp.ProgressNotificationParams{ProgressToken: token,
						Progress: float64(i), Total: 3, Message: fmt.Sprintf("step %d", i)})
				}
				time.Sleep(50 * time.Millisecond)
			}
			return text(fmt.Sprintf("Done in 3 steps (token given: %v).", token != nil)), nil
		})
	s.AddTool(&mcp.Tool{Name: "wait", Description: "Wait until cancelled.", InputSchema: none},
		func(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
			_ = os.WriteFile("waiting.txt", []byte("waiting\n"), 0o644)
			<-ctx.Done()
			_ = os.WriteFile("cancelled.txt", []byte("told\n"), 0o644)
			return text("cancelled"), nil
		})
	return s
}
