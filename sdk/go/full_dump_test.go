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
		case "/api/v1/pack/full-dump/backup":
			body := readJSONBody(t, r)
			if body["include_vectors"] != true {
				t.Errorf("body = %v", body)
			}
			_, _ = w.Write([]byte("full-dump-data"))
		case "/api/v1/pack/full-dump/upload":
			file, _, err := r.FormFile("file")
			if err != nil {
				t.Error(err)
				return
			}
			_ = file.Close()
			_, _ = w.Write([]byte(`{"status":"ok","result":{"temp_file_id":"dump"}}`))
		case "/api/v1/pack/full-dump/restore":
			body := readJSONBody(t, r)
			if body["maintenance"] != true || body["temp_file_id"] != "dump" {
				t.Errorf("body = %v", body)
			}
			_, _ = w.Write([]byte(`{"status":"ok","result":{"restored":true}}`))
		default:
			t.Errorf("path = %s", r.URL.Path)
			w.WriteHeader(404)
		}
	}))
	defer closeServer()
	path, err := client.BackupFullDump(context.Background(), filepath.Join(t.TempDir(), "dump.zip"), nil)
	if err != nil {
		t.Fatal(err)
	}
	data, _ := os.ReadFile(path)
	if string(data) != "full-dump-data" {
		t.Fatalf("data = %q", data)
	}
	result, err := client.RestoreFullDump(context.Background(), path, true)
	if err != nil || result["restored"] != true {
		t.Fatalf("result = %v, err = %v", result, err)
	}
	if _, err := client.RestoreFullDump(context.Background(), path, false); err == nil {
		t.Fatal("expected maintenance error")
	}
	if calls != 3 {
		t.Fatalf("calls = %d", calls)
	}
}

func TestFullDumpOutputPaths(t *testing.T) {
	previous, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	directory := t.TempDir()
	if err := os.Chdir(directory); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chdir(previous) })
	if err := os.Mkdir("existing", 0o755); err != nil {
		t.Fatal(err)
	}
	client, closeServer := testClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("dump"))
	}))
	defer closeServer()
	for _, test := range []struct{ input, expected string }{
		{"", "openviking-full-dump.zip"}, {".", "openviking-full-dump.zip"},
		{"existing", filepath.Join("existing", "openviking-full-dump.zip")},
		{"dump", "dump.zip"}, {"dump.zip", "dump.zip"}, {"other.bin", "other.bin.zip"},
		{filepath.Join("nested", "dump"), filepath.Join("nested", "dump.zip")},
	} {
		t.Run(test.input, func(t *testing.T) {
			path, err := client.BackupFullDump(context.Background(), test.input, nil)
			if err != nil {
				t.Fatal(err)
			}
			if path != test.expected {
				t.Fatalf("path = %q, want %q", path, test.expected)
			}
			data, err := os.ReadFile(path)
			if err != nil || string(data) != "dump" {
				t.Fatalf("data = %q, err = %v", data, err)
			}
		})
	}
}
