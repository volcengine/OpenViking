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
		case "/api/v1/pack/backup-full":
			body := readJSONBody(t, r)
			if body["max_part_size"] != float64(2048) {
				t.Errorf("body = %v", body)
			}
			w.WriteHeader(202)
			_, _ = w.Write([]byte(`{"status":"ok","result":{"task_id":"backup","status":"accepted"}}`))
		case "/api/v1/pack/download-full/backup/0":
			_, _ = w.Write([]byte("full-dump-data"))
		case "/api/v1/pack/upload-full":
			file, _, err := r.FormFile("file")
			if err != nil {
				t.Error(err)
				return
			}
			_ = file.Close()
			_, _ = w.Write([]byte(`{"status":"ok","result":{"temp_file_id":"shared"}}`))
		case "/api/v1/pack/restore-full":
			body := readJSONBody(t, r)
			files := body["files"].([]any)
			if len(files) != 1 || files[0].(map[string]any)["temp_file_id"] != "shared" {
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
	result, err = client.RestoreFullOVPack(ctx, map[string]string{"full-dump.json": id})
	if err != nil || result["task_id"] != "restore" {
		t.Fatalf("result = %v, err = %v", result, err)
	}
	if calls != 4 {
		t.Fatalf("calls = %d", calls)
	}
}
