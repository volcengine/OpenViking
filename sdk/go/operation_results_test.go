// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

package openviking

import (
	"context"
	"net/http"
	"reflect"
	"testing"
)

func TestOperationReturnsServerResult(t *testing.T) {
	for _, tc := range []struct {
		name, request     string
		payload, expected map[string]any
		call              func(*Client) (map[string]any, error)
	}{
		{"mkdir", "POST /api/v1/fs/mkdir", map[string]any{"uri": "viking://resources/docs", "description": "Docs"},
			map[string]any{"uri": "viking://resources/docs"},
			func(c *Client) (map[string]any, error) {
				return c.Mkdir(context.Background(), "resources/docs", "Docs")
			}},
		{"move", "POST /api/v1/fs/mv", map[string]any{"from_uri": "viking://resources/a", "to_uri": "viking://resources/b"},
			map[string]any{"from": "viking://resources/a", "to": "viking://resources/b"},
			func(c *Client) (map[string]any, error) {
				return c.Move(context.Background(), "resources/a", "resources/b")
			}},
		{"delete session", "DELETE /api/v1/sessions/session/id", nil,
			map[string]any{"session_id": "session/id"},
			func(c *Client) (map[string]any, error) { return c.DeleteSession(context.Background(), "session/id") }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			client, closeServer := testClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method+" "+r.URL.Path != tc.request {
					t.Fatalf("request = %s %s", r.Method, r.URL)
				}
				if tc.payload != nil && !reflect.DeepEqual(readJSONBody(t, r), tc.payload) {
					t.Fatal("unexpected request payload")
				}
				writeOK(t, w, tc.expected)
			}))
			defer closeServer()
			result, err := tc.call(client)
			if err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(result, tc.expected) {
				t.Fatalf("result = %#v, want %#v", result, tc.expected)
			}
		})
	}
}
