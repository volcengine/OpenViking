// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

package openviking

import (
	"context"
	"fmt"
	"net/http"
	"reflect"
	"testing"
)

func TestGrepPreservesFileSize(t *testing.T) {
	for _, size := range []any{float64(16384), float64(0), nil} {
		t.Run(fmt.Sprint(size), func(t *testing.T) {
			expected := map[string]any{
				"matches": []any{map[string]any{
					"uri": "viking://resources/a.md", "line": float64(1),
					"content": "needle", "size": size,
				}},
			}
			client, closeServer := testClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method+" "+r.URL.Path != "POST /api/v1/search/grep" {
					t.Errorf("unexpected request: %s %s", r.Method, r.URL)
				}
				writeOK(t, w, expected)
			}))
			defer closeServer()

			result, err := client.Grep(context.Background(), "viking://resources", "needle", nil)
			if err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(result, expected) {
				t.Fatalf("result = %#v, want %#v", result, expected)
			}
			result, err = client.GrepMulti(context.Background(), []string{"viking://resources"}, "needle", nil)
			if err != nil || !reflect.DeepEqual(result, expected) {
				t.Fatalf("multi result = %#v, err = %v", result, err)
			}
		})
	}
}
