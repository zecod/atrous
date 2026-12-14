// Test-only adapter to CLIProxyAPI v8.1.25. Build in the pinned upstream tree.
// Input and output are routing metadata only. Never load a provider or a token store.
package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"time"

	"github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/auth"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/executor"
)

type request struct {
	Tool, Model, Session, Agent string
	Candidates                  []string
	Manual, Rejected, Preferred string
}

func pick(selector *auth.SessionAffinitySelector, r request) (string, error) {
	headers := http.Header{}
	if r.Tool == "claude" {
		headers.Set("X-Claude-Code-Session-Id", r.Session)
		if r.Agent != "" {
			headers.Set("X-Claude-Code-Agent-Id", r.Agent)
		}
	} else {
		headers.Set("Session-Id", r.Session)
	}
	opts := executor.Options{Headers: headers, Metadata: map[string]any{}}
	if r.Manual != "" {
		selector.InvalidateSession(r.Session)
	}
	if r.Rejected != "" {
		selector.OnResult(auth.Result{
			AuthID: r.Rejected, Provider: r.Tool, Model: r.Model, Options: opts,
			Error: &auth.Error{HTTPStatus: http.StatusTooManyRequests},
		})
	}
	var candidates []*auth.Auth
	for _, id := range r.Candidates {
		if r.Manual != "" && id != r.Manual {
			continue
		}
		a := &auth.Auth{ID: id, Provider: r.Tool, Status: auth.StatusActive}
		if id == r.Preferred {
			a.Attributes = map[string]string{"priority": "1"}
		}
		if id == r.Rejected {
			a.Unavailable = true
			a.NextRetryAfter = time.Now().Add(time.Hour)
			a.Quota = auth.QuotaState{Exceeded: true, NextRecoverAt: a.NextRetryAfter}
		}
		candidates = append(candidates, a)
	}
	selected, err := selector.Pick(context.Background(), r.Tool, r.Model, opts, candidates)
	if err != nil {
		return "", err
	}
	return selected.ID, nil
}

func main() {
	selector := auth.NewSessionAffinitySelectorWithConfig(auth.SessionAffinityConfig{
		Fallback: &auth.FillFirstSelector{}, TTL: time.Hour,
		RebindOn: auth.SessionAffinityRebindOnQuota,
	})
	defer selector.Stop()
	in, out := json.NewDecoder(os.Stdin), json.NewEncoder(os.Stdout)
	for {
		var r request
		if err := in.Decode(&r); err != nil {
			return
		}
		id, err := pick(selector, r)
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
		}
		if err := out.Encode(id); err != nil {
			return
		}
	}
}
