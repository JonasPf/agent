package app

import (
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// The filesystem boundary kept a tool out of other sessions' files. It did not
// keep a tool off the operator's API, which is a port on the same machine and
// can create a conversation holding a credential. So a tool may open TCP
// connections only to the ports it is given, the web's by default; the operator's is
// not among them, and the operator's is one nothing else commonly uses.

func policyOf(t *testing.T, argv []string) policy {
	t.Helper()
	if len(argv) < 4 || argv[1] != "-confine" {
		t.Fatalf("argv = %v, want the wrapper in front", argv)
	}
	var p policy
	if err := json.Unmarshal([]byte(argv[2]), &p); err != nil {
		t.Fatalf("policy is not readable: %v", err)
	}
	return p
}

func hasPort(ports []int, want int) bool {
	for _, p := range ports {
		if p == want {
			return true
		}
	}
	return false
}

// By default a tool reaches the web and nothing else (ADR-100); the operator
// names any other port.
func TestToolsMayConnectToTheWebsPortsAndNotTheOperators(t *testing.T) {
	s := NewSandbox(Config{Addr: ":7770"})
	s.Mechanism, s.Network = "landlock", "landlock"

	p := policyOf(t, s.Wrap("/t/x/run", "/w/S1", "/t", nil, nil))
	if !p.Net {
		t.Fatal("the policy does not restrict the network")
	}
	if len(p.Ports) != 2 || !hasPort(p.Ports, 80) || !hasPort(p.Ports, 443) {
		t.Errorf("ports = %v, want the web's 80 and 443 and nothing else", p.Ports)
	}
	named := NewSandbox(Config{Addr: ":7770", ToolPorts: "22 8080"})
	for _, want := range []int{22, 80, 443, 8080} {
		if !hasPort(named.Ports, want) {
			t.Errorf("ports = %v, want %d once 22 and 8080 are named", named.Ports, want)
		}
	}
	if hasPort(p.Ports, 7770) {
		t.Errorf("ports = %v include the operator's 7770", p.Ports)
	}
	// The agent listens nowhere for its tools (ADR-086), so the policy holds
	// the named ports and not one more.
	if len(p.Ports) != len(s.Ports) {
		t.Errorf("ports = %v, want only the named ones %v", p.Ports, s.Ports)
	}
}

// A database's port is not one a tool may use unless the operator names it
// (ADR-099). Landlock filters by port and not by address, so a port opened
// for one database opens every database the container can reach, a hosting
// platform's own among them, on a network it shares with the agent.
func TestToolsAreNotGivenDatabasePortsUnlessNamed(t *testing.T) {
	databases := []int{3306, 5432, 6379, 27017}
	s := NewSandbox(Config{Addr: ":7770"})
	for _, port := range databases {
		if hasPort(s.Ports, port) {
			t.Errorf("ports = %v include the database port %d", s.Ports, port)
		}
	}
	named := NewSandbox(Config{Addr: ":7770", ToolPorts: "5432 6379"})
	for _, port := range []int{5432, 6379} {
		if !hasPort(named.Ports, port) {
			t.Errorf("ports = %v, want %d once the operator names it", named.Ports, port)
		}
	}
}

// Moving the operator onto a port tools commonly use takes it away from them,
// and says so, rather than leaving a hole where the boundary was.
func TestAnOperatorOnACommonPortTakesItFromTools(t *testing.T) {
	s := NewSandbox(Config{Addr: "127.0.0.1:443"})
	if hasPort(s.Ports, 443) {
		t.Errorf("ports = %v include the operator's own 443", s.Ports)
	}
	if !strings.Contains(s.PortsNote, "443") {
		t.Errorf("nothing says 443 was taken away from tools: %q", s.PortsNote)
	}
	named := NewSandbox(Config{Addr: "127.0.0.1:8080", ToolPorts: "8080"})
	if hasPort(named.Ports, 8080) || !strings.Contains(named.PortsNote, "8080") {
		t.Errorf("an operator on a named port: ports = %v, note %q", named.Ports, named.PortsNote)
	}
}

func TestNamedToolPortsOnlyAdd(t *testing.T) {
	s := NewSandbox(Config{Addr: ":7770", ToolPorts: "2222, 9000 nonsense 70000 7770"})
	for _, want := range []int{2222, 9000, 443} {
		if !hasPort(s.Ports, want) {
			t.Errorf("ports = %v, want %d", s.Ports, want)
		}
	}
	for _, refused := range []int{70000, 7770} {
		if hasPort(s.Ports, refused) {
			t.Errorf("ports = %v include %d", s.Ports, refused)
		}
	}
}

func TestTheOperatorIsNotOnAPortToolsUse(t *testing.T) {
	t.Setenv("AGENT_ADDR", "")
	os.Unsetenv("AGENT_ADDR")
	_, port, err := net.SplitHostPort(LoadConfig().Addr)
	if err != nil {
		t.Fatal(err)
	}
	n, _ := strconv.Atoi(port)
	if hasPort(defaultToolPorts, n) {
		t.Errorf("the operator listens on %d by default, which tools commonly use", n)
	}
}

// A kernel with filesystem rules and no network rules still confines files.
// It must say the network half is missing rather than claim the whole.
func TestWithoutNetworkRulesTheSandboxSaysSo(t *testing.T) {
	s := &Sandbox{Mechanism: "landlock", Network: "none", NetworkReason: "this kernel predates network rules"}
	if !strings.Contains(s.Describe(), "network NOT ENFORCED") {
		t.Errorf("describe = %q, want the missing network rules said", s.Describe())
	}
	if p := policyOf(t, s.Wrap("/t/x/run", "/w/S1", "/t", nil, nil)); p.Net {
		t.Error("the policy asks for network rules the kernel cannot apply")
	}
}

// The boundary itself, from inside a confined process: an allowed port
// connects, the operator's is refused by the kernel.
func TestAConfinedToolReachesAnAllowedPortAndNotTheOperators(t *testing.T) {
	operator := httptest.NewServer(http.NotFoundHandler())
	defer operator.Close()
	allowed := httptest.NewServer(http.NotFoundHandler())
	defer allowed.Close()
	other := httptest.NewServer(http.NotFoundHandler())
	defer other.Close()
	_, allowedPort, _ := net.SplitHostPort(allowed.Listener.Addr().String())

	dir := t.TempDir()
	s := NewSandbox(Config{DataDir: dir, Workspace: dir,
		Addr: operator.Listener.Addr().String(), ToolPorts: allowedPort})
	confinementOrSkip(t, s)
	if s.Network != "landlock" {
		notRun(t, "the kernel has no Landlock network rules (%s)", s.NetworkReason)
	}

	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	dial := func(addr string) (bool, string) {
		argv := s.Wrap(exe, dir, filepath.Dir(exe), nil, []string{"-dial", addr})
		out, err := exec.Command(argv[0], argv[1:]...).CombinedOutput()
		return err == nil, string(out)
	}
	if ok, out := dial(allowed.Listener.Addr().String()); !ok {
		t.Errorf("a confined process could not reach an allowed port: %s", out)
	}
	// Refused by the kernel, not failed to start: a wrapper that could not
	// confine at all also exits non-zero, and would pass this silently.
	if ok, out := dial(operator.Listener.Addr().String()); ok || !strings.Contains(out, "refused:") {
		t.Errorf("a confined process was not refused the operator's port: ok=%v %s", ok, out)
	}
	// Nor any other port of the agent's: a tool has no way to ask it anything.
	if ok, out := dial(other.Listener.Addr().String()); ok || !strings.Contains(out, "refused:") {
		t.Errorf("a confined process was not refused a port nobody named: ok=%v %s", ok, out)
	}
}

// From inside a confined process: every port but the web's, a database's
// among them, is refused by the kernel until the operator names it. Nothing
// listens there in the test; the kernel's refusal is "permission denied", and
// a port that is allowed and has nobody on it is "connection refused", so the
// two are told apart without a server on each.
func TestAConfinedToolIsRefusedEveryPortButTheWebsUnlessNamed(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	dial := func(toolPorts, addr string) string {
		s := NewSandbox(Config{DataDir: dir, Workspace: dir, Addr: ":7770", ToolPorts: toolPorts})
		confinementOrSkip(t, s)
		if s.Network != "landlock" {
			notRun(t, "the kernel has no Landlock network rules (%s)", s.NetworkReason)
		}
		argv := s.Wrap(exe, dir, filepath.Dir(exe), nil, []string{"-dial", addr})
		out, _ := exec.Command(argv[0], argv[1:]...).CombinedOutput()
		return string(out)
	}
	for _, port := range []string{"22", "53", "3000", "8080", "9418", "5432", "6379", "3306", "27017"} {
		if out := dial("", "127.0.0.1:"+port); !strings.Contains(out, "permission denied") {
			t.Errorf("dialling %s with no port named = %q, want the kernel to refuse it", port, out)
		}
	}
	for _, c := range []struct{ named, port string }{{"", "80"}, {"", "443"}, {"5432", "5432"}, {"8080", "8080"}} {
		if out := dial(c.named, "127.0.0.1:"+c.port); strings.Contains(out, "permission denied") {
			t.Errorf("dialling %s with %q named = %q, want it let through", c.port, c.named, out)
		}
	}
}

// What the Tools screen says a tool may reach is what the wrapper applies,
// field for field, not a second description that can drift from it.
func TestTheToolsScreenShowsThePolicyEachToolRunsUnder(t *testing.T) {
	a := newTestApp(t)
	// A path of the tool's own, so the screen has something to set apart from
	// what every tool gets.
	extra := t.TempDir()
	installEnvTool(t, a, "envcheck", extra)
	if _, failures := a.tools.Load(a); len(failures) > 0 {
		t.Fatalf("%+v", failures)
	}
	a.sandbox.Mechanism, a.sandbox.Network = "landlock", "landlock"

	w := call(t, a, "GET", "/tools", "")
	var got struct {
		Sandbox *ToolReach `json:"sandbox"`
		Tools   []struct {
			Name  string     `json:"name"`
			Agent *ToolAgent `json:"agent"`
		} `json:"tools"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	reach := got.Sandbox
	if reach == nil {
		t.Fatal("the screen is given no sandbox")
	}
	var own []string
	for _, tl := range got.Tools {
		if tl.Name == "envcheck" && tl.Agent != nil {
			own = tl.Agent.Reads
		}
	}

	// What every tool gets, then what this one asked for, is what it runs under.
	ws := "/w/S1"
	bundleDir := a.tools.Get("envcheck").Dir
	p := policyOf(t, a.sandbox.Wrap("/x/run", ws, bundleDir, a.tools.Get("envcheck").Agent.Reads, nil))
	// The screen speaks of every bundle, so it names the folder rather than one.
	for i, r := range p.Read {
		if r == bundleDir {
			p.Read[i] = bundleDirLabel
		}
	}
	if !reach.Enforced || !reach.NetworkEnforced {
		t.Errorf("reach = %+v, want both halves enforced", reach)
	}
	if strings.Join(own, "|") != extra {
		t.Errorf("the tool shows reads %v, the manifest asked for %v", own, extra)
	}
	if strings.Join(append(append([]string{}, reach.Read...), own...), "|") != strings.Join(p.Read, "|") {
		t.Errorf("read = %v plus %v, policy reads %v", reach.Read, own, p.Read)
	}
	if strings.Join(reach.Files, "|") != strings.Join(p.Files, "|") {
		t.Errorf("files = %v, policy files %v", reach.Files, p.Files)
	}
	wantWrite := strings.Replace(strings.Join(p.Write, "|"), ws, sessionDirLabel, 1)
	if strings.Join(reach.ReadWrite, "|") != wantWrite {
		t.Errorf("read_write = %v, policy writes %v", reach.ReadWrite, p.Write)
	}
	if jsonInts(reach.Ports) != jsonInts(p.Ports) {
		t.Errorf("ports = %v, policy ports %v", reach.Ports, p.Ports)
	}
	if reach.OperatorPort != 0 && hasPort(reach.Ports, reach.OperatorPort) {
		t.Errorf("the screen lists the operator's port %d as reachable", reach.OperatorPort)
	}
}

func jsonInts(v []int) string {
	b, _ := json.Marshal(v)
	return string(b)
}
