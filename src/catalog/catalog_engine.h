// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
#pragma once

#include <cstdint>
#include <memory>
#include <string>
#include <vector>

namespace vectordb {

class IndexEngine;
class KVStore;
class BytesRow;

// Collection-owned explicit declarations; effective values are resolved in C++.
class CatalogEngine {
 public:
  explicit CatalogEngine(const std::string& path);
  ~CatalogEngine();
  std::string execute(const std::string& request_json);
  // Caller holds a collection Store/index snapshot for the duration of this scan.
  std::string aggregate_filter(IndexEngine& index, KVStore& candidates,
                               const BytesRow& row, const std::string& request_json,
                               const std::vector<uint64_t>* labels = nullptr,
                               const std::vector<float>* scores = nullptr);
 private:
  class Impl;
  std::unique_ptr<Impl> impl_;
};

}  // namespace vectordb
