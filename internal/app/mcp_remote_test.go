package app

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// farPath is where the remote server answers. An address may carry a key
// (some services put one in the path), so the tests look for it where it must
// not be.
const farPath = "/secret-path-7c1/mcp"

// farServer is an MCP server at an https address of its own: it stands in for
// the public web, which is all a test may stand in for. It answers only a
// request whose Authorization header carries the key it takes now, and notes
// the headers of every request it is sent.
type farServer struct {
	*httptest.Server
	key  atomic.Value
	mu   sync.Mutex
	seen []http.Header
}

// farMCP is the far server's MCP endpoint: one tool, far_echo, and
// instructions.
func farMCP() http.Handler {
	srv := mcp.NewServer(&mcp.Implementation{Name: "far-server", Version: "1.2.3",
		Description: "A server far away, for the tests."},
		&mcp.ServerOptions{Instructions: "Say far before anything else."})
	type echo struct {
		Text string `json:"text" jsonschema:"what to say back"`
	}
	mcp.AddTool(srv, &mcp.Tool{Name: "far_echo", Description: "Says back what it is sent, from far away."},
		func(_ context.Context, _ *mcp.CallToolRequest, in echo) (*mcp.CallToolResult, any, error) {
			return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: "far: " + in.Text}}}, nil, nil
		})
	return mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return srv }, nil)
}

func newFarServer(t *testing.T, key string) *farServer {
	t.Helper()
	f := &farServer{}
	f.key.Store(key)
	h := farMCP()
	f.Server = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		f.seen = append(f.seen, r.Header.Clone())
		f.mu.Unlock()
		if r.URL.Path != farPath {
			http.NotFound(w, r)
			return
		}
		if r.Header.Get("Authorization") != "Bearer "+f.key.Load().(string) {
			http.Error(w, "who are you?", http.StatusUnauthorized)
			return
		}
		h.ServeHTTP(w, r)
	}))
	t.Cleanup(f.Close)
	return f
}

func (f *farServer) headers() []http.Header {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]http.Header(nil), f.seen...)
}

// remoteApp is a confined agent that trusts the test servers' certificate,
// with the bundles in dir when one is given.
func remoteApp(t *testing.T, f *farServer, bundles string) *App {
	t.Helper()
	a, _ := confinedApp(t, t.TempDir(), "", "")
	a.fetch = f.Client()
	if bundles != "" {
		a.tools.bundleDirs = []string{bundles}
		a.tools.Load(a)
	}
	return a
}

// addFar asks the agent to add the remote server with key, and answers the
// response.
func addFar(t *testing.T, a *App, f *farServer, key string) *httptest.ResponseRecorder {
	t.Helper()
	return callAPI(t, a, "POST", "/plugins/remote", map[string]any{"name": "far", "url": f.URL + farPath,
		"headers": map[string]string{"Authorization": "Bearer " + key}})
}

func listedPlugin(t *testing.T, a *App, name string) (Plugin, bool) {
	t.Helper()
	w := callAPI(t, a, "GET", "/plugins", nil)
	var out struct {
		Plugins []Plugin `json:"plugins"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	for _, p := range out.Plugins {
		if p.Name == name {
			return p, true
		}
	}
	return Plugin{}, false
}

// "The operator adds a remote server by its https address, with the headers
// it needs (an API key), on the Plugins screen. Its tools are offered as a
// bundle's are, and a call of one goes to its address with the headers. The
// screen names the server's host and whether each header is set; neither a
// header's value nor the rest of the address is served or sent to the model."
func TestARemoteServerIsAddedByItsAddressAndItsToolsCalled(t *testing.T) {
	f := newFarServer(t, "right-key")
	a := remoteApp(t, f, "")
	w := addFar(t, a, f, "right-key")
	if w.Code != http.StatusCreated {
		t.Fatalf("adding = %d %s, want 201", w.Code, w.Body)
	}
	var added Plugin
	_ = json.Unmarshal(w.Body.Bytes(), &added)
	host := strings.TrimPrefix(f.URL, "https://")
	if added.Source != "remote" || added.Host != host || added.Version != "1.2.3" ||
		!slices.Equal(added.Tools, []string{"far_echo"}) || added.Failure != "" {
		t.Errorf("added = %+v, want the remote server at %s with far_echo", added, host)
	}
	if len(added.Config) != 1 || added.Config[0].Key != "Authorization" || !added.Config[0].Set || !added.Config[0].Sensitive {
		t.Errorf("its settings = %+v, want the Authorization header, set and sensitive", added.Config)
	}
	for _, path := range []string{"/plugins", "/tools"} {
		body := callAPI(t, a, "GET", path, nil).Body.String()
		if strings.Contains(body, "right-key") || strings.Contains(body, "secret-path-7c1") {
			t.Errorf("GET %s serves the key or the address: %s", path, body)
		}
	}

	srv := scriptedModel(t, toolStep{tool: "far_echo", args: `{"text":"hello"}`}, toolStep{text: "Done."})
	a.or.base = srv.URL
	s, _ := a.NewSession(SessionConfig{Model: "test/model"}, "")
	if err := a.SendUserMessage(s.ID, "say hello from far away"); err != nil {
		t.Fatal(err)
	}
	settle(t, a, s.ID)
	called := false
	for _, e := range a.store.Entries(s.ID) {
		called = called || e.Role == "tool" && e.ToolName == "far_echo" && strings.Contains(string(e.ToolResult), "far: hello")
	}
	if !called {
		t.Errorf("far_echo was not called at its address: %+v", a.store.Entries(s.ID))
	}
	if text, ok := promptSection(t, a, s, "server_instructions"); !ok || !strings.Contains(text, "### far\nSay far before anything else.") {
		t.Errorf("server_instructions = %q, %v; want the remote server's", text, ok)
	}

	f.Close()
	res := a.tools.Call(context.Background(), &ToolCtx{App: a, SessionID: s.ID}, "far_echo", json.RawMessage(`{"text":"x"}`))
	if res.OK || strings.Contains(res.Error, "secret-path-7c1") {
		t.Errorf("a call to a server that is gone = %+v, want a failure that does not give its address", res)
	}
}

// "A remote server that does not answer, or refuses the headers, is not
// added. One that later refuses them is listed with why, its tools not
// offered, until a header is set that it takes."
func TestARemoteServerThatRefusesItsKey(t *testing.T) {
	f := newFarServer(t, "right-key")
	a := remoteApp(t, f, "")
	if w := addFar(t, a, f, "wrong-key"); w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), "not added") {
		t.Errorf("adding with a key it refuses = %d %s, want 409 saying it was not added", w.Code, w.Body)
	}
	if _, ok := listedPlugin(t, a, "far"); ok {
		t.Errorf("a server that refused its key was kept")
	}
	if w := addFar(t, a, f, "right-key"); w.Code != http.StatusCreated {
		t.Fatalf("adding = %d %s", w.Code, w.Body)
	}

	f.key.Store("new-key")
	callAPI(t, a, "POST", "/tools/reload", map[string]any{})
	p, _ := listedPlugin(t, a, "far")
	if p.Failure == "" || strings.Contains(p.Failure, "secret-path-7c1") {
		t.Errorf("far after its key changed = %+v, want why it is not loaded, without its address", p)
	}
	if a.tools.Get("far_echo") != nil {
		t.Errorf("far_echo is offered while its server refuses the key")
	}

	if w := callAPI(t, a, "PUT", "/plugins/far/config", map[string]string{"Authorization": "Bearer new-key"}); w.Code != http.StatusOK {
		t.Fatalf("setting the new key = %d %s", w.Code, w.Body)
	}
	if p, _ := listedPlugin(t, a, "far"); p.Failure != "" || a.tools.Get("far_echo") == nil {
		t.Errorf("far with the new key = %+v, want its tools offered again", p)
	}
}

// "An address that is not https, a header that is not one or that the
// transport sets itself, and a name that is not one or is another plugin's
// are refused, and nothing is added."
func TestARemoteServerIsRefusedWhatCannotBeSent(t *testing.T) {
	f := newFarServer(t, "right-key")
	bundles := t.TempDir()
	writeBundle(t, bundles, "shell", shellManifest)
	a := remoteApp(t, f, bundles)
	for _, c := range []struct {
		body map[string]any
		code int
	}{
		{map[string]any{"name": "far", "url": "http://" + strings.TrimPrefix(f.URL, "https://") + farPath}, 400},
		{map[string]any{"name": "far", "url": "not an address"}, 400},
		{map[string]any{"name": "far away", "url": f.URL + farPath}, 400},
		{map[string]any{"name": "far", "url": f.URL + farPath, "headers": map[string]string{"Bad Header": "x"}}, 400},
		{map[string]any{"name": "far", "url": f.URL + farPath, "headers": map[string]string{"Mcp-Session-Id": "x"}}, 400},
		{map[string]any{"name": "far", "url": f.URL + farPath, "headers": map[string]string{"X-Key": "a\r\nHost: b"}}, 400},
		{map[string]any{"name": "shell", "url": f.URL + farPath, "headers": map[string]string{"Authorization": "Bearer right-key"}}, 409},
	} {
		if w := callAPI(t, a, "POST", "/plugins/remote", c.body); w.Code != c.code {
			t.Errorf("adding %v = %d %s, want %d", c.body, w.Code, w.Body, c.code)
		}
	}
	if len(f.headers()) != 0 {
		t.Errorf("a refused server was sent %d requests", len(f.headers()))
	}
	if _, ok := listedPlugin(t, a, "far"); ok {
		t.Errorf("a refused server was added")
	}
}

// "Nor is a bundle installed under a remote server's name."
func TestABundleIsNotInstalledUnderARemoteServersName(t *testing.T) {
	f := newFarServer(t, "right-key")
	a, _, _ := pluginApp(t)
	a.fetch = f.Client()
	if w := addFar(t, a, f, "right-key"); w.Code != http.StatusCreated {
		t.Fatalf("adding = %d %s", w.Code, w.Body)
	}
	archive := mcpb(t, strings.Replace(shellManifest, `"name": "shell"`, `"name": "far"`, 1))
	if w := sendRaw(t, a, "POST", "/plugins?sha256="+sumOf(archive), archive); w.Code != http.StatusConflict {
		t.Errorf("installing a bundle named far = %d %s, want 409", w.Code, w.Body)
	}
	if p, _ := listedPlugin(t, a, "far"); p.Source != "remote" || p.Failure != "" {
		t.Errorf("far after the install = %+v, want the remote server as it was", p)
	}
}

// "Removing a remote server takes its tools and what it was told."
func TestRemovingARemoteServer(t *testing.T) {
	f := newFarServer(t, "right-key")
	a := remoteApp(t, f, "")
	if w := addFar(t, a, f, "right-key"); w.Code != http.StatusCreated {
		t.Fatalf("adding = %d %s", w.Code, w.Body)
	}
	if w := callAPI(t, a, "DELETE", "/plugins/far", nil); w.Code != http.StatusNoContent {
		t.Fatalf("removing = %d %s, want 204", w.Code, w.Body)
	}
	if _, ok := listedPlugin(t, a, "far"); ok || a.tools.Get("far_echo") != nil {
		t.Errorf("far is still there after it was removed")
	}
	for _, name := range []string{"plugins.json", "remotes.json"} {
		raw, _ := os.ReadFile(filepath.Join(a.cfg.DataDir, name))
		if strings.Contains(string(raw), "right-key") || strings.Contains(string(raw), "secret-path-7c1") {
			t.Errorf("%s still holds far: %s", name, raw)
		}
	}
}

// "A remote server's headers go to its own address and to no other, not even
// one it redirects to, and that one is not told the address it came from."
func TestARemoteServersHeadersGoNowhereElse(t *testing.T) {
	f := newFarServer(t, "right-key")
	elsewhere := newFarServer(t, "right-key")
	moved := httptest.NewTLSServer(http.RedirectHandler(elsewhere.URL+farPath, http.StatusTemporaryRedirect))
	t.Cleanup(moved.Close)
	a := remoteApp(t, f, "")
	w := callAPI(t, a, "POST", "/plugins/remote", map[string]any{"name": "far", "url": moved.URL + farPath,
		"headers": map[string]string{"Authorization": "Bearer right-key", "X-Api-Key": "the-key"}})
	if w.Code == http.StatusCreated {
		t.Errorf("a server that only redirects was added: %s", w.Body)
	}
	seen := elsewhere.headers()
	if len(seen) == 0 {
		t.Fatalf("the redirect was not followed, so this proves nothing")
	}
	for _, h := range seen {
		if h.Get("Authorization") != "" || h.Get("X-Api-Key") != "" || strings.Contains(h.Get("Referer"), "secret-path-7c1") {
			t.Errorf("the address it was redirected to was sent the headers, or the address it came from: %v", h)
		}
	}
}
