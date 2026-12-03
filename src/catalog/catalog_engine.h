// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
#pragma once

#include <cstdint>
#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <set>
#include <string>
#include <unordered_set>
#include <vector>

#include <rapidjson/fwd.h>

namespace vectordb {

class IndexEngine;
class KVStore;
class BytesRow;
struct SearchRequest;

// Collection-owned explicit declarations; effective values are resolved in C++.
class CatalogEngine {
 public:
  explicit CatalogEngine(const std::string& path);
  std::string execute(const std::string& request_json);
  // The caller checks the Store/index snapshot and retries on concurrent writes.
  // An empty result signals a change to the Catalog revision during the query.
  std::optional<std::string> aggregate_filter(
      IndexEngine& index, KVStore& candidates, const BytesRow& row,
      const std::string& request_json, const std::vector<uint64_t>* labels = nullptr,
      const std::vector<float>* scores = nullptr, const SearchRequest* query = nullptr);
 private:
  using JsonDoc = rapidjson::Document;
  using JsonValue = rapidjson::Value;
  using JsonAllocator = rapidjson::MemoryPoolAllocator<rapidjson::CrtAllocator>;

  struct Candidate {
    std::string label;
    std::string uri;
    double score;
  };
  using CandidateConsumer = std::function<void(size_t, const Candidate&)>;
  using CandidateSource = std::function<bool(const CandidateConsumer&)>;
  static std::optional<Candidate> project_candidate(const JsonValue& fields,
                                                      const std::string& primary_key,
                                                      double score);
  struct Declaration {
    std::string item_uuid;
    std::string root_uri;
    std::vector<std::string> item_attrs;
    // Use the original declaration when building a move/undo snapshot.
    std::string payload;
  };
  using GroupFilter = std::function<bool(const Declaration&, size_t)>;
  using MatchMembers = std::function<std::vector<bool>(const std::string&)>;

  bool group_candidates(const JsonValue& request, const std::string& scope,
                        const GroupFilter& filter, JsonDoc& result,
                        const CandidateSource& source) const;

  std::shared_ptr<KVStore> store_;
  std::map<std::string, Declaration> declarations_;
  std::map<std::string, std::string> uuid_roots_;
  std::map<std::string, std::set<std::string>> attribute_roots_;
  std::mutex mutex_;
  std::map<std::string, uint64_t> scope_revisions_;

  const Declaration* resolve_item(const std::string& scope,
                                  const std::string& uri) const;
  std::vector<std::string> subtree_keys(const std::string& scope,
                                        const std::string& uri) const;
  std::string identity_revision(const std::string& scope) const;
  void unindex_declaration(const std::string& record_key);
  void load_record(const std::string& record_key, const std::string& payload);
  std::unordered_set<const Declaration*> matching_attribute_roots(
      const std::string& scope, const JsonValue& filter) const;
  void expand_attribute_filter(const std::string& scope, JsonValue& filter,
                               JsonAllocator& allocator) const;
  JsonValue compile_item_filter(const std::string& scope, const JsonValue& request,
                                JsonAllocator& allocator) const;
  GroupFilter compile_group_filter(const std::string& scope, const JsonValue& filter,
                                   bool prefiltered, const MatchMembers& match_members) const;
  using Changes = std::map<std::string, std::optional<std::string>>;
  void commit(const std::string& scope, const Changes& changes);
};

}  // namespace vectordb
