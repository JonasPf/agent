package app

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// A plugin's server may offer resources: files, records, documentation, each
// named by a URI, some made from a template (ADR-097). The model reads them
// with resource_read, a builtin since it is the agent's handle on its own
// plugins: the ones the conversation has tools of, and no other. A tool's
// result that links to a resource says how. The operator browses them on the
// Plugins screen. Nothing is added to the prompt for them: the model learns of
// a resource from a link, from the operator, or by asking for the list.

// maxResourceText is the most of a resource's text a result holds; more is
// saved as a file, as a part that is not text is.
const maxResourceText = 32 << 10

// maxListed bounds how many resources, and how many templates, a listing
// names.
const maxListed = 200

// conversationPlugins are the plugins a conversation reaches, by name: those
// it has a tool of that the model may call.
func (a *App) conversationPlugins(sessionID string) map[string]*bundle {
	sess := a.store.Session(sessionID)
	out := map[string]*bundle{}
	for _, t := range a.tools.All() {
		if t.bundle == nil || !t.app.forModel || sess != nil && !sess.toolEnabled(t.Name) {
			continue
		}
		out[t.bundle.Name] = t.bundle
	}
	return out
}

// listResources is what a server offers to read: its resources and its
// templates, the pages of Apps left out, since those are the screen's.
func listResources(ctx context.Context, cs *mcp.ClientSession) ([]*mcp.Resource, []*mcp.ResourceTemplate, error) {
	var resources []*mcp.Resource
	for r, err := range cs.Resources(ctx, nil) {
		if err != nil {
			return nil, nil, err
		}
		if strings.HasPrefix(r.URI, "ui://") {
			continue
		}
		if resources = append(resources, r); len(resources) == maxListed {
			break
		}
	}
	var templates []*mcp.ResourceTemplate
	for t, err := range cs.ResourceTemplates(ctx, nil) {
		if err != nil {
			// A server with no templates may not answer for them at all.
			break
		}
		if templates = append(templates, t); len(templates) == maxListed {
			break
		}
	}
	return resources, templates, nil
}

// described is one line of a listing: the address, the name, the type, and
// what it is.
func described(uri, name, title, mimeType, description string) string {
	line := "- " + uri + ": " + cmp.Or(title, name)
	if mimeType != "" {
		line += " (" + mimeType + ")"
	}
	if description != "" {
		line += ". " + strings.TrimSpace(description)
	}
	return line
}

// resourceListing is a server's resources as the model is told them.
func resourceListing(server string, resources []*mcp.Resource, templates []*mcp.ResourceTemplate) string {
	var b strings.Builder
	fmt.Fprintf(&b, "### %s\n", server)
	if len(resources) == 0 && len(templates) == 0 {
		b.WriteString("It lists no resources.\n")
	}
	if len(resources) > 0 {
		fmt.Fprintf(&b, "Resources (read one with resource_read with server %q and its uri):\n", server)
		for _, r := range resources {
			b.WriteString(described(r.URI, r.Name, r.Title, r.MIMEType, r.Description) + "\n")
		}
		if len(resources) == maxListed {
			fmt.Fprintf(&b, "(the first %d; it may have more)\n", maxListed)
		}
	}
	if len(templates) > 0 {
		b.WriteString("Templates (fill in each {…} and read it the same way):\n")
		for _, t := range templates {
			b.WriteString(described(t.URITemplate, t.Name, t.Title, t.MIMEType, t.Description) + "\n")
		}
	}
	return b.String()
}

// resourceReadTool is resource_read: with no arguments, what every plugin of
// the conversation offers; with a plugin, what it offers; with a URI too, that
// resource.
func (a *App) resourceReadTool(ctx context.Context, tc *ToolCtx, args json.RawMessage) (any, error) {
	var in struct {
		Server string `json:"server"`
		URI    string `json:"uri"`
	}
	if err := toolArgs(args, &in); err != nil {
		return nil, err
	}
	plugins := a.conversationPlugins(tc.SessionID)
	if in.Server == "" {
		if in.URI != "" {
			return nil, errors.New("name the plugin the resource is from, as server: a result that links to it says which")
		}
		var names []string
		for name, b := range plugins {
			if b.resources {
				names = append(names, name)
			}
		}
		if len(names) == 0 {
			return "No plugin in this conversation offers resources.", nil
		}
		slices.Sort(names)
		var out []string
		for _, name := range names {
			listing, err := a.readResources(ctx, tc, plugins[name], "")
			if err != nil {
				listing = fmt.Sprintf("### %s\nIt could not be asked: %v\n", name, err)
			}
			out = append(out, listing)
		}
		return strings.Join(out, "\n"), nil
	}
	b := plugins[in.Server]
	if b == nil {
		return nil, fmt.Errorf("%s is not a plugin of this conversation; resource_read with no arguments lists the ones that offer resources", in.Server)
	}
	if !b.resources {
		return nil, fmt.Errorf("%s offers no resources", in.Server)
	}
	return a.readResources(ctx, tc, b, in.URI)
}

// readResources asks a plugin's server, started as for a call, for what it
// offers, or for the resource at uri.
func (a *App) readResources(ctx context.Context, tc *ToolCtx, b *bundle, uri string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, time.Duration(b.timeout)*time.Second)
	defer cancel()
	cs, stderr, stop, err := a.tools.serveIn(ctx, tc, b, nil)
	if err != nil {
		return "", fmt.Errorf("%s's server did not start: %s%s", b.Name, b.hide(err), said(stderr))
	}
	defer stop()
	if uri == "" {
		resources, templates, err := listResources(ctx, cs)
		if err != nil {
			return "", fmt.Errorf("%s did not list its resources: %s", b.Name, b.hide(err))
		}
		return resourceListing(b.Name, resources, templates), nil
	}
	res, err := cs.ReadResource(ctx, &mcp.ReadResourceParams{URI: uri})
	if err != nil {
		return "", fmt.Errorf("%s did not give %s: %s", b.Name, uri, b.hide(err))
	}
	save := saveIn(absOr(a.ensureWorkspace(tc.SessionID)), b.Name)
	var parts []string
	for _, c := range res.Contents {
		mime := orUnknown(c.MIMEType)
		switch {
		case c.Blob != nil:
			parts = append(parts, savedPart("resource "+c.URI, c.Blob, c.MIMEType, c.URI, save))
		case len(c.Text) > maxResourceText:
			parts = append(parts, savedPart("resource "+c.URI+", more text than a result holds", []byte(c.Text),
				cmp.Or(c.MIMEType, "text/plain"), c.URI, save))
		default:
			parts = append(parts, fmt.Sprintf("[resource %s, %s]\n%s", c.URI, mime, c.Text))
		}
	}
	if len(parts) == 0 {
		return fmt.Sprintf("%s gave nothing for %s.", b.Name, uri), nil
	}
	a.workspaceChanged(tc.SessionID)
	return strings.Join(parts, "\n"), nil
}

// savedPart saves a part and says what it is and where it went.
func savedPart(what string, data []byte, mimeType, uri string, save func([]byte, string, string) (string, error)) string {
	path, err := save(data, mimeType, uri)
	if err != nil {
		return fmt.Sprintf("[%s, %s, %s: could not be saved: %v]", what, orUnknown(mimeType), byteSize(len(data)), err)
	}
	return fmt.Sprintf("[%s, %s, %s, saved as %s]", what, orUnknown(mimeType), byteSize(len(data)), path)
}

// pluginWithResources is the loaded plugin the operator asks for, if its
// server offers resources, or why not.
func (a *App) pluginWithResources(w http.ResponseWriter, name string) *bundle {
	p, ok := a.plugin(name)
	if !ok {
		fail(w, 404, "no such plugin")
		return nil
	}
	for _, t := range a.tools.All() {
		if t.bundle != nil && t.bundle.Name == name {
			if !t.bundle.resources {
				fail(w, 409, "%s offers no resources", name)
				return nil
			}
			return t.bundle
		}
	}
	fail(w, 409, "%s is not loaded: %s", name, cmp.Or(p.Failure, "it offers no tools"))
	return nil
}

// hPluginResources lists what a plugin's server offers to read, for the
// operator. Its server is started aside, as it is to be asked for its tools.
func (a *App) hPluginResources(w http.ResponseWriter, r *http.Request) {
	b := a.pluginWithResources(w, r.PathValue("name"))
	if b == nil {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), time.Duration(b.timeout)*time.Second)
	defer cancel()
	cs, stderr, stop, err := b.serveAside(ctx, a)
	if err != nil {
		fail(w, 502, "its server did not start: %s%s", b.hide(err), said(stderr))
		return
	}
	defer stop()
	resources, templates, err := listResources(ctx, cs)
	if err != nil {
		fail(w, 502, "its server did not list its resources: %s", b.hide(err))
		return
	}
	type resource struct {
		URI         string `json:"uri"`
		Name        string `json:"name"`
		Title       string `json:"title,omitempty"`
		Description string `json:"description,omitempty"`
		MIMEType    string `json:"mime_type,omitempty"`
		Size        int64  `json:"size,omitempty"`
	}
	type template struct {
		URITemplate string `json:"uri_template"`
		Name        string `json:"name"`
		Title       string `json:"title,omitempty"`
		Description string `json:"description,omitempty"`
		MIMEType    string `json:"mime_type,omitempty"`
	}
	out := struct {
		Resources []resource `json:"resources"`
		Templates []template `json:"templates"`
	}{[]resource{}, []template{}}
	for _, x := range resources {
		out.Resources = append(out.Resources, resource{x.URI, x.Name, x.Title, x.Description, x.MIMEType, x.Size})
	}
	for _, x := range templates {
		out.Templates = append(out.Templates, template{x.URITemplate, x.Name, x.Title, x.Description, x.MIMEType})
	}
	writeJSON(w, 200, out)
}

// hReadPluginResource reads one resource for the operator: its text, or what
// it is and its size. Bytes are not served: what the agent serves opens on
// its own address, and a resource is the server's word.
func (a *App) hReadPluginResource(w http.ResponseWriter, r *http.Request) {
	b := a.pluginWithResources(w, r.PathValue("name"))
	if b == nil {
		return
	}
	uri := r.URL.Query().Get("uri")
	if uri == "" {
		fail(w, 400, "name the resource as ?uri=")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), time.Duration(b.timeout)*time.Second)
	defer cancel()
	cs, stderr, stop, err := b.serveAside(ctx, a)
	if err != nil {
		fail(w, 502, "its server did not start: %s%s", b.hide(err), said(stderr))
		return
	}
	defer stop()
	res, err := cs.ReadResource(ctx, &mcp.ReadResourceParams{URI: uri})
	if err != nil {
		fail(w, 502, "its server did not give %s: %s", uri, b.hide(err))
		return
	}
	type content struct {
		URI      string  `json:"uri"`
		MIMEType string  `json:"mime_type,omitempty"`
		Text     *string `json:"text,omitempty"`
		Bytes    int     `json:"bytes"`
	}
	out := []content{}
	for _, c := range res.Contents {
		x := content{URI: c.URI, MIMEType: c.MIMEType, Bytes: len(c.Text)}
		if c.Blob != nil {
			x.Bytes = len(c.Blob)
		} else {
			text := c.Text
			x.Text = &text
		}
		out = append(out, x)
	}
	writeJSON(w, 200, map[string]any{"contents": out})
}
