// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

package openviking

import (
	"context"
	"net/http"
	"reflect"
	"testing"
)

func TestSearchContextNormalizesExcludeURIs(t *testing.T) {
	var bodies []map[string]any
	client, closeServer := testClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method+" "+r.URL.Path != "POST /api/v1/search/search" {
			t.Fatalf("unexpected request %s %s", r.Method, r.URL.Path)
		}
		bodies = append(bodies, readJSONBody(t, r))
		writeOK(t, w, map[string]any{"rendered": "", "entries": []any{}, "stats": map[string]any{}})
	}))
	defer closeServer()

	ctx := context.Background()
	if _, err := client.SearchContext(ctx, "q", &SearchContextOptions{
		ExcludeURIs: []string{
			"resources/excluded.md",
			"/user/alice/memories/old.md",
			"viking://resources/kept.md",
			"~/memories/x.md",
			"",
		},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := client.SearchContext(ctx, "q", &SearchContextOptions{
		Tags: []string{"topic=docs"},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := client.SearchContext(ctx, "q", &SearchContextOptions{
		ExcludeURIs: []string{},
	}); err != nil {
		t.Fatal(err)
	}

	want := []any{
		"viking://resources/excluded.md",
		"viking://user/alice/memories/old.md",
		"viking://resources/kept.md",
		"viking://~/memories/x.md",
		"",
	}
	if got := bodies[0]["exclude_uris"]; !reflect.DeepEqual(got, want) {
		t.Fatalf("exclude_uris = %#v, want %#v", got, want)
	}
	requireBodyKeysAbsent(t, bodies[1], "exclude_uris")
	if got := bodies[2]["exclude_uris"]; !reflect.DeepEqual(got, []any{}) {
		t.Fatalf("empty exclude_uris = %#v, want []", got)
	}
}
