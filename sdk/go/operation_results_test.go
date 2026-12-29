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
	ctx := context.Background()
	for _, tc := range []struct {
		name     string
		expected map[string]any
		call     func(*Client) (map[string]any, error)
	}{
		{"remove", map[string]any{"uri": "viking://resources/docs", "task_id": "delete-1", "queue_status": "queued"},
			func(c *Client) (map[string]any, error) {
				return c.Remove(ctx, "resources/docs", &RemoveOptions{Recursive: true, Wait: false})
			}},
		{"mkdir", map[string]any{"uri": "viking://resources/docs"},
			func(c *Client) (map[string]any, error) { return c.Mkdir(ctx, "resources/docs", "Docs") }},
		{"move", map[string]any{"from": "viking://resources/a", "to": "viking://resources/b"},
			func(c *Client) (map[string]any, error) { return c.Move(ctx, "resources/a", "resources/b") }},
		{"delete session", map[string]any{"session_id": "session-1"},
			func(c *Client) (map[string]any, error) { return c.DeleteSession(ctx, "session-1") }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			client, closeServer := testClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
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
