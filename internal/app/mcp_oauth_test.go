package app

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

// signInServer is a remote MCP server that takes only tokens from its own
// authorization server, each at an https address of its own: they stand in
// for the public web. The authorization server registers clients itself
// when dcr is set; otherwise it knows only the app registered by hand,
// by-hand with secret s3cret.
type signInServer struct {
	mcp, as   *httptest.Server
	dcr       bool
	expiresIn int

	mu       sync.Mutex
	clients  map[string]string // id → secret
	codes    map[string]grantOf
	valid    map[string]bool // access tokens
	refresh  map[string]bool
	issued   int
	seen     []string     // Authorization headers the MCP endpoint was sent
	requests []url.Values // token requests, with a basic-auth secret as client_secret
}

type grantOf struct{ challenge, client, redirect, resource string }

func newSignInServer(t *testing.T, dcr bool) *signInServer {
	t.Helper()
	s := &signInServer{dcr: dcr, expiresIn: 3600, clients: map[string]string{"by-hand": "s3cret"},
		codes: map[string]grantOf{}, valid: map[string]bool{}, refresh: map[string]bool{}}
	s.as = httptest.NewTLSServer(http.HandlerFunc(s.authorize))
	t.Cleanup(s.as.Close)
	h := farMCP()
	s.mcp = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		prm := "/.well-known/oauth-protected-resource" + farPath
		if r.URL.Path == prm {
			writeJSON(w, 200, map[string]any{"resource": s.mcp.URL + farPath, "authorization_servers": []string{s.as.URL}})
			return
		}
		s.mu.Lock()
		s.seen = append(s.seen, r.Header.Get("Authorization"))
		ok := s.valid[strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")]
		s.mu.Unlock()
		if !ok {
			w.Header().Set("WWW-Authenticate", fmt.Sprintf(`Bearer resource_metadata="%s%s"`, s.mcp.URL, prm))
			http.Error(w, "sign in first", http.StatusUnauthorized)
			return
		}
		h.ServeHTTP(w, r)
	}))
	t.Cleanup(s.mcp.Close)
	return s
}

// authorize is the authorization server: its metadata, registration, the
// page the operator signs in at (which signs them in at once), and tokens.
func (s *signInServer) authorize(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	switch r.URL.Path {
	case "/.well-known/oauth-authorization-server":
		meta := map[string]any{"issuer": s.as.URL, "authorization_endpoint": s.as.URL + "/authorize",
			"token_endpoint": s.as.URL + "/token", "response_types_supported": []string{"code"},
			"code_challenge_methods_supported": []string{"S256"}, "authorization_response_iss_parameter_supported": true,
			"token_endpoint_auth_methods_supported": []string{"client_secret_post", "none"}}
		if s.dcr {
			meta["registration_endpoint"] = s.as.URL + "/register"
		}
		writeJSON(w, 200, meta)
	case "/register":
		if !s.dcr {
			http.NotFound(w, r)
			return
		}
		var in map[string]any
		_ = json.NewDecoder(r.Body).Decode(&in)
		id := fmt.Sprintf("dyn-%d", len(s.clients))
		s.clients[id] = ""
		writeJSON(w, 201, map[string]any{"client_id": id, "redirect_uris": in["redirect_uris"], "token_endpoint_auth_method": "none"})
	case "/authorize":
		q := r.URL.Query()
		if _, ok := s.clients[q.Get("client_id")]; !ok || q.Get("code_challenge_method") != "S256" {
			http.Error(w, "who is this?", http.StatusBadRequest)
			return
		}
		s.issued++
		code := fmt.Sprintf("code-%d", s.issued)
		s.codes[code] = grantOf{q.Get("code_challenge"), q.Get("client_id"), q.Get("redirect_uri"), q.Get("resource")}
		back, _ := url.Parse(q.Get("redirect_uri"))
		v := url.Values{"code": {code}, "state": {q.Get("state")}, "iss": {s.as.URL}}
		back.RawQuery = v.Encode()
		http.Redirect(w, r, back.String(), http.StatusFound)
	case "/token":
		_ = r.ParseForm()
		v := r.PostForm
		if id, secret, ok := r.BasicAuth(); ok {
			v.Set("client_id", id)
			v.Set("client_secret", secret)
		}
		s.requests = append(s.requests, v)
		if want := s.clients[v.Get("client_id")]; want != v.Get("client_secret") {
			writeJSON(w, 401, map[string]string{"error": "invalid_client"})
			return
		}
		switch v.Get("grant_type") {
		case "authorization_code":
			g, ok := s.codes[v.Get("code")]
			sum := sha256.Sum256([]byte(v.Get("code_verifier")))
			if !ok || g.challenge != base64.RawURLEncoding.EncodeToString(sum[:]) || g.client != v.Get("client_id") ||
				g.resource != s.mcp.URL+farPath {
				writeJSON(w, 400, map[string]string{"error": "invalid_grant"})
				return
			}
			delete(s.codes, v.Get("code"))
		case "refresh_token":
			if !s.refresh[v.Get("refresh_token")] {
				writeJSON(w, 400, map[string]string{"error": "invalid_grant"})
				return
			}
		default:
			writeJSON(w, 400, map[string]string{"error": "unsupported_grant_type"})
			return
		}
		s.issued++
		access, refresh := fmt.Sprintf("tok-%d", s.issued), fmt.Sprintf("ref-%d", s.issued)
		s.valid[access], s.refresh[refresh] = true, true
		writeJSON(w, 200, map[string]any{"access_token": access, "token_type": "Bearer", "refresh_token": refresh,
			"expires_in": s.expiresIn})
	default:
		http.NotFound(w, r)
	}
}

func (s *signInServer) sent() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]string(nil), s.seen...)
}

func (s *signInServer) tokenRequests() []url.Values {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]url.Values(nil), s.requests...)
}

// agentOrigin is where the operator's browser has the agent open.
const agentOrigin = "https://agent.test"

// startSignIn presses Sign in on the server's card, as the operator's browser
// sends it.
func startSignIn(t *testing.T, a *App, name string) *httptest.ResponseRecorder {
	t.Helper()
	r := httptest.NewRequest("POST", "/plugins/"+name+"/signin", nil)
	r.Host = "agent.test"
	r.Header.Set("Origin", agentOrigin)
	w := httptest.NewRecorder()
	a.routes().ServeHTTP(w, r)
	return w
}

// signInAt is the operator signing in at the address the agent gave: the
// authorization server sends their browser back to the agent with a code,
// and answers where it sent it.
func signInAt(t *testing.T, s *signInServer, address string) *url.URL {
	t.Helper()
	browser := s.as.Client()
	browser.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	resp, err := browser.Get(address)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	back, err := url.Parse(resp.Header.Get("Location"))
	if err != nil || resp.StatusCode != http.StatusFound {
		t.Fatalf("the authorization server answered %d, %q", resp.StatusCode, resp.Header.Get("Location"))
	}
	return back
}

// signIn goes through the whole sign-in and answers the page the operator's
// browser lands on.
func signIn(t *testing.T, a *App, s *signInServer, name string) *httptest.ResponseRecorder {
	t.Helper()
	w := startSignIn(t, a, name)
	if w.Code != http.StatusOK {
		t.Fatalf("starting the sign-in = %d %s", w.Code, w.Body)
	}
	var out struct {
		URL string `json:"url"`
	}
	_ = json.Unmarshal(w.Body.Bytes(), &out)
	back := signInAt(t, s, out.URL)
	return callAPI(t, a, "GET", "/oauth/callback?"+back.RawQuery, nil)
}

func addSignInServer(t *testing.T, a *App, s *signInServer) Plugin {
	t.Helper()
	w := callAPI(t, a, "POST", "/plugins/remote", map[string]any{"name": "far", "url": s.mcp.URL + farPath})
	if w.Code != http.StatusCreated {
		t.Fatalf("adding = %d %s, want 201", w.Code, w.Body)
	}
	var p Plugin
	_ = json.Unmarshal(w.Body.Bytes(), &p)
	return p
}

func signInApp(t *testing.T, s *signInServer) *App {
	t.Helper()
	a, _ := confinedApp(t, t.TempDir(), "", "")
	a.fetch = s.as.Client()
	return a
}

// "A remote server added without headers that asks for a sign-in (OAuth) is
// added, its tools not offered, until the operator signs in from its card.
// The agent registers itself with the server's authorization server where it
// offers that, and sends the operator to sign in there, with PKCE and the
// server named as the resource; the address it comes back to is the agent's
// /oauth/callback. Once back, the server's tools are offered and called with
// the token, which is never served."
func TestARemoteServerIsSignedInTo(t *testing.T) {
	s := newSignInServer(t, true)
	a := signInApp(t, s)
	added := addSignInServer(t, a, s)
	if added.SignIn == nil || added.SignIn.SignedIn || len(added.Tools) != 0 || added.Failure != "" {
		t.Errorf("added = %+v, want a server that needs a sign-in", added)
	}
	if a.tools.Get("far_echo") != nil {
		t.Errorf("far_echo is offered before the sign-in")
	}

	w := startSignIn(t, a, "far")
	if w.Code != http.StatusOK {
		t.Fatalf("starting the sign-in = %d %s", w.Code, w.Body)
	}
	var started struct {
		URL      string `json:"url"`
		Redirect string `json:"redirect"`
	}
	_ = json.Unmarshal(w.Body.Bytes(), &started)
	at, _ := url.Parse(started.URL)
	q := at.Query()
	if at.Host != strings.TrimPrefix(s.as.URL, "https://") || at.Path != "/authorize" || q.Get("client_id") != "dyn-1" ||
		q.Get("redirect_uri") != agentOrigin+"/oauth/callback" || q.Get("code_challenge_method") != "S256" ||
		q.Get("resource") != s.mcp.URL+farPath || started.Redirect != agentOrigin+"/oauth/callback" {
		t.Errorf("the sign-in goes to %s (redirect %s), want the authorization server's page for the registered agent", started.URL, started.Redirect)
	}
	back := signInAt(t, s, started.URL)
	if back.Scheme+"://"+back.Host+back.Path != agentOrigin+"/oauth/callback" {
		t.Errorf("the operator is sent back to %s", back)
	}
	page := callAPI(t, a, "GET", "/oauth/callback?"+back.RawQuery, nil)
	if page.Code != http.StatusOK || !strings.Contains(page.Body.String(), "Signed in to far") {
		t.Fatalf("the page after signing in = %d %s", page.Code, page.Body)
	}

	p, _ := listedPlugin(t, a, "far")
	if p.SignIn == nil || !p.SignIn.SignedIn || p.SignIn.At != strings.TrimPrefix(s.as.URL, "https://") ||
		len(p.Tools) != 1 || p.Failure != "" {
		t.Errorf("far after signing in = %+v, want it signed in at its authorization server, with its tool", p)
	}
	srv := scriptedModel(t, toolStep{tool: "far_echo", args: `{"text":"hello"}`}, toolStep{text: "Done."})
	a.or.base = srv.URL
	sess, _ := a.NewSession(SessionConfig{Model: "test/model"}, "")
	if err := a.SendUserMessage(sess.ID, "say hello from far away"); err != nil {
		t.Fatal(err)
	}
	settle(t, a, sess.ID)
	called := false
	for _, e := range a.store.Entries(sess.ID) {
		called = called || e.Role == "tool" && strings.Contains(string(e.ToolResult), "far: hello")
	}
	if !called {
		t.Errorf("far_echo was not called with the token: %+v", a.store.Entries(sess.ID))
	}
	if sent := s.sent(); sent[len(sent)-1] != "Bearer tok-2" {
		t.Errorf("the server was last sent %q, want the token", sent[len(sent)-1])
	}
	for _, path := range []string{"/plugins", "/tools"} {
		if body := callAPI(t, a, "GET", path, nil).Body.String(); strings.Contains(body, "tok-2") || strings.Contains(body, "ref-2") {
			t.Errorf("GET %s serves the token: %s", path, body)
		}
	}
	if st, err := os.Stat(filepath.Join(a.cfg.DataDir, "oauth.json")); err != nil || st.Mode().Perm() != 0o600 {
		t.Errorf("the token is kept in %v, %v; want oauth.json readable by the agent alone", st, err)
	}
}

// "A token that has run out is refreshed with its refresh token before the
// call, and the new one kept. Removing the server forgets its sign-in."
func TestASignInIsRefreshedAndForgotten(t *testing.T) {
	s := newSignInServer(t, true)
	s.expiresIn = 5 // within the ten seconds oauth2 counts as run out
	a := signInApp(t, s)
	addSignInServer(t, a, s)
	if page := signIn(t, a, s, "far"); page.Code != http.StatusOK {
		t.Fatalf("signing in = %d %s", page.Code, page.Body)
	}
	refreshed := false
	for _, v := range s.tokenRequests() {
		refreshed = refreshed || v.Get("grant_type") == "refresh_token" && v.Get("refresh_token") == "ref-2"
	}
	if !refreshed {
		t.Errorf("the token that ran out was not refreshed: %v", s.tokenRequests())
	}
	if sent := s.sent(); sent[len(sent)-1] == "Bearer tok-2" || !strings.HasPrefix(sent[len(sent)-1], "Bearer tok-") {
		t.Errorf("the server was last sent %q, want a refreshed token", sent[len(sent)-1])
	}
	raw, _ := os.ReadFile(filepath.Join(a.cfg.DataDir, "oauth.json"))
	if strings.Contains(string(raw), `"tok-2"`) {
		t.Errorf("the refreshed token was not kept: %s", raw)
	}
	if w := callAPI(t, a, "DELETE", "/plugins/far", nil); w.Code != http.StatusNoContent {
		t.Fatalf("removing = %d %s", w.Code, w.Body)
	}
	if raw, _ := os.ReadFile(filepath.Join(a.cfg.DataDir, "oauth.json")); strings.Contains(string(raw), "tok-") {
		t.Errorf("removing the server kept its sign-in: %s", raw)
	}
}

// "A server whose authorization server does not register the agent is
// signed in to with an app the operator registered by hand: starting the
// sign-in without one says so, naming the address to register; with its
// Client ID and secret set on the card, the sign-in uses them."
func TestASignInWithAnAppRegisteredByHand(t *testing.T) {
	s := newSignInServer(t, false)
	a := signInApp(t, s)
	addSignInServer(t, a, s)
	w := startSignIn(t, a, "far")
	if w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), "Client ID") ||
		!strings.Contains(w.Body.String(), agentOrigin+"/oauth/callback") {
		t.Errorf("signing in with no app = %d %s, want 409 saying to register one, and at what address", w.Code, w.Body)
	}
	if w := callAPI(t, a, "PUT", "/plugins/far/config", map[string]string{"oauth:client_id": "by-hand",
		"oauth:client_secret": "s3cret"}); w.Code != http.StatusOK {
		t.Fatalf("setting the app = %d %s", w.Code, w.Body)
	}
	if page := signIn(t, a, s, "far"); page.Code != http.StatusOK {
		t.Fatalf("signing in = %d %s", page.Code, page.Body)
	}
	used := false
	for _, v := range s.tokenRequests() {
		used = used || v.Get("client_id") == "by-hand" && v.Get("client_secret") == "s3cret"
	}
	if !used || a.tools.Get("far_echo") == nil {
		t.Errorf("the sign-in did not use the app registered by hand: %v", s.tokenRequests())
	}
	if body := callAPI(t, a, "GET", "/plugins", nil).Body.String(); strings.Contains(body, "s3cret") {
		t.Errorf("GET /plugins serves the app's secret: %s", body)
	}
}

// "A sign-in the agent did not start, one refused at the authorization
// server, and one whose answer names another issuer sign nothing in."
func TestASignInThatIsNotTheAgentsSignsNothingIn(t *testing.T) {
	s := newSignInServer(t, true)
	a := signInApp(t, s)
	addSignInServer(t, a, s)
	var started struct {
		URL string `json:"url"`
	}
	_ = json.Unmarshal(startSignIn(t, a, "far").Body.Bytes(), &started)
	at, _ := url.Parse(started.URL)
	if page := callAPI(t, a, "GET", "/oauth/callback?code=code-1&state=made-up", nil); page.Code != http.StatusBadRequest {
		t.Errorf("a sign-in the agent did not start, while one waits = %d %s, want 400", page.Code, page.Body)
	}
	refused := callAPI(t, a, "GET", "/oauth/callback?error=access_denied&state="+at.Query().Get("state"), nil)
	if refused.Code == http.StatusOK || !strings.Contains(refused.Body.String(), "access_denied") {
		t.Errorf("a refused sign-in = %d %s, want it said", refused.Code, refused.Body)
	}

	_ = json.Unmarshal(startSignIn(t, a, "far").Body.Bytes(), &started)
	back := signInAt(t, s, started.URL)
	q := back.Query()
	q.Set("iss", "https://someone.else")
	forged := callAPI(t, a, "GET", "/oauth/callback?"+q.Encode(), nil)
	if forged.Code == http.StatusOK || !strings.Contains(forged.Body.String(), "Not signed in") {
		t.Errorf("an answer from another issuer = %d %s, want it refused", forged.Code, forged.Body)
	}
	if p, _ := listedPlugin(t, a, "far"); p.SignIn == nil || p.SignIn.SignedIn || a.tools.Get("far_echo") != nil {
		t.Errorf("far = %+v after sign-ins that were not the agent's, want it still signed out", p)
	}
}
