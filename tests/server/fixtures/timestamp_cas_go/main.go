// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strconv"
	"time"

	openviking "github.com/volcengine/OpenViking/sdk/go"
)

func run() error {
	client, err := openviking.NewClient(openviking.Config{
		BaseURL: os.Getenv("OV_CAS_TEST_URL"),
		APIKey:  os.Getenv("OV_CAS_TEST_API_KEY"),
		Timeout: 10 * time.Second,
	})
	if err != nil {
		return err
	}
	defer client.CloseIdleConnections()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	if len(os.Args) < 3 {
		return fmt.Errorf("expected mode and URI")
	}
	mode, uri := os.Args[1], os.Args[2]
	before, err := client.ReadMeta(ctx, uri, 0, -1)
	if err != nil {
		return err
	}
	if before.Meta.TimestampVersion == nil {
		return fmt.Errorf("stored timestamp version is unavailable")
	}
	plain, err := client.Read(ctx, uri, 0, -1)
	if err != nil || plain != before.Content {
		return fmt.Errorf("plain and metadata reads differ: %v", err)
	}
	expected := *before.Meta.TimestampVersion
	if mode == "reject" {
		if len(os.Args) != 4 {
			return fmt.Errorf("reject mode requires the stale version")
		}
		expected, err = strconv.ParseInt(os.Args[3], 10, 64)
		if err != nil {
			return err
		}
	} else if mode != "update" {
		return fmt.Errorf("unknown mode %q", mode)
	}
	content := "go-current"
	if mode == "reject" {
		content = "stale-go-must-not-be-written"
	}
	// Local filesystem versions have millisecond precision.
	time.Sleep(5 * time.Millisecond)
	_, writeErr := client.Write(ctx, uri, content, &openviking.WriteOptions{
		ExpectedTimestampVersion: &expected,
		DeferProcessing:          true,
	})
	report := map[string]any{"expected_version": expected}
	if mode == "reject" {
		var apiErr *openviking.Error
		if !errors.As(writeErr, &apiErr) || apiErr.StatusCode != 409 || apiErr.Code != "CONFLICT" {
			return fmt.Errorf("expected timestamp conflict, got %v", writeErr)
		}
		report["status_code"], report["code"], report["details"] = apiErr.StatusCode, apiErr.Code, apiErr.Details
	} else if writeErr != nil {
		return writeErr
	} else {
		report["accepted"] = true
	}
	after, err := client.ReadMeta(ctx, uri, 0, -1)
	if err != nil {
		return err
	}
	report["content"], report["version"] = after.Content, after.Meta.TimestampVersion
	return json.NewEncoder(os.Stdout).Encode(report)
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
