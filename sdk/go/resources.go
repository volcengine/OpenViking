// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

package openviking

import (
	"context"
	"fmt"
	"net/http"
)

// AddResource imports a local path or remote URL into OpenViking resources.
func (c *Client) AddResource(ctx context.Context, path string, opts *AddResourceOptions) (map[string]any, error) {
	if opts == nil {
		opts = &AddResourceOptions{}
	}
	if opts.To != "" && opts.Parent != "" {
		return nil, fmt.Errorf("openviking: cannot specify both To and Parent")
	}
	payload := map[string]any{
		"reason":                opts.Reason,
		"instruction":           opts.Instruction,
		"wait":                  opts.Wait,
		"strict":                opts.Strict,
		"directly_upload_media": boolValue(opts.DirectlyUploadMedia, true),
		"watch_interval":        opts.WatchInterval,
	}
	setString(payload, "to", normalizeOptionalURI(opts.To))
	setString(payload, "parent", normalizeOptionalURI(opts.Parent))
	if opts.CreateParent != nil {
		payload["create_parent"] = *opts.CreateParent
	}
	setString(payload, "add_type", opts.AddType)
	setString(payload, "ignore_dirs", opts.IgnoreDirs)
	setString(payload, "include", opts.Include)
	setString(payload, "exclude", opts.Exclude)
	if opts.PreserveStructure != nil {
		payload["preserve_structure"] = *opts.PreserveStructure
	}
	setString(payload, "processing_mode", opts.ProcessingMode)
	setAny(payload, "telemetry", opts.Telemetry)
	// Only attach args when arguments were actually provided. Instances that
	// predate #2549 (which added the args field to the resources route under
	// model_config=ConfigDict(extra="forbid")) reject an empty args object with
	// "body.args: Extra inputs are not permitted". Mirrors the Python SDK
	// _compact_request_body (#2834) and the Rust CLI compact_request_body (#2799).
	if len(opts.Args) > 0 {
		payload["args"] = opts.Args
	}
	if opts.ACL != nil {
		payload["acl"] = opts.ACL
	}
	if opts.Tags != nil || opts.TagMode == "clear" {
		if opts.Tags != nil {
			payload["tags"] = opts.Tags
		}
		if opts.TagMode != "" {
			payload["tag_mode"] = opts.TagMode
		}
	}
	if err := c.addLocalUpload(ctx, payload, path, true, false); err != nil {
		return nil, err
	}
	if err := mergeExtraProtected(payload, opts.Extra, "create_parent"); err != nil {
		return nil, err
	}
	var result map[string]any
	err := c.doJSON(ctx, http.MethodPost, "/api/v1/resources", nil, payload, &result)
	return result, err
}
