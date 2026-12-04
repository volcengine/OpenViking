// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
#include "index/item_catalog.h"

#include <algorithm>
#include <mutex>
#include <stdexcept>

#include "common/json_utils.h"
#include "store/kv_store.h"

namespace vectordb {
namespace {

const std::string kPrefix = "catalog/item/v1/";
const std::string kMovePrefix = "catalog/move/v1/";

JsonDoc parse(const std::string& text) {
  JsonDoc doc;
  doc.Parse(text.data(), text.size());
  if (doc.HasParseError() || !doc.IsObject()) {
    throw std::invalid_argument("Item Catalog needs a JSON object");
  }
  return doc;
}

std::string required_string(const JsonValue& value, const char* name) {
  if (!value.IsObject() || !value.HasMember(name) || !value[name].IsString()) {
    throw std::invalid_argument(std::string("Item Catalog requires ") + name);
  }
  const auto& field = value[name];
  std::string text(field.GetString(), field.GetStringLength());
  if (text.empty() || text.find('\0') != std::string::npos) {
    throw std::invalid_argument(std::string("Invalid Item Catalog ") + name);
  }
  return text;
}

std::string canonical_uri(std::string_view uri) {
  uri = item_path(uri);
  if (uri.empty() || uri.front() != '/' || uri.find('\0') != std::string_view::npos) {
    throw std::invalid_argument("Item Catalog requires an absolute URI");
  }
  size_t start = 1;
  while (start < uri.size()) {
    const auto slash = uri.find('/', start);
    const auto part = uri.substr(start, slash - start);
    if (part.empty() || part == "." || part == "..") {
      throw std::invalid_argument("Item Catalog requires a canonical URI");
    }
    if (slash == std::string_view::npos) break;
    start = slash + 1;
  }
  return std::string(uri);
}

bool within(std::string_view uri, std::string_view root) {
  return root == "/" || uri == root ||
         (uri.size() > root.size() && uri[root.size()] == '/' &&
          uri.compare(0, root.size(), root) == 0);
}

template <class Visitor>
void visit_subtree(const ItemRoots& roots, const std::string& uri, Visitor&& visit) {
  if (const auto own = roots.find(uri); own != roots.end()) visit(*own);
  const auto prefix = uri == "/" ? uri : uri + '/';
  for (auto it = roots.lower_bound(prefix); it != roots.end() &&
       it->first.compare(0, prefix.size(), prefix) == 0; ++it) {
    if (it->first != uri) visit(*it);
  }
}

std::string record_key(const std::string& account, const std::string& uri) {
  return kPrefix + account + '\0' + uri;
}

JsonValue text(std::string_view value, JsonAllocator& alloc) {
  return JsonValue(value.data(), value.size(), alloc);
}

std::vector<std::string> read_attrs(const JsonValue& value) {
  if (!value.IsArray()) throw std::invalid_argument("item_attrs must be a string list");
  std::vector<std::string> attrs;
  for (const auto& attr : value.GetArray()) {
    if (!attr.IsString()) throw std::invalid_argument("item_attrs must contain strings");
    std::string entry(attr.GetString(), attr.GetStringLength());
    const auto separator = entry.find('=');
    if (separator == std::string::npos || separator == 0 ||
        entry.find('\0') != std::string::npos) {
      throw std::invalid_argument("item_attrs entries must use key=value");
    }
    attrs.push_back(std::move(entry));
  }
  std::sort(attrs.begin(), attrs.end());
  for (size_t i = 1; i < attrs.size(); ++i) {
    const auto key = std::string_view(attrs[i]).substr(0, attrs[i].find('='));
    const auto previous = std::string_view(attrs[i - 1]).substr(0, attrs[i - 1].find('='));
    if (key == previous) throw std::invalid_argument("item_attrs keys must be unique");
  }
  return attrs;
}

JsonValue declaration_json(const ItemDeclaration& item, JsonAllocator& alloc) {
  JsonValue doc(rapidjson::kObjectType);
  doc.AddMember("item_uuid", text(item.uuid, alloc), alloc);
  JsonValue attrs(rapidjson::kArrayType);
  for (const auto& attr : item.attrs) attrs.PushBack(text(attr, alloc), alloc);
  doc.AddMember("item_attrs", std::move(attrs), alloc);
  return doc;
}

ItemDeclaration read_declaration(const JsonValue& value) {
  if (!value.IsObject() || !value.HasMember("item_attrs")) {
    throw std::invalid_argument("Invalid Item Catalog declaration");
  }
  return {required_string(value, "item_uuid"), read_attrs(value["item_attrs"])};
}

std::optional<std::string> proposed_uuid(const JsonValue& request) {
  if (!request.HasMember("item_uuids")) return std::nullopt;
  const auto& ids = request["item_uuids"];
  if (!ids.IsArray() || ids.Size() != 1 || !ids[0].IsString()) {
    throw std::invalid_argument("An Item root requires one UUID");
  }
  std::string uuid(ids[0].GetString(), ids[0].GetStringLength());
  if (uuid.empty() || uuid.find('\0') != std::string::npos) {
    throw std::invalid_argument("Invalid Item UUID");
  }
  return uuid;
}

}  // namespace

std::string_view item_path(std::string_view uri) {
  if (uri.compare(0, 10, "/viking://") == 0) uri.remove_prefix(9);
  else if (uri.compare(0, 9, "viking://") == 0) uri.remove_prefix(8);
  while (uri.size() > 1 && uri.back() == '/') uri.remove_suffix(1);
  return uri;
}

ItemCatalog::ItemCatalog(KVStore& store) : store_(store) {
  auto end = kPrefix;
  ++end.back();
  auto cursor = kPrefix;
  bool exclusive = false;
  for (;;) {
    const auto page = store_.seek_range_page(cursor, end, 512, 1024 * 1024, exclusive);
    if (page.empty()) break;
    for (const auto& [key, encoded] : page) {
      const auto separator = key.find('\0', kPrefix.size());
      if (separator == std::string::npos || separator == kPrefix.size()) {
        throw std::runtime_error("Invalid Item Catalog key");
      }
      auto& account = accounts_[key.substr(kPrefix.size(), separator - kPrefix.size())];
      auto uri = canonical_uri(std::string_view(key).substr(separator + 1));
      auto item = read_declaration(parse(encoded));
      if (!account.uuids.emplace(item.uuid, uri).second ||
          !account.roots.emplace(uri, std::move(item)).second) {
        throw std::runtime_error("Duplicate Item Catalog declaration");
      }
    }
    cursor = page.back().first;
    exclusive = true;
  }
}

ItemCatalog::ReadView ItemCatalog::read(const std::string& account) const {
  std::shared_lock lock(mutex_);
  static const ItemRoots empty;
  const auto found = accounts_.find(account);
  return {std::move(lock), found == accounts_.end() ? empty : found->second.roots};
}

void ItemCatalog::commit(const std::string& account, Account& declarations,
                         const Changes& changes, std::vector<StorageOp> operations) {
  if (changes.empty() && operations.empty()) return;
  operations.reserve(operations.size() + changes.size());
  std::unordered_map<std::string_view, std::string_view> pending_uuids;
  for (const auto& [uri, item] : changes) {
    if (item) {
      const auto old = declarations.uuids.find(item->uuid);
      if ((old != declarations.uuids.end() && old->second != uri &&
           changes.count(old->second) == 0) ||
          !pending_uuids.emplace(item->uuid, uri).second) {
        throw std::invalid_argument("Item UUID already belongs to another root");
      }
      JsonDoc doc;
      auto value = declaration_json(*item, doc.GetAllocator());
      operations.push_back({StorageOp::PUT_OP, record_key(account, uri), json_stringify(value)});
    } else {
      operations.push_back({StorageOp::DELETE_OP, record_key(account, uri), {}});
    }
  }
  if (store_.exec_op(operations) != 0) {
    throw std::runtime_error("Item Catalog write failed");
  }

  for (const auto& [uri, _] : changes) {
    const auto old = declarations.roots.find(uri);
    if (old != declarations.roots.end()) {
      declarations.uuids.erase(old->second.uuid);
      declarations.roots.erase(old);
    }
  }
  for (const auto& [uri, item] : changes) {
    if (item) {
      declarations.uuids.emplace(item->uuid, uri);
      declarations.roots.emplace(uri, *item);
    }
  }
}

std::string ItemCatalog::execute(const std::string& request_json,
                                 std::vector<StorageOp> vector_ops) {
  const auto request = parse(request_json);
  const auto op = required_string(request, "op");
  if (!vector_ops.empty() && op != "move_subtree") {
    throw std::invalid_argument("Only Item moves can include vector writes");
  }
  const auto scope = required_string(request, "scope");
  std::unique_lock lock(mutex_);
  auto& account = accounts_[scope];
  JsonDoc result(rapidjson::kObjectType);
  auto& alloc = result.GetAllocator();

  if (op == "declare_item") {
    const auto uri = canonical_uri(required_string(request, "uri"));
    if (uri == "/" || within(uri, "/system")) {
      throw std::invalid_argument("Item declarations require an indexable directory");
    }
    const auto uuid = proposed_uuid(request);
    const auto attrs = request.HasMember("item_attrs")
                           ? std::optional(read_attrs(request["item_attrs"]))
                           : std::nullopt;
    auto own = account.roots.find(uri);
    if (own == account.roots.end() && uuid) {
      commit(scope, account, {{uri, ItemDeclaration{*uuid, attrs.value_or(
                                                        std::vector<std::string>{})}}});
      own = account.roots.find(uri);
    }
    if (own != account.roots.end()) {
      if (attrs && *attrs != own->second.attrs) {
        throw std::invalid_argument("item_attrs cannot change after an Item is declared");
      }
      result.CopyFrom(declaration_json(own->second, alloc), alloc);
      result.AddMember("uri", text(uri, alloc), alloc);
    }
  } else if (op == "validate_resource_update") {
    const auto uri = canonical_uri(required_string(request, "uri"));
    if (account.roots.count(uri) && request.HasMember("node_type") &&
        required_string(request, "node_type") != "dir") {
      throw std::invalid_argument("Cannot change an Item root node type");
    }
    if (request.HasMember("uris")) {
      if (!request["uris"].IsArray()) {
        throw std::invalid_argument("Catalog resource update requires directory URIs");
      }
      for (const auto& entry : request["uris"].GetArray()) {
        if (!entry.IsString()) throw std::invalid_argument("Item URI must be a string");
        const auto removed = canonical_uri(
            std::string_view(entry.GetString(), entry.GetStringLength()));
        visit_subtree(account.roots, removed, [&](const auto& child) {
          if (child.first != uri) {
            throw std::invalid_argument(
                "Cannot replace a resource root containing independent child Items");
          }
        });
      }
    }
    result.AddMember("valid", true, alloc);
  } else if (op == "delete_subtree") {
    const auto uri = canonical_uri(required_string(request, "uri"));
    Changes changes;
    visit_subtree(account.roots, uri, [&](const auto& entry) {
      changes.emplace(entry.first, std::nullopt);
    });
    // An explicit recursive removal also abandons cleanup of moves below it.
    const auto key = kMovePrefix + scope + '\0' + uri;
    const auto prefix = uri == "/" ? key : key + '/';
    auto end = prefix;
    ++end.back();
    std::vector<StorageOp> cleanup;
    if (!store_.seek_range_page(key, key + '\0', 1, 1, false).empty()) {
      cleanup.push_back({StorageOp::DELETE_OP, key, {}});
    }
    for (const auto& entry : store_.seek_range(prefix, end)) {
      cleanup.push_back({StorageOp::DELETE_OP, entry.first, {}});
    }
    commit(scope, account, changes, std::move(cleanup));
  } else if (op == "validate_move" || op == "move_subtree" ||
             op == "pending_move" || op == "finish_move") {
    const auto source = canonical_uri(required_string(request, "from_uri"));
    const auto target = canonical_uri(required_string(request, "to_uri"));
    if (within(source, target) || within(target, source) || within(target, "/system")) {
      throw std::invalid_argument("Item move requires non-overlapping indexable subtrees");
    }
    const auto key = kMovePrefix + scope + '\0' + source;
    // This exact-key range propagates read errors. Treating one as a missing
    // receipt would allow a cleanup retry to overwrite the destination.
    const auto saved = store_.seek_range_page(key, key + '\0', 1, 1, false);
    if (!saved.empty()) {
      const auto receipt = parse(saved.front().second);
      if (required_string(receipt, "to_uri") != target || op == "move_subtree") {
        throw std::invalid_argument("Item move source is pending cleanup");
      }
      if (op == "finish_move") {
        if (required_string(request, "operation_id") != required_string(receipt, "operation_id")) {
          throw std::invalid_argument("Item move cleanup belongs to a different operation");
        }
        commit(scope, account, {}, {{StorageOp::DELETE_OP, key, {}}});
      } else {
        visit_subtree(account.roots, source, [](const auto&) {
          throw std::invalid_argument("Item move source has new declarations");
        });
        result.AddMember("pending_cleanup", JsonValue(receipt, alloc), alloc);
      }
      return json_stringify(result);
    }
    if (op == "finish_move" || op == "pending_move") return json_stringify(result);

    Changes changes;
    bool has_items = false;
    visit_subtree(account.roots, source, [&](const auto& entry) {
      has_items = true;
      const auto moved = target + entry.first.substr(source.size());
      if (account.roots.count(moved)) {
        throw std::invalid_argument("Item move target already has a declaration");
      }
      if (op == "validate_move") return;
      changes.emplace(entry.first, std::nullopt);
      changes.emplace(moved, entry.second);
    });
    if (op == "validate_move") {
      result.AddMember("has_items", has_items, alloc);
    }
    if (op == "move_subtree" && request.HasMember("operation_id")) {
      JsonDoc receipt(rapidjson::kObjectType);
      auto& a = receipt.GetAllocator();
      const auto id = required_string(request, "operation_id");
      if (!request.HasMember("source_entries") || !request["source_entries"].IsObject()) {
        throw std::invalid_argument("Item move cleanup requires source entries");
      }
      receipt.AddMember("operation_id", text(id, a), a);
      receipt.AddMember("to_uri", text(target, a), a);
      receipt.AddMember("source_entries", JsonValue(request["source_entries"], a), a);
      vector_ops.push_back({StorageOp::PUT_OP, key, json_stringify(receipt)});
    }
    if (!has_items && !vector_ops.empty()) {
      throw std::invalid_argument("Item move source has no declaration");
    }
    commit(scope, account, changes, std::move(vector_ops));
  } else {
    throw std::invalid_argument("Unknown Item Catalog operation: " + op);
  }
  return json_stringify(result);
}

}  // namespace vectordb
