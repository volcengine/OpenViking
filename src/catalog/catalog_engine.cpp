// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
#include "catalog/catalog_engine.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <functional>
#include <limits>
#include <map>
#include <mutex>
#include <set>
#include <stdexcept>
#include <string_view>
#include <unordered_set>
#include <utility>
#include <vector>

#include "common/json_utils.h"
#include "index/index_engine.h"
#include "store/bytes_row.h"
#include "store/kv_store.h"
#include "store/persist_store.h"
#include "store/volatile_store.h"

namespace vectordb {

class CatalogEngine::Impl {
 public:
  explicit Impl(const std::string& path);
  std::string execute(const std::string& request_json);
  std::string aggregate_filter(IndexEngine& index, KVStore& candidates,
                               const BytesRow& row, const std::string& request_json,
                               const std::vector<uint64_t>* labels,
                               const std::vector<float>* scores);
 private:
  struct Candidate {
    std::string label;
    std::string uri;
    double score;
  };
  using CandidateConsumer = std::function<void(uint64_t, const Candidate&)>;
  using CandidateSource = std::function<void(const CandidateConsumer&)>;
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
  using GroupFilter = std::function<bool(const Declaration&, uint64_t)>;

  void group_candidates(const JsonValue& request, const std::string& scope,
                        const GroupFilter& filter, JsonDoc& result,
                        const CandidateSource& source) const;

  std::shared_ptr<KVStore> store_;
  std::map<std::string, Declaration> declarations_;
  std::map<std::string, std::string> uuid_roots_;
  std::map<std::string, std::set<std::string>> attribute_roots_;
  std::mutex mutex_;
  std::map<std::string, uint64_t> scope_revisions_;
  bool enabled_ = false;

  const Declaration* resolve_item(const std::string& scope,
                                  const std::string& uri) const;
  std::vector<const Declaration*> resolve_items(const std::string& scope,
                                                 const std::string& uri) const;
  std::vector<std::string> subtree_keys(const std::string& scope,
                                        const std::string& uri) const;
  std::string identity_revision(const std::string& scope) const;
  void unindex_declaration(const std::string& record_key);
  void load_record(const std::string& record_key, const std::string& payload);
  std::unordered_set<const Declaration*> matching_attribute_roots(
      const std::string& scope, const JsonValue& filter) const;
  JsonValue compile_filter(const std::string& scope, const JsonValue& filter,
                           JsonAllocator& allocator) const;
  JsonValue compile_item_filter(const std::string& scope, const JsonValue& filter,
                                JsonAllocator& allocator) const;
  GroupFilter compile_group_filter(IndexEngine& index, const std::string& scope,
                                   const JsonValue& filter, bool prefiltered) const;
  void commit(const std::map<std::string, std::string>& updates,
              const std::vector<std::string>& deletes = {});
};

CatalogEngine::CatalogEngine(const std::string& path)
    : impl_(std::make_unique<Impl>(path)) {}
CatalogEngine::~CatalogEngine() = default;
std::string CatalogEngine::execute(const std::string& request_json) {
  return impl_->execute(request_json);
}

std::string CatalogEngine::aggregate_filter(IndexEngine& index, KVStore& candidates,
                                            const BytesRow& row, const std::string& request_json,
                                            const std::vector<uint64_t>* labels,
                                            const std::vector<float>* scores) {
  return impl_->aggregate_filter(index, candidates, row, request_json, labels, scores);
}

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

std::string encode(const JsonValue& value) {
  rapidjson::StringBuffer buffer;
  rapidjson::Writer<rapidjson::StringBuffer> writer(buffer);
  value.Accept(writer);
  return std::string(buffer.GetString(), buffer.GetSize());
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

CatalogEngine::Impl::Impl(const std::string& path) {
  store_ = path.empty() ? std::shared_ptr<KVStore>(new VolatileStore())
                        : std::shared_ptr<KVStore>(new PersistStore(path));
  for (const auto& entry :
       store_->seek_range("", std::string(1, static_cast<char>(0xff)))) {
    load_record(entry.first, entry.second);
  }
}

void CatalogEngine::Impl::commit(
    const std::map<std::string, std::string>& updates,
    const std::vector<std::string>& deletes) {
  std::vector<StorageOp> operations;
  operations.reserve(updates.size() + deletes.size());
  for (const auto& entry : updates) {
    operations.push_back({StorageOp::PUT_OP, entry.first, entry.second});
  }
  for (const auto& record_key : deletes) {
    if (updates.count(record_key) == 0) {
      operations.push_back({StorageOp::DELETE_OP, record_key, ""});
    }
  }
  if (store_->exec_op(operations) != 0) {
    throw std::runtime_error("Catalog transaction failed");
  }
  for (const auto& record_key : deletes) unindex_declaration(record_key);
  for (const auto& entry : updates) unindex_declaration(entry.first);
  for (const auto& entry : updates) load_record(entry.first, entry.second);
}

void CatalogEngine::Impl::unindex_declaration(const std::string& record_key) {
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

void CatalogEngine::Impl::load_record(const std::string& record_key,
                                      const std::string& payload) {
  const auto record = parse(payload);
  if (record_key == "@catalog") {
    enabled_ = true;
    return;
  }
  if (!record.HasMember("item_uuids")) return;
  const auto separator = record_key.find('\0');
  if (separator == std::string::npos || record_key[separator + 1] != '/') return;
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

std::vector<std::string> CatalogEngine::Impl::subtree_keys(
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

std::string CatalogEngine::Impl::identity_revision(const std::string& scope) const {
  const auto found = scope_revisions_.find(scope);
  return std::to_string(found == scope_revisions_.end() ? 0 : found->second);
}

std::vector<const CatalogEngine::Impl::Declaration*> CatalogEngine::Impl::resolve_items(
    const std::string& scope, const std::string& uri) const {
  std::vector<const Declaration*> items;
  for (auto item = resolve_item(scope, uri); item;
       item = resolve_item(scope, parent(item->root_uri))) {
    items.push_back(item);
  }
  return items;
}

const CatalogEngine::Impl::Declaration* CatalogEngine::Impl::resolve_item(
    const std::string& scope, const std::string& uri) const {
  for (std::string current = uri; !current.empty(); current = parent(current)) {
    const auto found = declarations_.find(key(scope, current));
    if (found != declarations_.end()) return &found->second;
  }
  return nullptr;
}

JsonValue CatalogEngine::Impl::compile_filter(const std::string& scope,
                                               const JsonValue& filter,
                                               JsonAllocator& allocator) const {
  if (!filter.IsObject()) {
    throw std::invalid_argument("Catalog filter must be an object");
  }
  JsonValue out(filter, allocator);
  if (filter.HasMember("filter")) {
    out["filter"] = compile_filter(scope, filter["filter"], allocator);
    return out;
  }
  const auto op = string_member(filter, "op");
  if (op == "and" || op == "or") {
    if (!filter.HasMember("conds") || !filter["conds"].IsArray()) {
      throw std::invalid_argument("Catalog logical filter requires conds");
    }
    for (rapidjson::SizeType i = 0; i < filter["conds"].Size(); ++i) {
      out["conds"][i] = compile_filter(scope, filter["conds"][i], allocator);
    }
    return out;
  }
  if (string_member(filter, "field") != "item_attrs") return out;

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
  return paths.Empty() ? impossible_filter(allocator)
                       : path_filter(std::move(paths), allocator);
}

std::unordered_set<const CatalogEngine::Impl::Declaration*>
CatalogEngine::Impl::matching_attribute_roots(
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

JsonValue CatalogEngine::Impl::compile_item_filter(
    const std::string& scope, const JsonValue& filter,
    JsonAllocator& allocator) const {
  auto compiled = compile_filter(scope, filter, allocator);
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

CatalogEngine::Impl::GroupFilter CatalogEngine::Impl::compile_group_filter(
    IndexEngine& index, const std::string& scope, const JsonValue& filter,
    bool prefiltered) const {
  if (filter.IsObject() && filter.HasMember("filter")) {
    return compile_group_filter(index, scope, filter["filter"], prefiltered);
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
    std::unordered_set<uint64_t> matches;
    index.visit_filtered_labels(encode(dsl), [&](uint64_t label) { matches.insert(label); });
    return [matches = std::move(matches)](const Declaration&, uint64_t label) {
      return matches.count(label) != 0;
    };
  }

  const auto op = string_member(filter, "op");
  if (op == "and" || op == "or") {
    const bool conjunction = op == "and";
    std::vector<GroupFilter> children;
    for (const auto& child : filter["conds"].GetArray()) {
      auto predicate = compile_group_filter(index, scope, child, prefiltered && conjunction);
      if (predicate) children.push_back(std::move(predicate));
    }
    return [children = std::move(children), conjunction](const Declaration& item, uint64_t label) {
      const auto matches = [&](const GroupFilter& child) { return child(item, label); };
      return conjunction ? std::all_of(children.begin(), children.end(), matches)
                         : std::any_of(children.begin(), children.end(), matches);
    };
  }

  auto matches = matching_attribute_roots(scope, filter);
  return [matches = std::move(matches), required = op == "must"](
             const Declaration& item, uint64_t) {
    return (matches.count(&item) != 0) == required;
  };
}

void CatalogEngine::Impl::group_candidates(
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
    std::string uuid;
    double score;
    uint64_t count;
    std::vector<Candidate> members;
  };
  const auto better_member = [](const Candidate& left, const Candidate& right) {
    if (left.score != right.score) return left.score > right.score;
    return left.label < right.label;
  };
  std::map<std::string, Group> grouped;
  source([&](uint64_t label, const Candidate& candidate) {
    for (const auto* item : resolve_items(scope, candidate.uri)) {
      if (filter && !filter(*item, label)) continue;
      const auto entry = grouped.emplace(
          item->item_uuid,
          Group{item->item_uuid,
                aggregation == "max" ? -std::numeric_limits<double>::infinity()
                                     : 0.0,
                0,
                {}});
      auto& group = entry.first->second;
      group.score = aggregation == "max" ? std::max(group.score, candidate.score)
                                         : group.score + candidate.score;
      ++group.count;
      // Keep only the best evidence, while scoring/counting every member.
      // A heap with this comparator puts the worst retained member first.
      if (group.members.size() < max_members) {
        group.members.push_back(candidate);
        std::push_heap(group.members.begin(), group.members.end(), better_member);
      } else if (better_member(candidate, group.members.front())) {
        std::pop_heap(group.members.begin(), group.members.end(), better_member);
        group.members.back() = candidate;
        std::push_heap(group.members.begin(), group.members.end(), better_member);
      }
    }
  });
  // Apply the threshold after all members have contributed to the Item score.
  std::vector<Group> groups;
  for (auto& pair : grouped) {
    auto& group = pair.second;
    if (!has_threshold || group.score >= threshold) {
      std::sort(group.members.begin(), group.members.end(), better_member);
      groups.push_back(std::move(group));
    }
  }
  // Break ties by UUID so filter-only Items with zero scores have stable order.
  std::sort(groups.begin(), groups.end(),
            [](const Group& left, const Group& right) {
              if (left.score != right.score) return left.score > right.score;
              return left.uuid < right.uuid;
            });
  if (groups.size() > static_cast<size_t>(max_groups)) groups.resize(max_groups);

  JsonValue output_groups(rapidjson::kArrayType);
  for (const auto& group : groups) {
    JsonValue output(rapidjson::kObjectType);
    put_string(output, "entity_id", group.uuid, allocator);
    output.AddMember("entity_score", group.score, allocator);
    const auto& item = declarations_.at(uuid_roots_.at(key(scope, group.uuid)));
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
}

std::optional<CatalogEngine::Impl::Candidate> CatalogEngine::Impl::project_candidate(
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

std::string CatalogEngine::Impl::aggregate_filter(
    IndexEngine& index, KVStore& candidates, const BytesRow& row,
    const std::string& request_json, const std::vector<uint64_t>* labels,
    const std::vector<float>* scores) {
  const auto req = parse(request_json);
  const auto scope = required_string(req, "scope");
  const auto table = required_string(req, "candidate_table");
  const auto primary_key = required_string(req, "primary_key");
  std::unique_lock<std::mutex> guard(mutex_);
  const auto revision = identity_revision(scope);
  JsonDoc result(rapidjson::kObjectType);
  auto& allocator = result.GetAllocator();
  const auto group_filter = req.HasMember("filter")
                                ? compile_group_filter(index, scope, req["filter"], true)
                                : GroupFilter{};
  group_candidates(req, scope, group_filter, result, [&](const CandidateConsumer& consume) {
    std::vector<std::string> keys;
    keys.reserve(kItemCandidateBatchSize);
    std::vector<uint64_t> batch_labels;
    batch_labels.reserve(kItemCandidateBatchSize);
    size_t batch_offset = 0;
    const auto flush = [&]() {
      if (keys.empty()) return;
      // Recalled vector labels have a Catalog revision checked by the caller.
      if (labels) guard.unlock();
      const auto records = candidates.get_data(keys);
      if (labels) {
        guard.lock();
        if (identity_revision(scope) != revision) {
          throw std::runtime_error("Catalog changed during Item aggregation");
        }
      }
      if (records.size() != keys.size()) {
        throw std::runtime_error("Incomplete Item candidate batch");
      }
      for (size_t i = 0; i < records.size(); ++i) {
        const auto& record = records[i];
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
        const auto score = labels ? (*scores)[batch_offset + i] : 0.0;
        if (auto candidate = project_candidate(fields, primary_key, score)) {
          consume(batch_labels[i], *candidate);
        }
      }
      batch_offset += keys.size();
      keys.clear();
      batch_labels.clear();
    };
    const auto add = [&](uint64_t label) {
      keys.push_back(table + std::to_string(label));
      batch_labels.push_back(label);
      if (keys.size() == kItemCandidateBatchSize) flush();
    };
    if (labels) {
      if (!scores || labels->size() != scores->size()) {
        throw std::invalid_argument("Item candidate labels and scores differ in size");
      }
      for (const auto label : *labels) add(label);
    } else {
      if (!req.HasMember("filter")) throw std::invalid_argument("Catalog requires filter");
      JsonDoc dsl(rapidjson::kObjectType);
      auto filter = compile_item_filter(scope, req["filter"], dsl.GetAllocator());
      if (!filter.HasMember("filter")) {
        dsl.AddMember("filter", filter, dsl.GetAllocator());
      }
      // Snapshot labels under the index lock, then read Store outside it.
      std::vector<uint64_t> filtered_labels;
      index.visit_filtered_labels(
          encode(dsl.ObjectEmpty() ? filter : dsl),
          [&](uint64_t label) { filtered_labels.push_back(label); });
      for (const auto label : filtered_labels) add(label);
    }
    flush();
  });
  put_string(result, "revision", revision, allocator);
  return encode(result);
}

std::string CatalogEngine::Impl::execute(const std::string& request_json) {
  const auto req = parse(request_json);
  const auto op = required_string(req, "op");
  const auto scope = required_string(req, "scope");
  // Hold the lock across persistence and index updates so concurrent calls
  // see a consistent Catalog state and revision.
  std::lock_guard<std::mutex> guard(mutex_);
  JsonDoc result(rapidjson::kObjectType);
  auto& allocator = result.GetAllocator();

  if (op == "capabilities") {
    result.AddMember("enabled", enabled_, allocator);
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
      JsonValue encoded_attrs(rapidjson::kArrayType);
      if (attrs_supplied) encoded_attrs.CopyFrom(req["item_attrs"], declaration_allocator);
      declaration.AddMember("item_attrs", encoded_attrs, declaration_allocator);
      commit({{"@catalog", "{}"}, {item_key, encode(declaration)}});
      ++scope_revisions_[scope];
    }
    const auto found = declarations_.find(item_key);
    if (found != declarations_.end()) {
      const auto& item = found->second;
      put_string(result, "uri", uri, allocator);
      put_string(result, "item_uuid", item.item_uuid, allocator);
      result.AddMember("item_uuids", json_strings(std::array{item.item_uuid}, allocator), allocator);
      result.AddMember("item_attrs", json_strings(item.item_attrs, allocator), allocator);
    }
  } else if (op == "resolve") {
    if (!req.HasMember("uris") || !req["uris"].IsArray()) {
      throw std::invalid_argument("Catalog resolve requires uris");
    }
    JsonValue data(rapidjson::kArrayType);
    for (const auto& value : req["uris"].GetArray()) {
      if (!value.IsString()) throw std::invalid_argument("URI must be a string");
      const auto uri = canonical(
          std::string(value.GetString(), value.GetStringLength()));
      const auto items = resolve_items(scope, uri);
      JsonValue row(rapidjson::kObjectType);
      put_string(row, "uri", uri, allocator);
      if (!items.empty()) {
        const auto* item = items.front();
        put_string(row, "item_uuid", item->item_uuid, allocator);
        put_string(row, "item_root_uri", item->root_uri, allocator);
      }
      JsonValue ids(rapidjson::kArrayType);
      for (const auto* effective : items) {
        ids.PushBack(JsonValue(effective->item_uuid.c_str(), allocator), allocator);
      }
      row.AddMember("item_uuids", ids, allocator);
      data.PushBack(row, allocator);
    }
    result.AddMember("data", data, allocator);
  } else if (op == "compile_item_filter") {
    if (!req.HasMember("filter")) {
      throw std::invalid_argument("Catalog requires filter");
    }
    auto filter = compile_item_filter(scope, req["filter"], allocator);
    result.AddMember("filter", filter, allocator);
  } else if (op == "move_subtree") {
    const auto from_uri = canonical(required_string(req, "from_uri"));
    const auto to_uri = canonical(required_string(req, "to_uri"));
    if (in_tree(to_uri, from_uri) || in_tree(from_uri, to_uri)) {
      throw std::invalid_argument(
          "Catalog move source and target subtrees must not overlap");
    }

    // Snapshot changed Item declarations for rollback if the transfer fails.
    const auto source_keys = subtree_keys(scope, from_uri);
    std::map<std::string, std::string> updates;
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
      updates[moved_key] = encode(declaration);
    }
    if (!source_keys.empty()) {
      commit(updates, source_keys);
      ++scope_revisions_[scope];
      JsonValue undo(rapidjson::kObjectType);
      put_string(undo, "from_uri", from_uri, allocator);
      put_string(undo, "to_uri", to_uri, allocator);
      undo.AddMember("previous", previous, allocator);
      result.AddMember("undo", undo, allocator);
    }
    result.AddMember("moved_nodes", static_cast<uint64_t>(source_keys.size()), allocator);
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

    std::map<std::string, std::string> updates;
    std::vector<std::string> deletes;
    for (const auto& entry : undo["previous"].GetObject()) {
      const auto uri = canonical(std::string(entry.name.GetString(), entry.name.GetStringLength()));
      if (!in_tree(uri, to_uri) && (entry.value.IsNull() || !in_tree(uri, from_uri))) {
        throw std::invalid_argument("Catalog restore declaration is outside its subtree");
      }
      if (entry.value.IsNull()) {
        deletes.push_back(key(scope, uri));
      } else {
        if (canonical(required_string(entry.value, "uri")) != uri) {
          throw std::invalid_argument("Catalog restore declaration URI mismatch");
        }
        required_item_uuid(entry.value);
        if (entry.value.HasMember("item_attrs")) read_item_attrs(entry.value["item_attrs"]);
        updates[key(scope, uri)] = encode(entry.value);
      }
    }
    if (!updates.empty() || !deletes.empty()) {
      commit(updates, deletes);
      ++scope_revisions_[scope];
    }
    result.AddMember("restored_nodes", static_cast<uint64_t>(updates.size()),
                     allocator);
  } else if (op == "delete_subtree") {
    const auto uri = canonical(required_string(req, "uri"));
    const auto keys = subtree_keys(scope, uri);
    if (!keys.empty()) {
      commit({}, keys);
      ++scope_revisions_[scope];
    }
  } else {
    throw std::invalid_argument("Unknown Catalog operation: " + op);
  }

  put_string(result, "revision", identity_revision(scope),
             allocator);
  return encode(result);
}

}  // namespace vectordb
