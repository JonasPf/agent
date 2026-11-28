package app

import (
	"encoding/json"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// resourceResults runs a conversation on the rich bundle whose model makes
// calls, and answers what each call of resource_read, and of parts, was
// answered, in order.
func resourceResults(t *testing.T, cfg SessionConfig, calls ...toolStep) (*App, *Session, []toolResult) {
	t.Helper()
	bundles := t.TempDir()
	writeBundle(t, bundles, "rich", richManifest)
	writeBundle(t, bundles, "shell", shellManifest)
	a, failures := bundleApp(t, bundles)
	if len(failures) > 0 {
		t.Fatalf("the bundles did not load: %+v", failures)
	}
	srv := scriptedModel(t, append(calls, toolStep{text: "Done."})...)
	a.or.base = srv.URL
	cfg.Model = "test/model"
	s, _ := a.NewSession(cfg, "")
	if err := a.SendUserMessage(s.ID, "read the resources"); err != nil {
		t.Fatal(err)
	}
	settle(t, a, s.ID)
	var out []toolResult
	for _, e := range a.store.Entries(s.ID) {
		if e.Role == "tool" && (e.ToolName == "resource_read" || e.ToolName == "parts") {
			var res toolResult
			_ = json.Unmarshal(e.ToolResult, &res)
			out = append(out, res)
		}
	}
	if len(out) != len(calls) {
		t.Fatalf("%d results, want %d: %+v", len(out), len(calls), a.store.Entries(s.ID))
	}
	return a, s, out
}

// "A tool's result names a resource it links to with its plugin, and says
// resource_read reads it. resource_read with no arguments lists the resources
// and templates of every plugin in the conversation whose server offers them;
// with a plugin and a URI it reads that resource, a template's filled in. A
// resource's text is the result; one that is not text, or is more text than a
// result holds, is saved under tool-output/ and named with its path."
func TestTheModelReadsAPluginsResources(t *testing.T) {
	read := func(args string) toolStep { return toolStep{tool: "resource_read", args: args} }
	a, s, res := resourceResults(t, SessionConfig{},
		toolStep{tool: "parts", args: "{}"},
		read(`{}`),
		read(`{"server":"rich","uri":"file:///far.txt"}`),
		read(`{"server":"rich","uri":"file:///days/monday.txt"}`),
		read(`{"server":"rich","uri":"file:///blob.bin"}`),
		read(`{"server":"rich","uri":"file:///big.txt"}`))
	parts, list, far, day, blob, big := res[0], res[1], res[2], res[3], res[4], res[5]
	if !strings.Contains(parts.Content, "file:///far.txt") || !strings.Contains(parts.Content, `resource_read with server "rich"`) {
		t.Errorf("the link in a result does not say how to read it:\n%s", parts.Content)
	}
	for _, want := range []string{"rich", "file:///notes.txt", "Some notes.", "file:///days/{day}.txt", "What happened on a day."} {
		if !list.OK || !strings.Contains(list.Content, want) {
			t.Errorf("the listing does not say %q:\n%+v", want, list)
		}
	}
	if strings.Contains(list.Content, "shell") {
		t.Errorf("a plugin that offers no resources is listed:\n%s", list.Content)
	}
	if !far.OK || !strings.Contains(far.Content, "Far away, and read.") {
		t.Errorf("reading far.txt = %+v", far)
	}
	if !day.OK || !strings.Contains(day.Content, "the day monday") {
		t.Errorf("reading a template's resource = %+v", day)
	}
	dir := a.ensureWorkspace(s.ID)
	if !blob.OK || !strings.Contains(blob.Content, "tool-output/rich-1.bin") {
		t.Errorf("reading blob.bin = %+v, want where it was saved", blob)
	}
	if got, _ := os.ReadFile(filepath.Join(dir, "tool-output", "rich-1.bin")); string(got) != string(richBlob) {
		t.Errorf("the saved blob = %q", got)
	}
	if !big.OK || !strings.Contains(big.Content, "tool-output/rich-2.txt") || len(big.Content) > 2000 {
		t.Errorf("reading big.txt = %d bytes, want it saved and named: %.300s", len(big.Content), big.Content)
	}
	if got, _ := os.ReadFile(filepath.Join(dir, "tool-output", "rich-2.txt")); !strings.HasPrefix(string(got), "all work and no play") {
		t.Errorf("the saved text = %.40q", got)
	}
}

// "resource_read reaches only the plugins the conversation has tools of, and
// says so of any other, and of one whose server offers no resources."
func TestResourceReadReachesOnlyTheConversationsPlugins(t *testing.T) {
	read := func(args string) toolStep { return toolStep{tool: "resource_read", args: args} }
	_, _, res := resourceResults(t, SessionConfig{EnabledTools: []string{"sh", "resource_read"}},
		read(`{}`),
		read(`{"server":"rich","uri":"file:///far.txt"}`),
		read(`{"server":"shell"}`))
	if !res[0].OK || !strings.Contains(res[0].Content, "No plugin in this conversation offers resources") {
		t.Errorf("listing with no plugin that offers them = %+v", res[0])
	}
	if res[1].OK || strings.Contains(res[1].Content, "Far away") || !strings.Contains(res[1].Error, "not a plugin of this conversation") {
		t.Errorf("reading another conversation's plugin = %+v, want it refused", res[1])
	}
	if res[2].OK || !strings.Contains(res[2].Error, "offers no resources") {
		t.Errorf("reading a plugin that offers none = %+v", res[2])
	}
}

// "The Plugins screen says which plugins offer resources; the operator lists
// a plugin's resources and templates, and reads one: its text, or its type and
// size when it is not text."
func TestTheOperatorBrowsesAPluginsResources(t *testing.T) {
	bundles := t.TempDir()
	writeBundle(t, bundles, "rich", richManifest)
	writeBundle(t, bundles, "shell", shellManifest)
	a, _ := bundleApp(t, bundles)
	plugins := pluginsOf(t, a)
	if !plugins["rich"].Resources || plugins["shell"].Resources {
		t.Errorf("resources: rich %v, shell %v; want rich alone", plugins["rich"].Resources, plugins["shell"].Resources)
	}
	w := callAPI(t, a, "GET", "/plugins/rich/resources", nil)
	var listed struct {
		Resources []map[string]any `json:"resources"`
		Templates []map[string]any `json:"templates"`
	}
	_ = json.Unmarshal(w.Body.Bytes(), &listed)
	if w.Code != http.StatusOK || len(listed.Resources) != 4 || len(listed.Templates) != 1 ||
		listed.Templates[0]["uri_template"] != "file:///days/{day}.txt" {
		t.Errorf("rich's resources = %d %s", w.Code, w.Body)
	}
	readOne := func(uri string) (int, map[string]any) {
		w := callAPI(t, a, "GET", "/plugins/rich/resources/read?uri="+url.QueryEscape(uri), nil)
		var out struct {
			Contents []map[string]any `json:"contents"`
		}
		_ = json.Unmarshal(w.Body.Bytes(), &out)
		if len(out.Contents) == 0 {
			return w.Code, nil
		}
		return w.Code, out.Contents[0]
	}
	if code, c := readOne("file:///notes.txt"); code != 200 || c["text"] != "a note" {
		t.Errorf("reading notes.txt = %d %v", code, c)
	}
	if code, c := readOne("file:///blob.bin"); code != 200 || c["text"] != nil || c["bytes"] != float64(4) ||
		c["mime_type"] != "application/octet-stream" {
		t.Errorf("reading blob.bin = %d %v, want its type and size and not its bytes", code, c)
	}
	if w := callAPI(t, a, "GET", "/plugins/shell/resources", nil); w.Code != http.StatusConflict {
		t.Errorf("a plugin that offers none = %d %s, want 409", w.Code, w.Body)
	}
	if w := callAPI(t, a, "GET", "/plugins/none/resources", nil); w.Code != http.StatusNotFound {
		t.Errorf("no such plugin = %d", w.Code)
	}
}
