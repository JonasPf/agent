package app

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// An image read as text is tens of thousands of characters of bytes, sent again
// with every later call. read says what the file is and what does read it.
func TestReadSaysWhatABinaryFileIs(t *testing.T) {
	a := browseApp(t)
	s := newSession(t, a)
	png := "\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR"
	if err := os.WriteFile(filepath.Join(a.ensureWorkspace(s.ID), "page.png"), []byte(png), 0o644); err != nil {
		t.Fatal(err)
	}
	args, _ := json.Marshal(map[string]string{"path": "page.png"})
	res := a.tools.Call(t.Context(), &ToolCtx{App: a, SessionID: s.ID}, "read", args)
	if res.OK || !strings.Contains(res.Error, "image/png") || !strings.Contains(res.Error, "call_model") || strings.Contains(res.Content, "IHDR") {
		t.Errorf("want the type and how to look at it, got %+v", res)
	}
}

func TestWebFetchSaysWhatABinaryBodyIs(t *testing.T) {
	a := browseApp(t)
	url := serve(t, "application/pdf", "%PDF-1.7\n1 0 obj <<>> endobj", 200)
	res := fetchURL(t, a, url)
	if res.OK || !strings.Contains(res.Error, "pdftotext") || strings.Contains(res.Error, "endobj") {
		t.Errorf("want the type and how to read it, got %+v", res)
	}
}

// A proof-of-work check arrives as a success and asks for cookies, so passed on
// it reads as the page.
func TestWebFetchReportsAProofOfWorkCheck(t *testing.T) {
	a := browseApp(t)
	url := serve(t, "text/html", `<html><body><h1>Cookies must be enabled</h1></body></html>`+
		`<script>const name = "__identity_pow_cookie_check_" + id;</script>`, 203)
	res := fetchURL(t, a, url)
	if res.OK || !strings.Contains(res.Error, "bot check") || strings.Contains(res.Error, "web_browse") {
		t.Errorf("want a bot check reported and no browser offered, got %+v", res)
	}
}
