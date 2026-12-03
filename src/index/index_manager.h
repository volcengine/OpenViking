// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
#pragma once
#include <functional>
#include <string>
#include <vector>
#include "index/common_structs.h"

namespace vectordb {
class IndexManager {
 public:
  IndexManager() = default;

  virtual ~IndexManager() = default;

  virtual int search(const SearchRequest& req, SearchResult& result) = 0;

  // The native-only visitor runs under the index read lock.
  virtual void visit_filtered_labels(
      const std::string& dsl,
      const std::function<void(uint64_t)>& visitor) = 0;
  virtual std::vector<bool> match_filtered_labels(
      const std::string& dsl, const std::vector<uint64_t>& labels) = 0;

  virtual int search_with_filter_token(const SearchRequest& req,
                                       uint64_t filter_token,
                                       SearchResult& result,
                                       bool& token_found) = 0;

  virtual int set_filter_layout(
      const std::vector<uint64_t>& ordered_labels) = 0;

  virtual int evaluate_filter(const std::string& dsl,
                              uint64_t max_cached_candidates,
                              FilterResult& result) = 0;

  // A narrow result may omit bitset_words because adaptive mode will route it
  // to native search. A zero threshold retains evaluate_filter semantics.
  virtual int evaluate_filter_for_routing(const std::string& dsl,
                                          uint64_t native_threshold,
                                          FilterResult& result) = 0;

  virtual int add_data(const std::vector<AddDataRequest>& data_list) = 0;

  virtual int delete_data(const std::vector<DeleteDataRequest>& data_list) = 0;

  virtual int rebuild_scalar_index(
      const std::string& scalar_index_json,
      const std::function<bool(std::vector<AddDataRequest>&)>& read_batch) = 0;

  virtual int64_t dump(const std::string& dir) = 0;

  virtual int get_state(StateResult& state_result) = 0;
};
}  // namespace vectordb
