// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
#include "catalog/catalog_engine.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <limits>
#include <stdexcept>
#include <string_view>
#include <unordered_map>
#include <utility>

#include "common/json_utils.h"
#include "index/index_engine.h"
#include "store/bytes_row.h"
#include "store/kv_store.h"
#include "store/persist_store.h"
#include "store/volatile_store.h"

namespace vectordb {

namespace {

constexpr size_t kItemCandidateBatchSize = 256;

JsonDoc parse(const std::string& value) {
  JsonDoc doc;
  doc.Parse(value.c_str(), value.size());
  if (doc.HasParseError() || !doc.IsObject()) {
    throw std::invalid_argument("Catalog expects a JSON object");
  }
  return doc;
}

std::string required_string(const JsonValue& obj, const char* name) {
  if (!obj.IsObject() || !obj.HasMember(name) || !obj[name].IsString() ||
      obj[name].GetStringLength() == 0) {
    throw std::invalid_argument(std::string("Catalog requires ") + name);
  }
  std::string value(obj[name].GetString(), obj[name].GetStringLength());
  if (value.find('\0') != std::string::npos) {
    throw std::invalid_argument("Catalog strings cannot contain NUL");
  }
  return value;
}

std::string required_item_uuid(const JsonValue& record) {
  if (!record.HasMember("item_uuids") || !record["item_uuids"].IsArray() ||
      record["item_uuids"].Size() != 1 || !record["item_uuids"][0].IsString() ||
      record["item_uuids"][0].GetStringLength() == 0) {
    throw std::invalid_argument("An Item root must declare one item_uuids string");
  }
  const auto& id = record["item_uuids"][0];
  std::string uuid(id.GetString(), id.GetStringLength());
  if (uuid.find('\0') != std::string::npos) {
    throw std::invalid_argument("item_uuids cannot contain NUL");
  }
  return uuid;
}

std::string canonical(std::string uri) {
  if (uri.rfind("viking://", 0) == 0) uri = "/" + uri.substr(9);
  if (uri.empty() || uri[0] != '/' || uri.find('\0') != std::string::npos) {
    throw std::invalid_argument("Catalog requires an absolute URI");
  }
  while (uri.size() > 1 && uri.back() == '/') uri.pop_back();
  size_t start = 1;
  while (start < uri.size()) {
    const auto end = uri.find('/', start);
    const auto part = uri.substr(start, end - start);
    if (part.empty() || part == "." || part == "..") {
      throw std::invalid_argument("Catalog URI must be canonical");
    }
    if (end == std::string::npos) break;
    start = end + 1;
  }
  return uri;
}

std::string parent(const std::string& uri) {
  if (uri == "/") return "";
  const auto slash = uri.rfind('/');
  return slash == 0 ? "/" : uri.substr(0, slash);
}

std::string key(const std::string& scope, const std::string& uri) {
  return scope + '\0' + uri;
}

bool in_tree(const std::string& uri, const std::string& root) {
  return uri == root || root == "/" ||
         (uri.size() > root.size() && uri.compare(0, root.size(), root) == 0 &&
          uri[root.size()] == '/');
}

JsonValue json_text(std::string_view value, JsonAllocator& allocator) {
  return JsonValue(value.data(), static_cast<rapidjson::SizeType>(value.size()), allocator);
}

template <class Strings>
JsonValue json_strings(const Strings& values, JsonAllocator& allocator) {
  JsonValue array(rapidjson::kArrayType);
  for (const auto& value : values) array.PushBack(json_text(value, allocator), allocator);
  return array;
}

void put_string(JsonValue& obj, const char* name, const std::string& value,
                JsonAllocator& allocator) {
  if (obj.HasMember(name)) obj.RemoveMember(name);
  obj.AddMember(JsonValue(name, allocator), json_text(value, allocator), allocator);
}

JsonValue logical(const char* op, JsonValue clauses, JsonAllocator& allocator) {
  JsonValue result(rapidjson::kObjectType);
  result.AddMember("op", JsonValue(op, allocator), allocator);
  result.AddMember("conds", clauses, allocator);
  return result;
}

std::vector<std::string> read_item_attrs(const JsonValue& attrs) {
  if (!attrs.IsArray()) {
    throw std::invalid_argument("item_attrs must be a string list in the engine");
  }
  std::set<std::string> keys;
  std::vector<std::string> values;
  values.reserve(attrs.Size());
  for (const auto& entry : attrs.GetArray()) {
    if (!entry.IsString()) {
      throw std::invalid_argument("item_attrs must contain strings");
    }
    std::string value(entry.GetString(), entry.GetStringLength());
    const auto separator = value.find('=');
    if (separator == std::string::npos || separator == 0 ||
        value.find('\0') != std::string::npos) {
      throw std::invalid_argument("item_attrs entries must use key=value");
    }
    if (!keys.insert(value.substr(0, separator)).second) {
      throw std::invalid_argument("item_attrs keys must be unique");
    }
    values.push_back(std::move(value));
  }
  return values;
}

void require_unchanged_attrs(std::vector<std::string> supplied,
                             std::vector<std::string> stored) {
  std::sort(supplied.begin(), supplied.end());
  std::sort(stored.begin(), stored.end());
  if (supplied != stored) {
    throw std::invalid_argument("item_attrs cannot change after an Item is declared");
  }
}

JsonValue impossible_filter(JsonAllocator& allocator) {
  const auto empty = parse(
      "{\"op\":\"and\",\"conds\":[{\"op\":\"must\",\"field\":\"uri\","
      "\"conds\":[\"/\"],\"para\":\"-d=0\"},{\"op\":\"must_not\","
      "\"field\":\"uri\",\"conds\":[\"/\"],\"para\":\"-d=0\"}]}");
  return JsonValue(empty, allocator);
}

JsonValue path_filter(JsonValue paths, JsonAllocator& allocator) {
  JsonValue filter(rapidjson::kObjectType);
  filter.AddMember("op", "must", allocator);
  filter.AddMember("field", "uri", allocator);
  filter.AddMember("conds", paths, allocator);
  filter.AddMember("para", "-d=-1", allocator);
  return filter;
}

std::string_view string_member(const JsonValue& value, const char* name) {
  if (!value.IsObject() || !value.HasMember(name) || !value[name].IsString()) return {};
  const auto& member = value[name];
  return {member.GetString(), member.GetStringLength()};
}

bool contains_item_attrs(const JsonValue& filter) {
  if (!filter.IsObject()) return false;
  if (filter.HasMember("filter")) return contains_item_attrs(filter["filter"]);
  const auto op = string_member(filter, "op");
  if (op == "and" || op == "or") {
    if (!filter.HasMember("conds") || !filter["conds"].IsArray()) return false;
    const auto children = filter["conds"].GetArray();
    return std::any_of(children.begin(), children.end(), contains_item_attrs);
  }
  return string_member(filter, "field") == "item_attrs";
}

}  // namespace

CatalogEngine::CatalogEngine(const std::string& path)
    : store_(path.empty() ? std::static_pointer_cast<KVStore>(std::make_shared<VolatileStore>())
                          : std::make_shared<PersistStore>(path)) {
  for (const auto& [record_key, payload] : store_->seek_range("", "\xff")) {
    load_record(record_key, payload);
  }
}

void CatalogEngine::commit(const std::string& scope, const Changes& changes) {
  if (changes.empty()) return;
  std::vector<StorageOp> operations;
  operations.reserve(changes.size());
  for (const auto& [record_key, payload] : changes) {
    operations.push_back({payload ? StorageOp::PUT_OP : StorageOp::DELETE_OP,
                          record_key, payload.value_or("")});
  }
  if (store_->exec_op(operations) != 0) {
    throw std::runtime_error("Catalog transaction failed");
  }
  // Remove old UUID postings before inserting any moved declaration.
  for (const auto& entry : changes) unindex_declaration(entry.first);
  for (const auto& [record_key, payload] : changes) {
    if (payload) load_record(record_key, *payload);
  }
  ++scope_revisions_[scope];
}

void CatalogEngine::unindex_declaration(const std::string& record_key) {
  const auto found = declarations_.find(record_key);
  if (found == declarations_.end()) return;
  const auto scope = record_key.substr(0, record_key.find('\0'));
  uuid_roots_.erase(key(scope, found->second.item_uuid));
  for (const auto& attr : found->second.item_attrs) {
    const auto posting = attribute_roots_.find(key(scope, attr));
    if (posting == attribute_roots_.end()) continue;
    posting->second.erase(record_key);
    if (posting->second.empty()) attribute_roots_.erase(posting);
  }
  declarations_.erase(found);
}

void CatalogEngine::load_record(const std::string& record_key,
                                      const std::string& payload) {
  const auto separator = record_key.find('\0');
  if (separator == std::string::npos || record_key[separator + 1] != '/') return;
  const auto record = parse(payload);
  if (!record.HasMember("item_uuids")) return;
  Declaration item{
      required_item_uuid(record), record_key.substr(separator + 1),
      record.HasMember("item_attrs") ? read_item_attrs(record["item_attrs"])
                                     : std::vector<std::string>{},
      payload};
  const auto scope = record_key.substr(0, separator);
  uuid_roots_[key(scope, item.item_uuid)] = record_key;
  for (const auto& attr : item.item_attrs) {
    attribute_roots_[key(scope, attr)].insert(record_key);
  }
  declarations_[record_key] = std::move(item);
}

std::vector<std::string> CatalogEngine::subtree_keys(
    const std::string& scope, const std::string& uri) const {
  std::vector<std::string> keys;
  const auto root = key(scope, uri);
  if (uri != "/" && declarations_.count(root)) keys.push_back(root);
  const auto prefix = uri == "/" ? root : root + "/";
  for (auto it = declarations_.lower_bound(prefix);
       it != declarations_.end() && it->first.rfind(prefix, 0) == 0; ++it) {
    keys.push_back(it->first);
  }
  return keys;
}

std::string CatalogEngine::identity_revision(const std::string& scope) const {
  const auto found = scope_revisions_.find(scope);
  return std::to_string(found == scope_revisions_.end() ? 0 : found->second);
}

const CatalogEngine::Declaration* CatalogEngine::resolve_item(
    const std::string& scope, const std::string& uri) const {
  for (std::string current = uri; !current.empty(); current = parent(current)) {
    const auto found = declarations_.find(key(scope, current));
    if (found != declarations_.end()) return &found->second;
  }
  return nullptr;
}

void CatalogEngine::expand_attribute_filter(const std::string& scope,
                                            JsonValue& filter,
                                            JsonAllocator& allocator) const {
  if (!filter.IsObject()) {
    throw std::invalid_argument("Catalog filter must be an object");
  }
  if (filter.HasMember("filter")) {
    expand_attribute_filter(scope, filter["filter"], allocator);
    return;
  }
  const auto op = string_member(filter, "op");
  if (op == "and" || op == "or") {
    if (!filter.HasMember("conds") || !filter["conds"].IsArray()) {
      throw std::invalid_argument("Catalog logical filter requires conds");
    }
    for (auto& child : filter["conds"].GetArray()) {
      expand_attribute_filter(scope, child, allocator);
    }
    return;
  }
  if (string_member(filter, "field") != "item_attrs") return;

  const auto matched = matching_attribute_roots(scope, filter);
  const auto prefix = key(scope, "/");
  JsonValue paths(rapidjson::kArrayType);
  for (auto it = declarations_.lower_bound(prefix);
       it != declarations_.end() && it->first.rfind(prefix, 0) == 0; ++it) {
    if ((matched.count(&it->second) != 0) != (op == "must")) continue;
    const auto& uri = it->second.root_uri;
    paths.PushBack(json_text(uri, allocator), allocator);
    paths.PushBack(json_text("viking:/" + uri, allocator), allocator);
  }
  filter = paths.Empty() ? impossible_filter(allocator)
                         : path_filter(std::move(paths), allocator);
}

std::unordered_set<const CatalogEngine::Declaration*>
CatalogEngine::matching_attribute_roots(
    const std::string& scope, const JsonValue& filter) const {
  std::unordered_set<const Declaration*> matched;
  const auto op = required_string(filter, "op");
  if (op != "must" && op != "must_not") {
    throw std::invalid_argument("item_attrs filters support must and must_not only");
  }
  if (!filter.HasMember("conds") || !filter["conds"].IsArray()) {
    throw std::invalid_argument("item_attrs filter requires conds");
  }
  for (const auto& cond : filter["conds"].GetArray()) {
    if (!cond.IsString()) {
      throw std::invalid_argument("item_attrs filter conds must be strings");
    }
    const auto posting = attribute_roots_.find(
        key(scope, std::string(cond.GetString(), cond.GetStringLength())));
    if (posting != attribute_roots_.end()) {
      for (const auto& root : posting->second) matched.insert(&declarations_.at(root));
    }
  }
  return matched;
}

JsonValue CatalogEngine::compile_item_filter(
    const std::string& scope, const JsonValue& request,
    JsonAllocator& allocator) const {
  JsonValue compiled(request["filter"], allocator);
  expand_attribute_filter(scope, compiled, allocator);
  const auto prefixes = request.FindMember("required_uri_prefixes");
  if (prefixes != request.MemberEnd() && prefixes->value.IsArray() && !prefixes->value.Empty()) {
    const auto paths = prefixes->value.GetArray();
    const auto covered = [&](const JsonValue& path) {
      return path.IsString() && path.GetString()[0] == '/' &&
             resolve_item(scope, std::string(path.GetString(), path.GetStringLength()));
    };
    // The original predicate already restricts every candidate to an Item subtree.
    if (std::all_of(paths.begin(), paths.end(), covered)) return compiled;
  }
  JsonValue roots(rapidjson::kArrayType);
  const auto prefix = key(scope, "/");
  for (auto it = declarations_.lower_bound(prefix);
       it != declarations_.end() && it->first.rfind(prefix, 0) == 0; ++it) {
    const auto& uri = it->second.root_uri;
    // An ancestor's path already covers this subtree.
    if (!resolve_item(scope, parent(uri))) {
      // Direct collection writes can keep the URI scheme in the path index.
      roots.PushBack(json_text(uri, allocator), allocator);
      roots.PushBack(json_text("viking:/" + uri, allocator), allocator);
    }
  }
  auto membership = roots.Empty() ? impossible_filter(allocator)
                                  : path_filter(std::move(roots), allocator);
  if (compiled.HasMember("sorter") && !compiled.HasMember("filter")) {
    compiled.AddMember("filter", membership, allocator);
    return compiled;
  }
  auto& predicate = compiled.HasMember("filter") ? compiled["filter"] : compiled;
  if (!predicate.ObjectEmpty()) {
    JsonValue clauses(rapidjson::kArrayType);
    clauses.PushBack(predicate, allocator).PushBack(membership, allocator);
    membership = logical("and", std::move(clauses), allocator);
  }
  predicate = std::move(membership);
  return compiled;
}

CatalogEngine::GroupFilter CatalogEngine::compile_group_filter(
    const std::string& scope, const JsonValue& filter, bool prefiltered,
    const MatchMembers& match_members) const {
  if (filter.IsObject() && filter.HasMember("filter")) {
    return compile_group_filter(scope, filter["filter"], prefiltered, match_members);
  }
  if (!contains_item_attrs(filter)) {
    if (prefiltered) return {};

    // A member predicate under a mixed OR may not have matched during recall.
    JsonDoc dsl(rapidjson::kObjectType);
    auto& allocator = dsl.GetAllocator();
    JsonValue account(rapidjson::kObjectType);
    account.AddMember("op", "must", allocator);
    account.AddMember("field", "account_id", allocator);
    account.AddMember("conds", json_strings(std::array{scope}, allocator), allocator);
    JsonValue clauses(rapidjson::kArrayType);
    clauses.PushBack(account, allocator).PushBack(JsonValue(filter, allocator), allocator);
    dsl.AddMember("filter", logical("and", std::move(clauses), allocator), allocator);
    return [matches = match_members(json_stringify(dsl))](const Declaration&, size_t position) {
      return matches[position];
    };
  }

  const auto op = string_member(filter, "op");
  if (op == "and" || op == "or") {
    const bool conjunction = op == "and";
    std::vector<GroupFilter> children;
    for (const auto& child : filter["conds"].GetArray()) {
      auto predicate = compile_group_filter(scope, child, prefiltered && conjunction, match_members);
      if (predicate) children.push_back(std::move(predicate));
    }
    return [children = std::move(children), conjunction](const Declaration& item, size_t position) {
      const auto matches = [&](const GroupFilter& child) { return child(item, position); };
      return conjunction ? std::all_of(children.begin(), children.end(), matches)
                         : std::any_of(children.begin(), children.end(), matches);
    };
  }

  auto matches = matching_attribute_roots(scope, filter);
  return [matches = std::move(matches), required = op == "must"](
             const Declaration& item, size_t) {
    return (matches.count(&item) != 0) == required;
  };
}

bool CatalogEngine::group_candidates(
    const JsonValue& req, const std::string& scope, const GroupFilter& filter,
    JsonDoc& result, const CandidateSource& source) const {
  auto& allocator = result.GetAllocator();
  const auto aggregation = required_string(req, "aggregation");
  if (aggregation != "max" && aggregation != "sum") {
    throw std::invalid_argument("aggregation must be max or sum");
  }
  if (!req.HasMember("max_groups") || !req["max_groups"].IsInt() ||
      req["max_groups"].GetInt() <= 0) {
    throw std::invalid_argument("max_groups must be a positive integer");
  }
  const int max_groups = req["max_groups"].GetInt();
  constexpr size_t max_members = 1000;
  const bool has_threshold = req.HasMember("score_threshold");
  const double threshold = has_threshold && req["score_threshold"].IsNumber()
                               ? req["score_threshold"].GetDouble()
                               : 0.0;
  if (has_threshold &&
      (!req["score_threshold"].IsNumber() || !std::isfinite(threshold))) {
    throw std::invalid_argument("score_threshold must be finite");
  }

  struct Group {
    const Declaration* root;
    double score;
    uint64_t count = 0;
    std::vector<Candidate> members;
  };
  const auto better_member = [](const Candidate& left, const Candidate& right) {
    if (left.score != right.score) return left.score > right.score;
    return left.label < right.label;
  };
  const double initial_score = aggregation == "max"
                                   ? -std::numeric_limits<double>::infinity() : 0.0;
  std::unordered_map<const Declaration*, Group> grouped;
  const auto consume = [&](size_t position, const Candidate& candidate) {
    for (auto* item = resolve_item(scope, candidate.uri); item;
         item = resolve_item(scope, parent(item->root_uri))) {
      if (filter && !filter(*item, position)) continue;
      auto& group = grouped.try_emplace(item, Group{item, initial_score}).first->second;
      group.score = aggregation == "max" ? std::max(group.score, candidate.score)
                                         : group.score + candidate.score;
      ++group.count;
      // Keep only the best evidence, while scoring/counting every member.
      // A heap with this comparator puts the worst retained member first.
      if (group.members.size() == max_members) {
        if (!better_member(candidate, group.members.front())) continue;
        std::pop_heap(group.members.begin(), group.members.end(), better_member);
        group.members.pop_back();
      }
      group.members.push_back(candidate);
      std::push_heap(group.members.begin(), group.members.end(), better_member);
    }
  };
  if (!source(consume)) return false;
  // Apply the threshold after all members have contributed to the Item score.
  std::vector<Group> groups;
  for (auto& pair : grouped) {
    auto& group = pair.second;
    if (!has_threshold || group.score >= threshold) {
      groups.push_back(std::move(group));
    }
  }
  // Break ties by UUID so filter-only Items with zero scores have stable order.
  const auto better_group = [](const Group& left, const Group& right) {
    if (left.score != right.score) return left.score > right.score;
    return left.root->item_uuid < right.root->item_uuid;
  };
  if (groups.size() > static_cast<size_t>(max_groups)) {
    std::nth_element(groups.begin(), groups.begin() + max_groups, groups.end(), better_group);
    groups.resize(max_groups);
  }
  std::sort(groups.begin(), groups.end(), better_group);

  JsonValue output_groups(rapidjson::kArrayType);
  for (auto& group : groups) {
    std::sort(group.members.begin(), group.members.end(), better_member);
    JsonValue output(rapidjson::kObjectType);
    const auto& item = *group.root;
    put_string(output, "entity_id", item.item_uuid, allocator);
    output.AddMember("entity_score", group.score, allocator);
    put_string(output, "entity_uri", item.root_uri, allocator);
    output.AddMember("entity_attrs", json_strings(item.item_attrs, allocator), allocator);
    const auto count = group.count;
    const bool truncated = count > group.members.size();
    output.AddMember("candidate_members_count", count, allocator);
    output.AddMember("candidate_members_truncated", truncated, allocator);
    JsonValue uris(rapidjson::kArrayType);
    for (const auto& member : group.members) {
      uris.PushBack(json_text(member.uri, allocator), allocator);
    }
    output.AddMember("candidate_members_uri", uris, allocator);
    output_groups.PushBack(output, allocator);
  }
  result.AddMember("groups", output_groups, allocator);
  return true;
}

std::optional<CatalogEngine::Candidate> CatalogEngine::project_candidate(
    const JsonValue& fields, const std::string& primary_key, double score) {
  if (!fields.HasMember("uri") || !fields["uri"].IsString() ||
      fields["uri"].GetStringLength() == 0) return std::nullopt;
  const auto pk = fields.FindMember(primary_key.c_str());
  if (pk == fields.MemberEnd()) {
    throw std::runtime_error("Item candidate is missing its primary key");
  }
  std::string label;
  if (pk->value.IsString()) {
    label.assign(pk->value.GetString(), pk->value.GetStringLength());
  } else if (pk->value.IsUint64()) {
    label = std::to_string(pk->value.GetUint64());
  } else if (pk->value.IsInt64()) {
    label = std::to_string(pk->value.GetInt64());
  } else {
    throw std::runtime_error("Item candidate primary key must be string or integer");
  }
  if (label.empty() || label.find('\0') != std::string::npos) {
    throw std::invalid_argument("Item candidate label must be non-empty and without NUL");
  }
  if (!std::isfinite(score)) {
    throw std::invalid_argument("candidate score must be finite");
  }
  return Candidate{std::move(label), canonical(required_string(fields, "uri")), score};
}

std::optional<std::string> CatalogEngine::aggregate_filter(
    IndexEngine& index, KVStore& candidates, const BytesRow& row,
    const std::string& request_json, const std::vector<uint64_t>* labels,
    const std::vector<float>* scores, const SearchRequest* query) {
  const auto req = parse(request_json);
  const auto scope = required_string(req, "scope");
  const auto table = required_string(req, "candidate_table");
  const auto primary_key = required_string(req, "primary_key");
  std::unique_lock<std::mutex> guard(mutex_);
  const auto revision = identity_revision(scope);
  SearchResult recalled;
  if (query) {
    if (labels || !req.HasMember("filter")) {
      throw std::invalid_argument("Native Item recall requires a filter and no supplied candidates");
    }
    JsonDoc count_dsl(rapidjson::kObjectType);
    auto& allocator = count_dsl.GetAllocator();
    const auto compiled = compile_item_filter(scope, req, allocator);
    guard.unlock();
    JsonValue predicate(compiled.HasMember("filter") ? compiled["filter"] : compiled, allocator);
    JsonValue sorter(rapidjson::kObjectType);
    sorter.AddMember("op", "count", allocator);
    count_dsl.AddMember("filter", predicate, allocator);
    count_dsl.AddMember("sorter", sorter, allocator);
    SearchRequest count_query;
    count_query.topk = 1;
    count_query.dsl = json_stringify(count_dsl);
    SearchRequest recall_query = *query;
    recall_query.dsl = json_stringify(compiled);

    // The group limit applies after aggregation. Exact counts and sums need every matching member.
    const auto count_response = index.search(count_query);
    JsonDoc counts;
    counts.Parse(count_response.extra_json.c_str());
    const bool counted = counts.IsObject() && counts.HasMember("__total_count__") &&
                         counts["__total_count__"].IsUint();
    if (counted) {
      recall_query.topk = counts["__total_count__"].GetUint();
      if (recall_query.topk != 0) recalled = index.search(recall_query);
    }
    guard.lock();
    if (identity_revision(scope) != revision) return std::nullopt;
    if (!counted) throw std::invalid_argument("Native index could not count eligible Item members");
    labels = &recalled.labels;
    scores = &recalled.scores;
  }

  std::vector<uint64_t> filtered_labels;
  if (!labels) {
    if (!req.HasMember("filter")) throw std::invalid_argument("Catalog requires filter");
    JsonDoc dsl(rapidjson::kObjectType);
    auto filter = compile_item_filter(scope, req, dsl.GetAllocator());
    if (!filter.HasMember("filter")) {
      dsl.AddMember("filter", filter, dsl.GetAllocator());
    }
    guard.unlock();
    index.visit_filtered_labels(json_stringify(dsl.ObjectEmpty() ? filter : dsl),
                                [&](uint64_t label) { filtered_labels.push_back(label); });
    guard.lock();
    if (identity_revision(scope) != revision) return std::nullopt;
  } else if (!scores || labels->size() != scores->size()) {
    throw std::invalid_argument("Item candidate labels and scores differ in size");
  }

  const auto& item_labels = labels ? *labels : filtered_labels;
  const auto match_members = [&](const std::string& dsl) {
    guard.unlock();
    auto matches = index.match_filtered_labels(dsl, item_labels);
    guard.lock();
    return matches;
  };
  const auto group_filter = req.HasMember("filter")
                                ? compile_group_filter(scope, req["filter"], true, match_members)
                                : GroupFilter{};
  // A member lookup can release the lock after a sibling captured declaration pointers.
  if (identity_revision(scope) != revision) return std::nullopt;

  JsonDoc result(rapidjson::kObjectType);
  auto& allocator = result.GetAllocator();
  const auto stream_candidates = [&](const CandidateConsumer& consume) {
    std::vector<std::string> keys;
    keys.reserve(kItemCandidateBatchSize);
    for (size_t start = 0; start < item_labels.size(); start += kItemCandidateBatchSize) {
      keys.clear();
      const auto end = std::min(start + kItemCandidateBatchSize, item_labels.size());
      for (size_t i = start; i < end; ++i) keys.push_back(table + std::to_string(item_labels[i]));

      guard.unlock();
      const auto records = candidates.get_data(keys);
      guard.lock();
      if (identity_revision(scope) != revision) return false;
      if (records.size() != keys.size()) {
        throw std::runtime_error("Incomplete Item candidate batch");
      }
      for (size_t i = 0; i < records.size(); ++i) {
        const auto& record = records[i];
        // Scored recall can overlap a deletion. A scalar scan expects every row in its snapshot.
        if (record.empty()) {
          if (labels) continue;
          throw std::runtime_error("Item candidate missing from Store snapshot");
        }
        const auto fields_value = row.deserialize_field(record, "fields");
        const auto* encoded = std::get_if<std::string>(&fields_value);
        if (!encoded) {
          if (labels) continue;
          throw std::runtime_error("Item candidate fields must be JSON text");
        }
        JsonDoc fields;
        fields.Parse(encoded->data(), encoded->size());
        if (fields.HasParseError() || !fields.IsObject()) {
          if (labels) continue;
          throw std::invalid_argument("Catalog expects a JSON object");
        }
        const auto score = labels ? (*scores)[start + i] : 0.0;
        if (auto candidate = project_candidate(fields, primary_key, score)) {
          consume(start + i, *candidate);
        }
      }
    }
    return true;
  };
  if (!group_candidates(req, scope, group_filter, result, stream_candidates)) return std::nullopt;
  put_string(result, "revision", revision, allocator);
  return json_stringify(result);
}

std::string CatalogEngine::execute(const std::string& request_json) {
  const auto req = parse(request_json);
  const auto op = required_string(req, "op");
  const auto scope = required_string(req, "scope");
  // Hold the lock across persistence and index updates so concurrent calls
  // see a consistent Catalog state and revision.
  std::lock_guard<std::mutex> guard(mutex_);
  JsonDoc result(rapidjson::kObjectType);
  auto& allocator = result.GetAllocator();

  if (op == "capabilities") {
    result.AddMember("enabled", !declarations_.empty(), allocator);
  } else if (op == "validate_resource_update") {
    const auto uri = canonical(required_string(req, "uri"));
    const auto own = declarations_.find(key(scope, uri));
    if (own != declarations_.end() && req.HasMember("node_type") &&
        required_string(req, "node_type") != "dir") {
      throw std::invalid_argument("Cannot change an Item root node type");
    }
    if (req.HasMember("uris")) {
      if (!req["uris"].IsArray()) {
        throw std::invalid_argument("Catalog resource update expects a list of removed URIs");
      }
      for (const auto& value : req["uris"].GetArray()) {
        if (!value.IsString()) throw std::invalid_argument("URI must be a string");
        const auto removed_uri = canonical(
            std::string(value.GetString(), value.GetStringLength()));
        if (removed_uri != uri && declarations_.count(key(scope, removed_uri))) {
          throw std::invalid_argument(
              "Cannot replace a resource root containing independent child Items");
        }
      }
    }
    result.AddMember("valid", true, allocator);
  } else if (op == "declare_item") {
    const auto uri = canonical(required_string(req, "uri"));
    const auto generated_uuid = req.HasMember("item_uuids") ? required_item_uuid(req) : "";
    const bool attrs_supplied = req.HasMember("item_attrs");
    auto attrs = attrs_supplied ? read_item_attrs(req["item_attrs"])
                                : std::vector<std::string>{};
    const auto item_key = key(scope, uri);
    const auto existing_item = declarations_.find(item_key);
    // A retry may supply a fresh UUID. Return the UUID from the first declaration at this URI.
    if (existing_item != declarations_.end()) {
      if (attrs_supplied) {
        require_unchanged_attrs(std::move(attrs), existing_item->second.item_attrs);
      }
    } else if (!generated_uuid.empty()) {
      if (uuid_roots_.count(key(scope, generated_uuid))) {
        throw std::invalid_argument("item_uuid already belongs to another root");
      }
      JsonDoc declaration(rapidjson::kObjectType);
      auto& declaration_allocator = declaration.GetAllocator();
      put_string(declaration, "uri", uri, declaration_allocator);
      JsonValue ids(rapidjson::kArrayType);
      ids.CopyFrom(req["item_uuids"], declaration_allocator);
      declaration.AddMember("item_uuids", ids, declaration_allocator);
      declaration.AddMember("item_attrs", json_strings(attrs, declaration_allocator),
                            declaration_allocator);
      commit(scope, {{item_key, json_stringify(declaration)}});
    }
    const auto found = declarations_.find(item_key);
    if (found != declarations_.end()) {
      const auto& item = found->second;
      put_string(result, "uri", uri, allocator);
      put_string(result, "item_uuid", item.item_uuid, allocator);
      result.AddMember("item_uuids", json_strings(std::array{item.item_uuid}, allocator), allocator);
      result.AddMember("item_attrs", json_strings(item.item_attrs, allocator), allocator);
    }
  } else if (op == "compile_item_filter") {
    if (!req.HasMember("filter")) {
      throw std::invalid_argument("Catalog requires filter");
    }
    auto filter = compile_item_filter(scope, req, allocator);
    result.AddMember("filter", filter, allocator);
  } else if (op == "move_subtree") {
    const auto from_uri = canonical(required_string(req, "from_uri"));
    const auto to_uri = canonical(required_string(req, "to_uri"));
    if (in_tree(to_uri, from_uri) || in_tree(from_uri, to_uri)) {
      throw std::invalid_argument(
          "Catalog move source and target subtrees must not overlap");
    }

    // Save both ends of each move for rollback. A null destination records that the move
    // created that declaration, so restore_move can remove it.
    const auto source_keys = subtree_keys(scope, from_uri);
    Changes changes;
    JsonValue previous(rapidjson::kObjectType);
    for (const auto& source_key : source_keys) {
      const auto& item = declarations_.at(source_key);
      const auto& uri = item.root_uri;
      const auto suffix = uri.substr(from_uri.size());
      const auto moved_uri = to_uri + suffix;
      const auto moved_key = key(scope, moved_uri);
      auto declaration = parse(item.payload);
      previous.AddMember(json_text(uri, allocator), JsonValue(declaration, allocator), allocator);
      const auto existing = declarations_.find(moved_key);
      auto target = existing == declarations_.end()
                        ? JsonValue()
                        : JsonValue(parse(existing->second.payload), allocator);
      previous.AddMember(json_text(moved_uri, allocator), target, allocator);
      put_string(declaration, "uri", moved_uri, declaration.GetAllocator());
      changes[source_key] = std::nullopt;
      changes[moved_key] = json_stringify(declaration);
    }
    if (!source_keys.empty()) {
      commit(scope, changes);
      JsonValue undo(rapidjson::kObjectType);
      put_string(undo, "from_uri", from_uri, allocator);
      put_string(undo, "to_uri", to_uri, allocator);
      undo.AddMember("previous", previous, allocator);
      result.AddMember("undo", undo, allocator);
    }
  } else if (op == "restore_move") {
    if (!req.HasMember("undo") || !req["undo"].IsObject()) {
      throw std::invalid_argument("Catalog restore_move requires undo");
    }
    const auto& undo = req["undo"];
    const auto from_uri = canonical(required_string(undo, "from_uri"));
    const auto to_uri = canonical(required_string(undo, "to_uri"));
    if (in_tree(to_uri, from_uri) || in_tree(from_uri, to_uri)) {
      throw std::invalid_argument(
          "Catalog restore source and target subtrees must not overlap");
    }
    if (!undo.HasMember("previous") || !undo["previous"].IsObject()) {
      throw std::invalid_argument("Catalog restore_move undo is invalid");
    }

    // Validate the entire undo record before committing changes to either subtree.
    Changes changes;
    for (const auto& entry : undo["previous"].GetObject()) {
      const auto uri = canonical(std::string(entry.name.GetString(), entry.name.GetStringLength()));
      if (!in_tree(uri, to_uri) && (entry.value.IsNull() || !in_tree(uri, from_uri))) {
        throw std::invalid_argument("Catalog restore declaration is outside its subtree");
      }
      if (entry.value.IsNull()) {
        changes[key(scope, uri)] = std::nullopt;
      } else {
        if (canonical(required_string(entry.value, "uri")) != uri) {
          throw std::invalid_argument("Catalog restore declaration URI mismatch");
        }
        required_item_uuid(entry.value);
        if (entry.value.HasMember("item_attrs")) read_item_attrs(entry.value["item_attrs"]);
        changes[key(scope, uri)] = json_stringify(entry.value);
      }
    }
    commit(scope, changes);
  } else if (op == "delete_subtree") {
    const auto uri = canonical(required_string(req, "uri"));
    Changes changes;
    for (const auto& record_key : subtree_keys(scope, uri)) changes[record_key] = std::nullopt;
    commit(scope, changes);
  } else {
    throw std::invalid_argument("Unknown Catalog operation: " + op);
  }

  put_string(result, "revision", identity_revision(scope),
             allocator);
  return json_stringify(result);
}

}  // namespace vectordb
