// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

package openviking

import (
	"archive/zip"
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime/multipart"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
)

func zipDirectory(dir string) (string, error) {
	root, err := filepath.Abs(dir)
	if err != nil {
		return "", err
	}
	tmp, err := os.CreateTemp("", "openviking-upload-*.zip")
	if err != nil {
		return "", err
	}
	zipPath := tmp.Name()
	defer tmp.Close()

	zw := zip.NewWriter(tmp)
	defer zw.Close()

	err = filepath.WalkDir(root, func(path string, entry os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if path == root {
			return nil
		}
		if entry.Type()&os.ModeSymlink != 0 {
			if entry.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if entry.IsDir() {
			return nil
		}
		if !entry.Type().IsRegular() {
			return nil
		}
		abs, err := filepath.Abs(path)
		if err != nil {
			return err
		}
		if relToRoot, err := filepath.Rel(root, abs); err != nil || !filepath.IsLocal(relToRoot) {
			return nil
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		rel = filepath.ToSlash(rel)
		w, err := zw.Create(rel)
		if err != nil {
			return err
		}
		f, err := os.Open(path)
		if err != nil {
			return err
		}
		defer f.Close()
		_, err = io.Copy(w, f)
		return err
	})
	if err != nil {
		_ = os.Remove(zipPath)
		return "", err
	}
	return zipPath, nil
}

func (c *Client) uploadTempFile(ctx context.Context, filePath string) (string, error) {
	fields := map[string]string{}
	if c.uploadMode != "" {
		fields["upload_mode"] = c.uploadMode
	}
	data, err := c.uploadFile(ctx, filePath, "/api/v1/resources/temp_upload", fields)
	if err != nil {
		return "", err
	}
	var result struct {
		TempFileID string `json:"temp_file_id"`
	}
	if len(data) > 0 && string(data) != "null" {
		if err := json.Unmarshal(data, &result); err != nil {
			return "", err
		}
	}
	return result.TempFileID, nil
}

func (c *Client) uploadFile(ctx context.Context, filePath, endpoint string, fields map[string]string) (json.RawMessage, error) {
	file, err := os.Open(filePath)
	if err != nil {
		return nil, err
	}

	pr, pw := io.Pipe()
	defer pr.Close()
	writer := multipart.NewWriter(pw)
	contentType := writer.FormDataContentType()

	go func() {
		defer file.Close()
		part, err := writer.CreateFormFile("file", filepath.Base(filePath))
		if err != nil {
			_ = pw.CloseWithError(err)
			return
		}
		if _, err := io.Copy(part, file); err != nil {
			_ = pw.CloseWithError(err)
			return
		}
		for key, value := range fields {
			if err := writer.WriteField(key, value); err != nil {
				_ = pw.CloseWithError(err)
				return
			}
		}
		_ = pw.CloseWithError(writer.Close())
	}()

	req, err := c.newRequest(ctx, http.MethodPost, endpoint, nil, pr)
	if err != nil {
		_ = pr.Close()
		return nil, err
	}
	req.Header.Set("Content-Type", contentType)

	resp, err := c.httpClient.Do(req)
	if err != nil {
		_ = pr.Close()
		return nil, err
	}
	defer resp.Body.Close()

	data, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}
	env, err := decodeEnvelope(resp.StatusCode, data)
	if err != nil {
		return nil, err
	}
	if env.Error != nil {
		return nil, apiError(resp.StatusCode, env.Error)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, &Error{Code: "UNKNOWN", Message: envelopeDetail(env, resp.StatusCode, data), StatusCode: resp.StatusCode}
	}
	return env.Result, nil
}

func (c *Client) addLocalUpload(ctx context.Context, payload map[string]any, path string, includeSourceName, allowInlineContent bool) error {
	for _, prefix := range []string{"http://", "https://", "git@", "ssh://", "git://"} {
		if strings.HasPrefix(path, prefix) {
			payload["path"] = path
			return nil
		}
	}

	info, err := os.Stat(path)
	if err != nil {
		if os.IsNotExist(err) || (allowInlineContent && isInlineSkillPathError(err)) {
			payload["path"] = path
			return nil
		}
		return err
	}
	if info.IsDir() {
		if includeSourceName {
			payload["source_name"] = filepath.Base(path)
		}
		zipPath, err := zipDirectory(path)
		if err != nil {
			return err
		}
		defer os.Remove(zipPath)
		tempID, err := c.uploadTempFile(ctx, zipPath)
		if err != nil {
			return err
		}
		payload["temp_file_id"] = tempID
		return nil
	}
	if info.Mode().IsRegular() {
		if includeSourceName {
			payload["source_name"] = filepath.Base(path)
		}
		tempID, err := c.uploadTempFile(ctx, path)
		if err != nil {
			return err
		}
		payload["temp_file_id"] = tempID
		return nil
	}
	payload["path"] = path
	return nil
}

func isInlineSkillPathError(err error) bool {
	if errors.Is(err, syscall.ENAMETOOLONG) {
		return true
	}
	// Windows uses native error codes for invalid or overlong inline content.
	const errorInvalidName, errorFilenameExcedRange syscall.Errno = 123, 206
	return runtime.GOOS == "windows" &&
		(errors.Is(err, errorInvalidName) || errors.Is(err, errorFilenameExcedRange))
}
