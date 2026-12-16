// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

package openviking

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// ExportOVPack exports a URI into a local .ovpack file or multi-part bundle directory.
func (c *Client) ExportOVPack(ctx context.Context, uri, to string, opts *PackOptions) (string, error) {
	includeVectors := opts != nil && opts.IncludeVectors
	if opts != nil && opts.MaxPartSize > 0 {
		return c.downloadPackBundle(ctx, "/api/v1/pack/export", map[string]any{
			"uri":             NormalizeURI(uri),
			"include_vectors": includeVectors,
			"max_part_size":   opts.MaxPartSize,
		}, to)
	}
	outPath := packOutputPath(to, uri, "export", ".ovpack")
	err := c.downloadPack(ctx, http.MethodPost, "/api/v1/pack/export", map[string]any{
		"uri":             NormalizeURI(uri),
		"include_vectors": includeVectors,
	}, outPath, "")
	return outPath, err
}

// BackupOVPack backs up public scopes into a local restore-only .ovpack file or multi-part bundle directory.
func (c *Client) BackupOVPack(ctx context.Context, to string, opts *PackOptions) (string, error) {
	includeVectors := opts != nil && opts.IncludeVectors
	if opts != nil && opts.MaxPartSize > 0 {
		return c.downloadPackBundle(ctx, "/api/v1/pack/backup", map[string]any{
			"include_vectors": includeVectors,
			"max_part_size":   opts.MaxPartSize,
		}, to)
	}
	outPath := packOutputPath(to, "", "openviking-backup", ".ovpack")
	err := c.downloadPack(ctx, http.MethodPost, "/api/v1/pack/backup", map[string]any{
		"include_vectors": includeVectors,
	}, outPath, "")
	return outPath, err
}

// BackupFullOVPack submits a ROOT backup and returns without waiting for it.
func (c *Client) BackupFullOVPack(ctx context.Context, maxPartSize int64) (map[string]any, error) {
	body := map[string]any{"full": true, "wait": false}
	if maxPartSize > 0 {
		body["max_part_size"] = maxPartSize
	}
	var result map[string]any
	err := c.doJSON(ctx, http.MethodPost, "/api/v1/pack/backup", nil, body, &result)
	return result, err
}

// UploadFullOVPackFile uploads one full dump file for a subsequent ROOT restore.
func (c *Client) UploadFullOVPackFile(ctx context.Context, source string) (string, error) {
	data, err := c.uploadFile(ctx, source, "/api/v1/resources/temp_upload", map[string]string{
		"upload_mode": "shared", "purpose": "full_dump",
	})
	if err != nil {
		return "", err
	}
	var result struct {
		ID string `json:"temp_file_id"`
	}
	err = json.Unmarshal(data, &result)
	return result.ID, err
}

// RestoreFullOVPack submits a ROOT restore from relative path to upload ID mappings.
func (c *Client) RestoreFullOVPack(ctx context.Context, uploads map[string]string) (map[string]any, error) {
	manifestID, ok := uploads["full-dump.json"]
	if !ok {
		return nil, errors.New("openviking: full-dump.json upload is required")
	}
	names := make([]string, 0, len(uploads)-1)
	for path := range uploads {
		if path != "full-dump.json" {
			names = append(names, path)
		}
	}
	sort.Strings(names)
	partIDs := make([]string, 0, len(names))
	for _, path := range names {
		partIDs = append(partIDs, uploads[path])
	}
	body := map[string]any{"full": true, "wait": false, "manifest_temp_file_id": manifestID, "part_temp_file_ids": partIDs}
	var result map[string]any
	err := c.doJSON(ctx, http.MethodPost, "/api/v1/pack/restore", nil, body, &result)
	return result, err
}

type FullOVPackFile struct {
	Path         string `json:"path"`
	Size         int64  `json:"size"`
	SHA256       string `json:"sha256"`
	DownloadPath string `json:"download_path"`
}

// GetFullOVPackIndex lists the files of a completed full backup in download order.
func (c *Client) GetFullOVPackIndex(ctx context.Context, taskID string) ([]FullOVPackFile, error) {
	var index struct {
		Files []FullOVPackFile `json:"files"`
	}
	err := c.doJSON(ctx, http.MethodGet, "/api/v1/pack/download/"+url.PathEscape(taskID), nil, nil, &index)
	return index.Files, err
}

// DownloadFullOVPackFile verifies the supplied SHA-256 before publishing one file.
func (c *Client) DownloadFullOVPackFile(ctx context.Context, taskID string, position int, to, expectedSHA256 string) error {
	if position < 0 || len(expectedSHA256) != sha256.Size*2 {
		return errors.New("openviking: full dump file requires a SHA-256 checksum")
	}
	path := fmt.Sprintf("/api/v1/pack/download/%s/manifest", url.PathEscape(taskID))
	if position > 0 {
		path = fmt.Sprintf("/api/v1/pack/download/%s/parts/%d", url.PathEscape(taskID), position)
	}
	return c.downloadPackArtifactWithRetry(ctx, path, to, expectedSHA256)
}

func packOutputPath(to, uri, fallback, extension string) string {
	if to == "" {
		to = "."
	}
	if info, err := os.Stat(to); err == nil && info.IsDir() {
		name := fallback
		if uri != "" {
			trimmed := strings.TrimRight(strings.TrimSpace(uri), "/")
			if last := filepath.Base(trimmed); last != "." && last != "/" && last != "" {
				name = last
			}
		}
		return filepath.Join(to, name+extension)
	}
	if !strings.HasSuffix(to, extension) {
		to += extension
	}
	return to
}

func (c *Client) downloadPack(
	ctx context.Context,
	method, path string,
	payload map[string]any,
	outPath, expectedSHA256 string,
) error {
	if err := os.MkdirAll(filepath.Dir(outPath), 0o755); err != nil {
		return err
	}
	var bodyReader io.Reader
	if payload != nil {
		body, err := json.Marshal(payload)
		if err != nil {
			return err
		}
		bodyReader = strings.NewReader(string(body))
	}
	req, err := c.newRequest(ctx, method, path, nil, bodyReader)
	if err != nil {
		return err
	}
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		data, readErr := io.ReadAll(resp.Body)
		if readErr != nil {
			return readErr
		}
		env, err := decodeEnvelope(resp.StatusCode, data)
		if err != nil {
			return err
		}
		if env.Error != nil {
			return apiError(resp.StatusCode, env.Error)
		}
		return &Error{Code: "UNKNOWN", Message: envelopeDetail(env, resp.StatusCode, data), StatusCode: resp.StatusCode}
	}
	file, err := os.CreateTemp(filepath.Dir(outPath), "."+filepath.Base(outPath)+"-*.tmp")
	if err != nil {
		return err
	}
	tempPath := file.Name()
	keepTemp := true
	defer func() {
		if keepTemp {
			_ = os.Remove(tempPath)
		}
	}()

	var dst io.Writer = file
	var hasher = sha256.New()
	if expectedSHA256 != "" {
		dst = io.MultiWriter(file, hasher)
	}
	if _, err := io.Copy(dst, resp.Body); err != nil {
		_ = file.Close()
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	if expectedSHA256 != "" {
		actual := hex.EncodeToString(hasher.Sum(nil))
		if actual != strings.ToLower(expectedSHA256) {
			return fmt.Errorf("openviking: checksum mismatch for %s: expected %s, got %s", outPath, expectedSHA256, actual)
		}
	}
	if err := os.Rename(tempPath, outPath); err != nil {
		return err
	}
	keepTemp = false
	return nil
}

func (c *Client) downloadPackArtifactWithRetry(ctx context.Context, downloadPath, outPath, expectedSHA256 string) error {
	var lastErr error
	for attempt := 0; attempt < 3; attempt++ {
		err := c.downloadPack(ctx, http.MethodGet, downloadPath, nil, outPath, expectedSHA256)
		if err == nil {
			return nil
		}
		var apiErr *Error
		if errors.As(err, &apiErr) {
			return err
		}
		lastErr = err
		if attempt < 2 {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(time.Duration(attempt+1) * 200 * time.Millisecond):
			}
		}
	}
	return lastErr
}

type packBundleArtifact struct {
	Filename     string `json:"filename"`
	SHA256       string `json:"sha256"`
	DownloadPath string `json:"download_path"`
}

type packBundleTaskResult struct {
	Manifest packBundleArtifact   `json:"manifest"`
	Parts    []packBundleArtifact `json:"parts"`
}

func (c *Client) waitForPackTask(ctx context.Context, taskID string) (*packBundleTaskResult, error) {
	for {
		task, err := c.GetTask(ctx, taskID)
		if err != nil {
			return nil, err
		}
		status, _ := task["status"].(string)
		switch status {
		case "completed":
			raw, err := json.Marshal(task["result"])
			if err != nil {
				return nil, err
			}
			var bundle packBundleTaskResult
			if err := json.Unmarshal(raw, &bundle); err != nil {
				return nil, err
			}
			return &bundle, nil
		case "failed", "cancelled":
			msg, _ := task["error"].(string)
			if msg == "" {
				msg = "OVPack task failed"
			}
			code := "INTERNAL"
			var details map[string]any
			if resMap, ok := task["result"].(map[string]any); ok {
				if cStr, ok := resMap["code"].(string); ok && cStr != "" {
					code = cStr
				}
				if dMap, ok := resMap["details"].(map[string]any); ok {
					details = dMap
				}
			}
			return nil, &Error{Code: code, Message: msg, Details: details}
		default:
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-time.After(200 * time.Millisecond):
			}
		}
	}
}

func resolveBundleChildPath(baseDir, filename string, requireContainedFile bool) (string, error) {
	if filename == "" || filename == "." || filename == ".." ||
		strings.ContainsAny(filename, "/\\\x00:") ||
		filepath.IsAbs(filename) ||
		filepath.Base(filename) != filename {
		return "", fmt.Errorf("openviking: invalid OVPack bundle filename %q", filename)
	}
	absDir, err := filepath.Abs(baseDir)
	if err != nil {
		return "", err
	}
	candidate := filepath.Join(absDir, filename)
	if filepath.Dir(candidate) != absDir {
		return "", fmt.Errorf("openviking: OVPack bundle filename %q escapes target directory", filename)
	}
	if requireContainedFile {
		partInfo, err := os.Stat(candidate)
		if err != nil || partInfo.IsDir() {
			return "", fmt.Errorf("openviking: missing OVPack bundle part file %s", candidate)
		}
		realDir, err := filepath.EvalSymlinks(absDir)
		if err != nil {
			return "", err
		}
		realFile, err := filepath.EvalSymlinks(candidate)
		if err != nil {
			return "", err
		}
		if filepath.Dir(realFile) != realDir {
			return "", fmt.Errorf("openviking: OVPack bundle part %q escapes bundle directory", filename)
		}
	}
	return candidate, nil
}

func (c *Client) downloadPackBundle(ctx context.Context, endpoint string, payload map[string]any, to string) (string, error) {
	if to == "" {
		to = "."
	}
	if info, err := os.Stat(to); err == nil && !info.IsDir() {
		return "", fmt.Errorf("openviking: %s is an existing file, expected a directory for multi-part OVPack", to)
	}
	if err := os.MkdirAll(to, 0o755); err != nil {
		return "", err
	}
	payload["wait"] = false
	var submitted struct {
		TaskID string `json:"task_id"`
	}
	if err := c.doJSON(ctx, http.MethodPost, endpoint, nil, payload, &submitted); err != nil {
		return "", err
	}
	bundle, err := c.waitForPackTask(ctx, submitted.TaskID)
	if err != nil {
		return "", err
	}
	for _, part := range bundle.Parts {
		partPath, err := resolveBundleChildPath(to, part.Filename, false)
		if err != nil {
			return "", err
		}
		if err := c.downloadPackArtifactWithRetry(ctx, part.DownloadPath, partPath, part.SHA256); err != nil {
			return "", err
		}
	}
	manifestName := bundle.Manifest.Filename
	if manifestName == "" {
		manifestName = "manifest.json"
	}
	manifestPath, err := resolveBundleChildPath(to, manifestName, false)
	if err != nil {
		return "", err
	}
	if err := c.downloadPackArtifactWithRetry(ctx, bundle.Manifest.DownloadPath, manifestPath, bundle.Manifest.SHA256); err != nil {
		return "", err
	}
	return to, nil
}

func detectPackBundle(filePath string) (string, []string, bool, error) {
	info, err := os.Stat(filePath)
	if err != nil {
		return "", nil, false, err
	}
	var manifestPath string
	if info.IsDir() {
		manifestPath = filepath.Join(filePath, "manifest.json")
		if _, err := os.Stat(manifestPath); err != nil {
			return "", nil, false, fmt.Errorf("openviking: missing manifest.json in OVPack bundle directory %s", filePath)
		}
	} else if filepath.Base(filePath) == "manifest.json" {
		manifestPath = filePath
	} else {
		return "", nil, false, nil
	}

	raw, err := os.ReadFile(manifestPath)
	if err != nil {
		return "", nil, false, err
	}
	var manifest struct {
		Kind  string `json:"kind"`
		Parts []struct {
			Filename string `json:"filename"`
		} `json:"parts"`
	}
	if err := json.Unmarshal(raw, &manifest); err != nil {
		return "", nil, false, fmt.Errorf("openviking: invalid OVPack bundle manifest %s: %w", manifestPath, err)
	}
	if manifest.Kind != "openviking.ovpack.bundle" {
		return "", nil, false, fmt.Errorf("openviking: invalid OVPack bundle manifest kind %q", manifest.Kind)
	}
	if len(manifest.Parts) == 0 {
		return "", nil, false, fmt.Errorf("openviking: OVPack bundle manifest %s contains no parts", manifestPath)
	}
	bundleDir := filepath.Dir(manifestPath)
	partPaths := make([]string, 0, len(manifest.Parts))
	for _, part := range manifest.Parts {
		if part.Filename == "" {
			return "", nil, false, fmt.Errorf("openviking: missing part filename in %s", manifestPath)
		}
		partPath, err := resolveBundleChildPath(bundleDir, part.Filename, true)
		if err != nil {
			return "", nil, false, err
		}
		partPaths = append(partPaths, partPath)
	}
	return manifestPath, partPaths, true, nil
}

func (c *Client) populatePackUploadPayload(ctx context.Context, filePath string, payload map[string]any) error {
	manifestPath, partPaths, isBundle, err := detectPackBundle(filePath)
	if err != nil {
		return err
	}
	if !isBundle {
		tempID, err := c.uploadPackFile(ctx, filePath)
		if err != nil {
			return err
		}
		payload["temp_file_id"] = tempID
		return nil
	}
	manifestID, err := c.uploadTempFile(ctx, manifestPath)
	if err != nil {
		return err
	}
	partIDs := make([]string, 0, len(partPaths))
	for _, partPath := range partPaths {
		partID, err := c.uploadTempFile(ctx, partPath)
		if err != nil {
			return err
		}
		partIDs = append(partIDs, partID)
	}
	payload["manifest_temp_file_id"] = manifestID
	payload["part_temp_file_ids"] = partIDs
	return nil
}

// ImportOVPack imports a local .ovpack file or multi-part bundle under parent.
func (c *Client) ImportOVPack(ctx context.Context, filePath, parent string, opts *ImportPackOptions) (string, error) {
	payload := map[string]any{
		"parent": NormalizeURI(parent),
	}
	if err := c.populatePackUploadPayload(ctx, filePath, payload); err != nil {
		return "", err
	}
	if opts != nil {
		setString(payload, "on_conflict", opts.OnConflict)
		setString(payload, "vector_mode", opts.VectorMode)
	}
	var result struct {
		URI string `json:"uri"`
	}
	err := c.doJSON(ctx, http.MethodPost, "/api/v1/pack/import", nil, payload, &result)
	return result.URI, err
}

// RestoreOVPack restores a local backup .ovpack file or multi-part bundle.
func (c *Client) RestoreOVPack(ctx context.Context, filePath string, opts *ImportPackOptions) (string, error) {
	payload := map[string]any{}
	if err := c.populatePackUploadPayload(ctx, filePath, payload); err != nil {
		return "", err
	}
	if opts != nil {
		setString(payload, "on_conflict", opts.OnConflict)
		setString(payload, "vector_mode", opts.VectorMode)
	}
	var result struct {
		URI string `json:"uri"`
	}
	err := c.doJSON(ctx, http.MethodPost, "/api/v1/pack/restore", nil, payload, &result)
	return result.URI, err
}

func (c *Client) uploadPackFile(ctx context.Context, filePath string) (string, error) {
	info, err := os.Stat(filePath)
	if err != nil {
		return "", err
	}
	if info.IsDir() {
		return "", fmt.Errorf("openviking: %s is a directory, expected .ovpack file", filePath)
	}
	return c.uploadTempFile(ctx, filePath)
}
