// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

package openviking

import (
	"os"
	"path/filepath"
	"testing"
)

func TestZipDirectoryFollowsSymlinkedRoot(t *testing.T) {
	target := t.TempDir()
	if err := os.WriteFile(filepath.Join(target, "note.md"), []byte("hello"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(target, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(target, "sub", "a.md"), []byte("nested"), 0o644); err != nil {
		t.Fatal(err)
	}

	link := filepath.Join(t.TempDir(), "linked")
	if err := os.Symlink(target, link); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}

	zipPath, err := zipDirectory(link)
	if err != nil {
		t.Fatal(err)
	}
	defer os.Remove(zipPath)

	content, err := os.ReadFile(zipPath)
	if err != nil {
		t.Fatal(err)
	}
	names := zipEntryNames(t, content)
	for _, want := range []string{"note.md", "sub/a.md"} {
		if !contains(names, want) {
			t.Fatalf("zip names = %#v, missing %q", names, want)
		}
	}
}
