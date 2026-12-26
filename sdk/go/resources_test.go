// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

package openviking

import (
	"context"
	"net/http"
	"testing"
)

func TestAddResourceNormalizesTargetURIs(t *testing.T) {
	const source = "https://example.com/guide.md"
	var body map[string]any
	client, closeServer := testClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method+" "+r.URL.Path != "POST /api/v1/resources" {
			t.Fatalf("request = %s %s", r.Method, r.URL)
		}
		body = readJSONBody(t, r)
		writeOK(t, w, map[string]any{"root_uri": "viking://resources/guide.md"})
	}))
	defer closeServer()

	for _, tc := range []struct {
		name   string
		opts   AddResourceOptions
		want   map[string]any
		absent []string
	}{
		{
			name:   "short to",
			opts:   AddResourceOptions{To: "resources/guide"},
			want:   map[string]any{"to": "viking://resources/guide"},
			absent: []string{"parent"},
		},
		{
			name:   "short parent with leading slash",
			opts:   AddResourceOptions{Parent: "/resources"},
			want:   map[string]any{"parent": "viking://resources"},
			absent: []string{"to"},
		},
		{
			name:   "full to stays unchanged",
			opts:   AddResourceOptions{To: "viking://~/resources"},
			want:   map[string]any{"to": "viking://~/resources"},
			absent: []string{"parent"},
		},
		{
			name:   "empty targets stay omitted",
			opts:   AddResourceOptions{},
			want:   map[string]any{},
			absent: []string{"to", "parent"},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := client.AddResource(context.Background(), source, &tc.opts); err != nil {
				t.Fatal(err)
			}
			for key, want := range tc.want {
				if got := body[key]; got != want {
					t.Fatalf("%s = %#v, want %#v", key, got, want)
				}
			}
			requireBodyKeysAbsent(t, body, tc.absent...)
		})
	}
}
