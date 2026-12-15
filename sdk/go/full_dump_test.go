// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

package openviking

import (
	"context"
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
		case "/api/v1/pack/full-backup":
			body := readJSONBody(t, r)
			if body["max_part_size"] != float64(2048) {
				t.Errorf("body = %v", body)
			}
			_, _ = w.Write([]byte("full-dump-data"))
		case "/api/v1/pack/full-restore":
			file, _, err := r.FormFile("file")
			if err != nil {
				t.Error(err)
				return
			}
			_ = file.Close()
			_, _ = w.Write([]byte(`{"status":"ok","result":{"restored":true}}`))
		default:
			t.Errorf("path = %s", r.URL.Path)
			w.WriteHeader(404)
		}
	}))
	defer closeServer()
	directory := t.TempDir()
	path, err := client.BackupFullOVPack(context.Background(), directory, 2048)
	if err != nil {
		t.Fatal(err)
	}
	if path != filepath.Join(directory, "openviking-full-dump.zip") {
		t.Fatalf("unexpected backup path: %q", path)
	}
	data, _ := os.ReadFile(path)
	if string(data) != "full-dump-data" {
		t.Fatalf("data = %q", data)
	}
	result, err := client.RestoreFullOVPack(context.Background(), path)
	if err != nil || result["restored"] != true {
		t.Fatalf("result = %v, err = %v", result, err)
	}
	if calls != 2 {
		t.Fatalf("calls = %d", calls)
	}
}
