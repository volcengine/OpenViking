// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

package openviking

import (
	"context"
	"crypto/sha256"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"testing"
)

func TestFullDumpTransport(t *testing.T) {
	calls := 0
	client, closeServer := testClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		switch r.URL.Path {
		case "/api/v1/pack/backup":
			body := readJSONBody(t, r)
			if body["max_part_size"] != float64(2048) || body["full"] != true || body["wait"] != false {
				t.Errorf("body = %v", body)
			}
			w.WriteHeader(202)
			_, _ = w.Write([]byte(`{"status":"ok","result":{"task_id":"backup","status":"accepted"}}`))
		case "/api/v1/pack/download/backup/manifest":
			_, _ = w.Write([]byte("full-dump-data"))
		default:
			t.Errorf("path = %s", r.URL.Path)
			w.WriteHeader(404)
		}
	}))
	defer closeServer()
	ctx := context.Background()
	result, err := client.BackupFullOVPack(ctx, 2048)
	if err != nil || result["task_id"] != "backup" {
		t.Fatalf("result = %v, err = %v", result, err)
	}
	path := filepath.Join(t.TempDir(), "full-dump.json")
	sha := fmt.Sprintf("%x", sha256.Sum256([]byte("full-dump-data")))
	if err := client.DownloadFullOVPackFile(ctx, "backup", 0, path, sha); err != nil {
		t.Fatal(err)
	}
	data, _ := os.ReadFile(path)
	if string(data) != "full-dump-data" {
		t.Fatalf("data = %q", data)
	}
	if calls != 2 {
		t.Fatalf("calls = %d", calls)
	}
}
