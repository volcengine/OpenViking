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
		case "/api/v1/resources/temp_upload":
			file, _, err := r.FormFile("file")
			if err != nil {
				t.Error(err)
				return
			}
			_ = file.Close()
			if r.FormValue("upload_mode") != "shared" || r.FormValue("purpose") != "full_dump" {
				t.Errorf("invalid upload purpose")
			}
			_, _ = w.Write([]byte(`{"status":"ok","result":{"temp_file_id":"shared"}}`))
		case "/api/v1/pack/restore":
			body := readJSONBody(t, r)
			parts := body["part_temp_file_ids"].([]any)
			if body["full"] != true || body["manifest_temp_file_id"] != "shared" || len(parts) != 2 || parts[0] != "a-id" || parts[1] != "z-id" {
				t.Errorf("body = %v", body)
			}
			w.WriteHeader(202)
			_, _ = w.Write([]byte(`{"status":"ok","result":{"task_id":"restore","status":"accepted"}}`))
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
	id, err := client.UploadFullOVPackFile(ctx, path)
	if err != nil || id != "shared" {
		t.Fatalf("upload = %q, err = %v", id, err)
	}
	result, err = client.RestoreFullOVPack(ctx, map[string]string{
		"z/part.ovpack": "z-id", "full-dump.json": id, "a/part.ovpack": "a-id",
	})
	if err != nil || result["task_id"] != "restore" {
		t.Fatalf("result = %v, err = %v", result, err)
	}
	if calls != 4 {
		t.Fatalf("calls = %d", calls)
	}
}
