package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/modelcontextprotocol/go-sdk/auth"
	"github.com/modelcontextprotocol/go-sdk/oauthex"
	"golang.org/x/oauth2"
)

// Signing in to a remote server (ADR-096). A server that answers without a
// token with a Bearer challenge is signed in to with OAuth, as MCP has it: the
// agent finds the server's authorization server, registers itself there when
// it offers that (or uses an app the operator registered by hand), and sends
// the operator to sign in, with PKCE and the server named as the resource.
// The SDK runs that flow and waits for the operator's browser to come back;
// here it waits in the background, started by Sign in, and the agent's own
// /oauth/callback hands it what the browser brought. The token is kept beside
// the values, never served, refreshed when it runs out.

// signInWait is how long a sign-in that was started waits for the operator.
var signInWait = 10 * time.Minute

// The settings an app registered by hand fills in. A header's name cannot
// hold a colon, so these are never a header's.
const (
	oauthClientID     = "oauth:client_id"
	oauthClientSecret = "oauth:client_secret"
)

// signedInState is a sign-in as it is kept: the client the token was issued
// to, where it is refreshed, and the token.
type signedInState struct {
	ClientID     string        `json:"client_id"`
	ClientSecret string        `json:"client_secret,omitempty"`
	AuthURL      string        `json:"auth_url"`
	TokenURL     string        `json:"token_url"`
	AuthStyle    int           `json:"auth_style"`
	Scopes       []string      `json:"scopes,omitempty"`
	Token        *oauth2.Token `json:"token"`
}

func (s signedInState) config() *oauth2.Config {
	return &oauth2.Config{ClientID: s.ClientID, ClientSecret: s.ClientSecret, Scopes: s.Scopes,
		Endpoint: oauth2.Endpoint{AuthURL: s.AuthURL, TokenURL: s.TokenURL, AuthStyle: oauth2.AuthStyle(s.AuthStyle)}}
}

// tokensMu is held while a sign-in is read, refreshed or written, so that two
// calls do not both spend a refresh token that can be spent once.
var tokensMu sync.Mutex

func (a *App) oauthPath() string { return filepath.Join(a.cfg.DataDir, "oauth.json") }

// signIns are the kept sign-ins, by server. The caller holds tokensMu.
func (a *App) signIns() map[string]signedInState {
	out := map[string]signedInState{}
	if b, err := os.ReadFile(a.oauthPath()); err == nil {
		_ = json.Unmarshal(b, &out)
	}
	return out
}

func (a *App) signedIn(name string) (signedInState, bool) {
	tokensMu.Lock()
	defer tokensMu.Unlock()
	st, ok := a.signIns()[name]
	return st, ok && st.Token != nil
}

// keepToken keeps the token a sign-in was given, and the client it was given to.
func (a *App) keepToken(name string, c *oauth2.Config, t *oauth2.Token) error {
	tokensMu.Lock()
	defer tokensMu.Unlock()
	all := a.signIns()
	all[name] = signedInState{ClientID: c.ClientID, ClientSecret: c.ClientSecret, AuthURL: c.Endpoint.AuthURL,
		TokenURL: c.Endpoint.TokenURL, AuthStyle: int(c.Endpoint.AuthStyle), Scopes: c.Scopes, Token: t}
	return saveKept(a.oauthPath(), all)
}

// forgetSignIn drops a server's sign-in: it was removed, or its app changed.
func (a *App) forgetSignIn(name string) error {
	tokensMu.Lock()
	defer tokensMu.Unlock()
	all := a.signIns()
	if _, ok := all[name]; !ok {
		return nil
	}
	delete(all, name)
	return saveKept(a.oauthPath(), all)
}

// errSignInAgain is what a call is told when its server refuses the token.
var errSignInAgain = errors.New("its server no longer takes the sign-in; sign in again on the Plugins screen")

// signedInClient hands a remote server's transport the kept token, refreshed
// when it has run out. A server that refuses it is not signed in to again in
// the middle of a call: that is the operator's to do.
type signedInClient struct {
	a      *App
	name   string
	client *http.Client
}

func (s *signedInClient) TokenSource(context.Context) (oauth2.TokenSource, error) { return s, nil }

func (s *signedInClient) Authorize(_ context.Context, _ *http.Request, resp *http.Response) error {
	resp.Body.Close()
	return errSignInAgain
}

func (s *signedInClient) Token() (*oauth2.Token, error) {
	tokensMu.Lock()
	defer tokensMu.Unlock()
	all := s.a.signIns()
	st, ok := all[s.name]
	if !ok || st.Token == nil {
		return nil, errors.New("it is not signed in to; sign in on the Plugins screen")
	}
	if st.Token.Valid() {
		return st.Token, nil
	}
	// The lock is held while the authorization server answers, so it is not
	// waited on for long.
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	ctx = context.WithValue(ctx, oauth2.HTTPClient, s.client)
	t, err := st.config().TokenSource(ctx, st.Token).Token()
	if err != nil {
		return nil, fmt.Errorf("its sign-in could not be renewed (%v); sign in again on the Plugins screen", err)
	}
	st.Token = t
	all[s.name] = st
	if err := saveKept(s.a.oauthPath(), all); err != nil {
		return nil, err
	}
	return t, nil
}

// signInFlow is a sign-in waiting for the operator's browser to come back.
type signInFlow struct {
	name    string
	remote  *bundle
	answers chan signInAnswer
	done    chan error
}

type signInAnswer struct {
	res *auth.AuthorizationResult
	err error
}

// pendingSignIns are the sign-ins waiting, by the state each sent the
// operator with: a browser that comes back with another state brought no
// answer to anything the agent asked.
var pendingSignIns = struct {
	sync.Mutex
	m map[string]*signInFlow
}{m: map[string]*signInFlow{}}

func takeSignIn(state string) *signInFlow {
	pendingSignIns.Lock()
	defer pendingSignIns.Unlock()
	f := pendingSignIns.m[state]
	delete(pendingSignIns.m, state)
	return f
}

// asksToSignIn says whether a server's answer to a request without a token is
// a Bearer challenge: the server is signed in to.
func asksToSignIn(resp *http.Response) bool {
	if resp.StatusCode != http.StatusUnauthorized && resp.StatusCode != http.StatusForbidden {
		return false
	}
	cs, err := oauthex.ParseWWWAuthenticate(resp.Header.Values("WWW-Authenticate"))
	if err != nil {
		return false
	}
	for _, c := range cs {
		if c.Scheme == "bearer" {
			return true
		}
	}
	return false
}

// challenge sends a remote server a request without a token, and answers it
// and the server's answer, whose body the caller closes.
func (b *bundle) challenge(ctx context.Context, client *http.Client) (*http.Request, *http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, b.remote,
		strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"ping"}`))
	if err != nil {
		return nil, nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	resp, err := client.Do(req)
	if err != nil {
		return nil, nil, err
	}
	return req, resp, nil
}

// hSignIn starts signing in to a remote server: it answers the address the
// operator signs in at, and waits in the background for them to come back.
// The address they come back to is this agent's /oauth/callback, as their
// browser reaches it.
func (a *App) hSignIn(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	rec, ok := a.remoteServers()[name]
	if !ok {
		fail(w, 404, "no remote server is named %s", name)
		return
	}
	if !rec.OAuth {
		fail(w, 409, "%s is not signed in to; it takes its headers", name)
		return
	}
	origin := r.Header.Get("Origin")
	if origin == "" {
		origin = "https://" + r.Host
	}
	redirect := strings.TrimSuffix(origin, "/") + "/oauth/callback"
	values := a.pluginValues()[name]
	b := remoteBundle(name, rec, values)
	client := b.httpClient(a)

	ctx, cancel := context.WithTimeout(context.Background(), signInWait)
	req, resp, err := b.challenge(ctx, client)
	if err != nil {
		cancel()
		fail(w, 502, "%s did not answer: %s", name, b.hide(err))
		return
	}
	if !asksToSignIn(resp) {
		resp.Body.Close()
		cancel()
		fail(w, 409, "%s answered without asking for a sign-in (%s)", name, resp.Status)
		return
	}
	flow := &signInFlow{name: name, remote: b, answers: make(chan signInAnswer, 1), done: make(chan error, 1)}
	addresses := make(chan string, 1)
	cfg := &auth.AuthorizationCodeHandlerConfig{
		DynamicClientRegistrationConfig: &auth.DynamicClientRegistrationConfig{Metadata: &oauthex.ClientRegistrationMetadata{
			RedirectURIs: []string{redirect}, ClientName: "agent",
			GrantTypes: []string{"authorization_code", "refresh_token"}, ResponseTypes: []string{"code"}}},
		RedirectURL:         redirect,
		RequestRefreshToken: true,
		Client:              client,
		AuthorizationCodeFetcher: func(ctx context.Context, args *auth.AuthorizationArgs) (*auth.AuthorizationResult, error) {
			u, err := url.Parse(args.URL)
			if err != nil {
				return nil, err
			}
			state := u.Query().Get("state")
			pendingSignIns.Lock()
			pendingSignIns.m[state] = flow
			pendingSignIns.Unlock()
			defer takeSignIn(state)
			addresses <- args.URL
			select {
			case ans := <-flow.answers:
				return ans.res, ans.err
			case <-ctx.Done():
				return nil, fmt.Errorf("the sign-in was not finished within %v", signInWait)
			}
		},
		// The token is kept, and the SDK given the kept one to read, so that a
		// refresh it makes is kept too: a refresh token may be spent once.
		NewTokenSource: func(_ context.Context, c *oauth2.Config, t *oauth2.Token) (oauth2.TokenSource, error) {
			if err := a.keepToken(name, c, t); err != nil {
				return nil, err
			}
			return &signedInClient{a: a, name: name, client: client}, nil
		},
	}
	if id := values[oauthClientID]; id != "" {
		creds := &oauthex.ClientCredentials{ClientID: id}
		if secret := values[oauthClientSecret]; secret != "" {
			creds.ClientSecretAuth = &oauthex.ClientSecretAuth{ClientSecret: secret}
		}
		cfg.PreregisteredClient = creds
	}
	h, err := auth.NewAuthorizationCodeHandler(cfg)
	if err != nil {
		resp.Body.Close()
		cancel()
		fail(w, 500, "%v", err)
		return
	}
	go func() {
		defer cancel()
		flow.done <- h.Authorize(ctx, req, resp)
	}()
	select {
	case address := <-addresses:
		writeJSON(w, 200, map[string]string{"url": address, "redirect": redirect})
	case err := <-flow.done:
		if err == nil {
			err = errors.New("it ended before the operator was sent anywhere")
		}
		if strings.Contains(err.Error(), "no configured client registration methods") {
			fail(w, 409, "%s's authorization server does not register the agent itself. Register an app with it "+
				"whose redirect address is %s, then set its Client ID (and secret, if it has one) on this card and sign in again.",
				name, redirect)
			return
		}
		fail(w, 502, "the sign-in to %s could not start: %s", name, b.hide(err))
	}
}

// hOAuthCallback is where the operator's browser comes back from signing in.
// It hands what it brought to the sign-in waiting for it, and says how that
// ended, in a page of its own.
func (a *App) hOAuthCallback(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	flow := takeSignIn(q.Get("state"))
	if flow == nil {
		signInPage(w, 400, "Not signed in", "This sign-in was not started here, or it has run out. Start it again on the Plugins screen.")
		return
	}
	if e := q.Get("error"); e != "" {
		flow.answers <- signInAnswer{err: fmt.Errorf("it was refused there: %s", strings.TrimSpace(e+" "+q.Get("error_description")))}
	} else {
		flow.answers <- signInAnswer{res: &auth.AuthorizationResult{Code: q.Get("code"), State: q.Get("state"), Iss: q.Get("iss")}}
	}
	var err error
	select {
	case err = <-flow.done:
	case <-time.After(30 * time.Second):
		err = errors.New("the authorization server did not hand over the token in time")
	}
	if err != nil {
		signInPage(w, 409, "Not signed in to "+flow.name, flow.remote.hide(err))
		return
	}
	a.ReloadTools("")
	a.hub.Broadcast(wsEvent{Kind: "plugins"})
	signInPage(w, 200, "Signed in to "+flow.name, "Its tools are offered now. You can close this tab.")
}

// signInPage is the page a sign-in ends on, in the operator's browser.
func signInPage(w http.ResponseWriter, code int, title, body string) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(code)
	fmt.Fprintf(w, `<!doctype html><html lang="en"><head><meta charset="utf-8">`+
		`<meta name="viewport" content="width=device-width, initial-scale=1"><title>%s</title>`+
		`<style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 16px}</style></head>`+
		`<body><h1>%s</h1><p>%s</p><p><a href="/#tools">Back to the agent</a></p></body></html>`,
		html.EscapeString(title), html.EscapeString(title), html.EscapeString(body))
}
