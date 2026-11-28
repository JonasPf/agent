package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// A remote server is an MCP server at an https address, which the operator
// adds on the Plugins screen (ADR-095). It is a plugin like a bundle: its tools
// are offered and called the same way, its headers (an API key) are its
// settings, kept beside the bundles' values and never served. Nothing of it
// runs here, so there is nothing to look inside before it is added; it is
// asked what it offers, and refused if it does not answer. Like a bundle's
// server it is connected to for each call and listing, and let go after.

// remoteListTimeout bounds asking a remote server what it offers. Every load
// asks every remote server, so one that does not answer is given up on soon.
const remoteListTimeout = 10 * time.Second

// remoteRecord is a remote server as it is kept: its address, and the names
// of the headers it is sent, whose values are kept with the bundles' values.
type remoteRecord struct {
	URL     string   `json:"url"`
	Headers []string `json:"headers"`
	Timeout int      `json:"timeout_seconds,omitempty"`
	// OAuth is set for a server that is signed in to (ADR-096).
	OAuth bool `json:"oauth,omitempty"`
}

// remotesPath holds the remote servers, mode 0600 like the values: an address
// may carry a key of its own (some services put one in the path).
func (a *App) remotesPath() string { return filepath.Join(a.cfg.DataDir, "remotes.json") }

func (a *App) remoteServers() map[string]remoteRecord {
	out := map[string]remoteRecord{}
	if b, err := os.ReadFile(a.remotesPath()); err == nil {
		_ = json.Unmarshal(b, &out)
	}
	return out
}

func (a *App) saveRemoteServers(v map[string]remoteRecord) error {
	return saveKept(a.remotesPath(), v)
}

// saveKept writes v as the JSON at path, readable by the agent alone, and
// whole: a write that fails leaves what was there.
func saveKept(path string, v any) error {
	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

// remoteAddress reads the address a remote server is reached at. The error
// does not repeat it, since it may carry a key.
func remoteAddress(raw string) (*url.URL, error) {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.Host == "" {
		return nil, fmt.Errorf("a remote server is reached at an https address, and that is not one")
	}
	if u.User != nil {
		return nil, fmt.Errorf("the address holds a user name; send it in an Authorization header instead")
	}
	return u, nil
}

// transportHeaders are the headers the transport sets itself, which the
// operator cannot set in its place.
var transportHeaders = []string{"Host", "Content-Length", "Content-Type", "Accept", "Connection",
	"Transfer-Encoding", "Te", "Upgrade", "Last-Event-Id"}

// validHeader refuses a header that could not be sent as it is, or that would
// take the place of one the transport sets.
func validHeader(name, value string) error {
	if name == "" {
		return fmt.Errorf("a header needs a name")
	}
	for _, r := range name {
		if !(r >= '0' && r <= '9' || r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || strings.ContainsRune("!#$%&'*+-.^_`|~", r)) {
			return fmt.Errorf("%q is not a header name", name)
		}
	}
	canon := http.CanonicalHeaderKey(name)
	if slices.Contains(transportHeaders, canon) || strings.HasPrefix(canon, "Mcp-") {
		return fmt.Errorf("%s is set by the agent itself", canon)
	}
	if strings.ContainsAny(value, "\r\n\x00") {
		return fmt.Errorf("the value of %s holds a line break", canon)
	}
	return nil
}

// remoteBundle is a remote server as a plugin, with the headers' values that
// are set.
func remoteBundle(name string, rec remoteRecord, values map[string]string) *bundle {
	b := &bundle{Name: name, remote: rec.URL, timeout: defaultBundleTimeout, headers: map[string]string{}}
	if rec.Timeout > 0 {
		b.timeout = rec.Timeout
	}
	for _, h := range rec.Headers {
		v, set := values[h]
		b.config = append(b.config, PluginSetting{Key: h, Required: true, Sensitive: true, Set: set,
			Description: "Sent in every request to " + b.host() + "."})
		if set {
			b.headers[h] = v
		} else {
			b.needs = append(b.needs, h)
		}
	}
	// A server signed in to may need an app the operator registered with its
	// authorization server by hand; neither value is required.
	if rec.OAuth {
		b.oauth = true
		_, id := values[oauthClientID]
		_, secret := values[oauthClientSecret]
		b.config = append(b.config,
			PluginSetting{Key: oauthClientID, Title: "Client ID", Set: id,
				Description: "Only when its authorization server does not register the agent itself: the ID of an app registered there by hand."},
			PluginSetting{Key: oauthClientSecret, Title: "Client secret", Sensitive: true, Set: secret,
				Description: "That app's secret, when it has one."})
	}
	return b
}

// host is where a remote server is: all of its address that is shown.
func (b *bundle) host() string {
	if u, err := url.Parse(b.remote); err == nil {
		return u.Host
	}
	return ""
}

// hide is what an error says with a remote server's address taken out, but
// for its host: the error goes to the screen and to the model, and the
// address may carry a key.
func (b *bundle) hide(err error) string {
	s := err.Error()
	u, perr := url.Parse(b.remote)
	if b.remote == "" || perr != nil {
		return s
	}
	shown := u.Scheme + "://" + u.Host + "/…"
	for _, whole := range []string{b.remote, u.String(), u.Redacted()} {
		s = strings.ReplaceAll(s, whole, shown)
	}
	for _, part := range []string{u.RequestURI(), u.EscapedPath(), u.Path, u.RawQuery} {
		if len(part) > 1 {
			s = strings.ReplaceAll(s, part, "…")
		}
	}
	return s
}

// serverHeaders adds a remote server's headers to the requests that go to its
// own scheme and host, and to no others: a request a redirect sends elsewhere
// goes without them.
type serverHeaders struct {
	base    http.RoundTripper
	scheme  string
	host    string
	headers map[string]string
}

func (s *serverHeaders) RoundTrip(r *http.Request) (*http.Response, error) {
	if len(s.headers) > 0 && r.URL.Scheme == s.scheme && strings.EqualFold(r.URL.Host, s.host) {
		r = r.Clone(r.Context())
		for k, v := range s.headers {
			r.Header.Set(k, v)
		}
	}
	return s.base.RoundTrip(r)
}

// serveRemote connects to a remote server. The caller closes what it is
// given. A remote server writes nothing the agent can read but its answers,
// so the log is empty.
func (b *bundle) serveRemote(ctx context.Context, a *App,
	progress func(*mcp.ProgressNotificationParams)) (*mcp.ClientSession, *serverLog, func(), error) {
	log := &serverLog{}
	if _, err := remoteAddress(b.remote); err != nil {
		return nil, log, nil, err
	}
	client := b.httpClient(a)
	// Each call is a connection of its own, as a bundle's is a process of its
	// own, so there is nothing to listen for between calls.
	transport := &mcp.StreamableClientTransport{Endpoint: b.remote, HTTPClient: client, DisableStandaloneSSE: true}
	if b.oauth {
		transport.OAuthHandler = &signedInClient{a: a, name: b.Name, client: client}
	}
	cs, err := mcpClient(progress).Connect(ctx, transport, nil)
	if err != nil {
		return nil, log, nil, err
	}
	return cs, log, func() { _ = cs.Close() }, nil
}

// httpClient is what a remote server, and its authorization server, are
// reached with: https alone, the server's headers sent to its own address and
// no other, and no Referer to say where a redirect came from.
func (b *bundle) httpClient(a *App) *http.Client {
	base := http.DefaultTransport
	if a.fetch != nil && a.fetch.Transport != nil {
		base = a.fetch.Transport
	}
	u, _ := url.Parse(b.remote)
	return &http.Client{
		Transport: &serverHeaders{base: base, scheme: u.Scheme, host: u.Host, headers: b.headers},
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			// The client would tell where it is sent the address it came from,
			// which may carry a key.
			req.Header.Del("Referer")
			if req.URL.Scheme != "https" {
				return errors.New("it redirected to an address that is not https")
			}
			if len(via) >= 5 {
				return errors.New("it redirected five times")
			}
			return nil
		},
	}
}

// examineRemote asks a remote server what it offers: what the Plugins screen
// says of it, and the tools to offer if nothing is wrong. One whose headers
// are not all set is not asked.
func (a *App) examineRemote(name string, rec remoteRecord, values map[string]string) (Plugin, []*Tool) {
	b := remoteBundle(name, rec, values)
	p := Plugin{Name: name, Source: sourceRemote, Host: b.host(), Tools: []string{},
		Config: b.config, Needs: b.needs, Reads: []string{}, Timeout: b.timeout}
	if p.Config == nil {
		p.Config = []PluginSetting{}
	}
	if p.Needs == nil {
		p.Needs = []string{}
	}
	if len(b.needs) > 0 {
		return p, nil
	}
	if b.oauth {
		st, ok := a.signedIn(name)
		p.SignIn = &PluginSignIn{SignedIn: ok}
		if !ok {
			return p, nil
		}
		if u, err := url.Parse(st.AuthURL); err == nil {
			p.SignIn.At = u.Host
		}
	}
	tools, err := b.tools(a)
	if err != nil {
		p.Failure = err.Error()
		return p, nil
	}
	p.Version, p.Description, p.Resources = b.Version, b.Description, b.resources
	for _, t := range tools {
		p.Tools = append(p.Tools, t.Name)
	}
	return p, tools
}

// examined is a plugin as it was found, and the tools it would offer.
type examined struct {
	p     Plugin
	tools []*Tool
}

// examineRemotes asks every remote server what it offers, all at once, so
// that one slow to answer holds up only itself; in name order.
func (a *App) examineRemotes() []examined {
	if a == nil || a.cfg.DataDir == "" {
		return nil
	}
	recs, values := a.remoteServers(), a.pluginValues()
	names := make([]string, 0, len(recs))
	for name := range recs {
		names = append(names, name)
	}
	slices.Sort(names)
	out := make([]examined, len(names))
	var wg sync.WaitGroup
	for i, name := range names {
		wg.Add(1)
		go func() {
			defer wg.Done()
			p, tools := a.examineRemote(name, recs[name], values[name])
			out[i] = examined{p, tools}
		}()
	}
	wg.Wait()
	return out
}

// hAddRemote adds a remote server: the operator names it and says where it is
// and what headers it is sent. It is asked what it offers first, and one that
// does not answer is not added.
func (a *App) hAddRemote(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Name    string            `json:"name"`
		URL     string            `json:"url"`
		Headers map[string]string `json:"headers"`
		Timeout int               `json:"timeout_seconds"`
	}
	if err := readJSON(r, &in); err != nil {
		fail(w, 400, "%v", err)
		return
	}
	if err := validAuthoredName(in.Name); err != nil {
		fail(w, 400, "%v", err)
		return
	}
	if _, err := remoteAddress(in.URL); err != nil {
		fail(w, 400, "%v", err)
		return
	}
	if in.Timeout < 0 || in.Timeout > 3600 {
		fail(w, 400, "timeout_seconds is from 1 to 3600, or left out for %d", defaultBundleTimeout)
		return
	}
	values := map[string]string{}
	for k, v := range in.Headers {
		if err := validHeader(k, v); err != nil {
			fail(w, 400, "%v", err)
			return
		}
		canon := http.CanonicalHeaderKey(k)
		if _, twice := values[canon]; twice {
			fail(w, 400, "%s is named twice", canon)
			return
		}
		values[canon] = v
	}
	rec := remoteRecord{URL: in.URL, Timeout: in.Timeout, Headers: []string{}}
	for k := range values {
		rec.Headers = append(rec.Headers, k)
	}
	slices.Sort(rec.Headers)

	a.pluginMu.Lock()
	defer a.pluginMu.Unlock()
	if _, ok := a.plugin(in.Name); ok {
		fail(w, 409, "there is already a plugin named %s", in.Name)
		return
	}
	p, tools := a.examineRemote(in.Name, rec, values)
	// A server given no headers that asks for a token is signed in to: it is
	// added, and offers its tools once the operator has signed in.
	if p.Failure != "" && len(values) == 0 {
		b := remoteBundle(in.Name, rec, values)
		ctx, cancel := context.WithTimeout(r.Context(), remoteListTimeout)
		_, resp, err := b.challenge(ctx, b.httpClient(a))
		if err == nil {
			if asksToSignIn(resp) {
				rec.OAuth = true
				p, tools = a.examineRemote(in.Name, rec, values)
			}
			resp.Body.Close()
		}
		cancel()
	}
	if p.Failure == "" {
		a.tools.mu.RLock()
		p.Failure = a.tools.taken(p, tools, false)
		a.tools.mu.RUnlock()
	}
	if p.Failure != "" {
		fail(w, 409, "%s is not added: %s", in.Name, p.Failure)
		return
	}
	recs := a.remoteServers()
	recs[in.Name] = rec
	if err := a.saveRemoteServers(recs); err != nil {
		fail(w, 500, "%v", err)
		return
	}
	kept := a.pluginValues()
	kept[in.Name] = values
	if err := a.savePluginValues(kept); err != nil {
		fail(w, 500, "%v", err)
		return
	}
	a.ReloadTools("")
	added, _ := a.plugin(in.Name)
	writeJSON(w, 201, added)
}
