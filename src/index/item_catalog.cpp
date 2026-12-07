// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
#include "index/item_catalog.h"

#include <algorithm>
#include <mutex>
#include <stdexcept>
#include <unordered_set>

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

std::vector<std::string> move_scopes(const JsonValue& request, const std::string& uri,
                                     const char* alias_field) {
  std::vector<std::string> scopes{uri};
  if (!request.HasMember(alias_field)) return scopes;
  const auto& aliases = request[alias_field];
  if (!aliases.IsArray()) throw std::invalid_argument("Item move aliases must be an array");
  for (const auto& alias : aliases.GetArray()) {
    if (!alias.IsString()) throw std::invalid_argument("Item move alias must be a URI");
    auto spelling = canonical_uri(std::string_view(alias.GetString(), alias.GetStringLength()));
    if (std::find(scopes.begin(), scopes.end(), spelling) == scopes.end()) {
      scopes.push_back(std::move(spelling));
    }
  }
  return scopes;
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

bool has_item_subtree(const ItemRoots& roots, const std::string& uri) {
  if (roots.count(uri)) return true;
  const auto prefix = uri == "/" ? uri : uri + '/';
  const auto descendant = roots.lower_bound(prefix);
  return descendant != roots.end() &&
         descendant->first.compare(0, prefix.size(), prefix) == 0;
}

bool intersects_item(const ItemRoots& roots, const std::string& uri) {
  if (has_item_subtree(roots, uri)) return true;
  auto ancestor = uri;
  for (;;) {
    const auto slash = ancestor.rfind('/');
    if (slash == 0) break;
    ancestor.resize(slash);
    if (roots.count(ancestor)) return true;
  }
  return false;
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
  } else if (op == "list_item_roots") {
    const auto uri = canonical_uri(required_string(request, "uri"));
    JsonValue items(rapidjson::kArrayType);
    visit_subtree(account.roots, uri, [&](const auto& entry) {
      auto item = declaration_json(entry.second, alloc);
      item.AddMember("uri", text(entry.first, alloc), alloc);
      items.PushBack(std::move(item), alloc);
    });
    result.AddMember("items", std::move(items), alloc);
  } else if (op == "restore_item_roots") {
    if (!request.HasMember("items") || !request["items"].IsArray()) {
      throw std::invalid_argument("Item restore requires an array of declarations");
    }
    Changes changes;
    std::unordered_set<std::string> seen;
    std::unordered_set<std::string> uuids;
    for (const auto& value : request["items"].GetArray()) {
      const auto uri = canonical_uri(required_string(value, "uri"));
      if (uri == "/" || within(uri, "/system")) {
        throw std::invalid_argument("Item restore requires an indexable directory");
      }
      auto item = read_declaration(value);
      if (!seen.insert(uri).second || !uuids.insert(item.uuid).second) {
        throw std::invalid_argument("Duplicate Item URI or UUID in restore");
      }
      const auto own = account.roots.find(uri);
      const auto owner = account.uuids.find(item.uuid);
      if ((own != account.roots.end() &&
           (own->second.uuid != item.uuid || own->second.attrs != item.attrs)) ||
          (owner != account.uuids.end() && owner->second != uri)) {
        result.AddMember("conflict", text(uri, alloc), alloc);
        return json_stringify(result);
      }
      if (own == account.roots.end()) changes.emplace(uri, std::move(item));
    }
    if (!request.HasMember("validate_only") || !request["validate_only"].IsTrue()) {
      commit(scope, account, changes);
    }
    result.AddMember("valid", true, alloc);
  } else if (op == "list_uri_prefix") {
    const auto prefix = canonical_uri(required_string(request, "prefix"));
    JsonValue uris(rapidjson::kArrayType);
    for (auto it = account.roots.lower_bound(prefix); it != account.roots.end() &&
         it->first.compare(0, prefix.size(), prefix) == 0; ++it) {
      uris.PushBack(text(it->first, alloc), alloc);
    }
    // After commit the receipt can be the only reference to the source URI.
    JsonValue move_uris(rapidjson::kArrayType);
    const auto move_scope = kMovePrefix + scope + '\0';
    auto cursor = move_scope + prefix;
    auto end = cursor;
    ++end.back();
    for (bool exclusive = false;; exclusive = true) {
      const auto page = store_.seek_range_page(cursor, end, 64, 1024 * 1024, exclusive);
      if (page.empty()) break;
      for (const auto& entry : page) {
        move_uris.PushBack(text(std::string_view(entry.first).substr(move_scope.size()), alloc),
                           alloc);
      }
      cursor = page.back().first;
    }
    result.AddMember("uris", std::move(uris), alloc);
    result.AddMember("move_uris", std::move(move_uris), alloc);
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
  } else if (op == "has_item_subtree") {
    const auto uri = canonical_uri(required_string(request, "uri"));
    result.AddMember("has_items", has_item_subtree(account.roots, uri), alloc);
  } else if (op == "delete_subtree") {
    const auto uri = canonical_uri(required_string(request, "uri"));
    Changes changes;
    visit_subtree(account.roots, uri, [&](const auto& entry) {
      changes.emplace(entry.first, std::nullopt);
    });
    if (request.HasMember("failed_create") && request["failed_create"].IsTrue()) {
      // A lost acknowledgment can leave the new root in the Store before it
      // reaches the in-memory declarations. Fence that key before removing files.
      changes.try_emplace(uri, std::nullopt);
    }
    commit(scope, account, changes);
  } else if (op == "list_moves") {
    auto end = kMovePrefix;
    ++end.back();
    auto cursor = kMovePrefix;
    bool exclusive = false;
    JsonValue moves(rapidjson::kArrayType);
    for (;;) {
      const auto page = store_.seek_range_page(cursor, end, 64, 1024 * 1024, exclusive);
      if (page.empty()) break;
      for (const auto& [key, payload] : page) {
        const auto separator = key.find('\0', kMovePrefix.size());
        if (separator == std::string::npos) throw std::invalid_argument("Invalid Item move key");
        auto move = JsonValue(parse(payload), alloc);
        move.AddMember("account_id", text(std::string_view(key).substr(
            kMovePrefix.size(), separator - kMovePrefix.size()), alloc), alloc);
        move.AddMember("from_uri", text(std::string_view(key).substr(separator + 1), alloc), alloc);
        moves.PushBack(std::move(move), alloc);
      }
      cursor = page.back().first;
      exclusive = true;
    }
    result.AddMember("moves", std::move(moves), alloc);
  } else if (op == "validate_move" || op == "begin_move" || op == "stage_move" ||
             op == "move_subtree" || op == "pending_move" || op == "abort_move" ||
             op == "finish_move") {
    const auto source = canonical_uri(required_string(request, "from_uri"));
    const auto target = canonical_uri(required_string(request, "to_uri"));
    const auto sources = move_scopes(request, source, "from_uri_aliases");
    const auto targets = move_scopes(request, target, "to_uri_aliases");
    for (const auto& from : sources) {
      if (within(from, "/system") ||
          std::any_of(targets.begin(), targets.end(), [&](const auto& to) {
            return within(from, to) || within(to, from);
          })) {
        throw std::invalid_argument("Item move requires non-overlapping subtrees");
      }
    }
    const auto visit_source = [&](const auto& visit) {
      for (const auto& from : sources) {
        visit_subtree(account.roots, from, [&](const auto& entry) { visit(entry, from); });
      }
    };
    const auto key = kMovePrefix + scope + '\0' + source;
    const auto saved = store_.seek_range_page(key, key + '\0', 1, 1, false);
    auto receipt = saved.empty() ? JsonDoc(rapidjson::kObjectType) : parse(saved.front().second);
    const auto phase = saved.empty() ? std::string() : required_string(receipt, "phase");
    auto save = [&]() {
      commit(scope, account, {}, {{StorageOp::PUT_OP, key, json_stringify(receipt)}});
    };
    if (!saved.empty()) {
      const auto prior_target = required_string(receipt, "to_uri");
      const bool same_target = std::find(targets.begin(), targets.end(), prior_target) != targets.end();
      if (!same_target && (op != "validate_move" || phase != "committed")) {
        throw std::invalid_argument("Item move source belongs to a different destination");
      }
      if (op == "pending_move" || op == "validate_move") {
        if (phase == "committed" && op == "validate_move") {
          bool source_redeclared = false;
          visit_source([&](const auto&, const auto&) { source_redeclared = true; });
          if (source_redeclared && same_target) {
            throw std::invalid_argument("Item move source has new declarations");
          }
          result.AddMember("source_redeclared", source_redeclared, alloc);
        }
        result.AddMember("pending_cleanup", JsonValue(receipt, alloc), alloc);
        return json_stringify(result);
      }
      if (required_string(request, "operation_id") != required_string(receipt, "operation_id")) {
        throw std::invalid_argument("Item move belongs to a different operation");
      }
      if (op == "finish_move") {
        commit(scope, account, {}, {{StorageOp::DELETE_OP, key, {}}});
        return json_stringify(result);
      }
      if (op == "abort_move") {
        if (phase != "committed") {
          // Fence any failed Store write before touching files. If syncing the
          // Store failed, reopen must determine whether the batch is durable.
          save();
          result.AddMember("aborted_move", JsonValue(receipt, alloc), alloc);
        }
        return json_stringify(result);
      }
      if (op == "stage_move" && phase == "staging") {
        for (const char* name : {"files", "directories", "source_entries"}) {
          if (!request.HasMember(name)) throw std::invalid_argument("Incomplete Item move plan");
        }
        if (!request["files"].IsArray() || !request["directories"].IsArray() ||
            !request["source_entries"].IsObject()) {
          throw std::invalid_argument("Invalid Item move plan");
        }
        auto& a = receipt.GetAllocator();
        receipt["phase"].SetString("prepared", a);
        receipt.AddMember("files", JsonValue(request["files"], a), a);
        receipt.AddMember("directories", JsonValue(request["directories"], a), a);
        receipt.AddMember("source_entries", JsonValue(request["source_entries"], a), a);
        save();
        return json_stringify(result);
      }
      if (op != "move_subtree" || phase != "prepared") {
        throw std::invalid_argument("Item move is not ready for this operation");
      }
    } else if (op == "finish_move" || op == "pending_move" || op == "abort_move") {
      return json_stringify(result);
    } else if (op == "stage_move" || (op == "move_subtree" && request.HasMember("operation_id"))) {
      throw std::invalid_argument("Item move is missing its preparation record");
    }

    const auto has_item = [&](const auto& uri) { return intersects_item(account.roots, uri); };
    const bool touches_item = std::any_of(sources.begin(), sources.end(), has_item) ||
                              std::any_of(targets.begin(), targets.end(), has_item);
    if (op == "begin_move") {
      if (!touches_item) throw std::invalid_argument("Move does not affect an Item");
      if (!request.HasMember("is_dir") || !request["is_dir"].IsBool()) {
        throw std::invalid_argument("Item move requires source type");
      }
      auto& a = receipt.GetAllocator();
      receipt.AddMember("operation_id", text(required_string(request, "operation_id"), a), a);
      receipt.AddMember("to_uri", text(target, a), a);
      receipt.AddMember("phase", "staging", a);
      receipt.AddMember("is_dir", request["is_dir"].GetBool(), a);
      if (request.HasMember("owner_id")) {
        receipt.AddMember("owner_id", JsonValue(request["owner_id"], a), a);
      }
      save();
      return json_stringify(result);
    }

    Changes changes;
    std::unordered_set<std::string> moved_roots;
    const bool target_indexed = !within(target, "/system");
    const auto mapping = request.FindMember("item_targets");
    if (mapping != request.MemberEnd() && !mapping->value.IsObject()) {
      throw std::invalid_argument("Item move targets must be a mapping");
    }
    JsonValue source_items(rapidjson::kArrayType);
    visit_source([&](const auto& entry, const auto& base) {
      const auto relative = entry.first.substr(base.size());
      auto moved = target + relative;
      if (mapping != request.MemberEnd() && mapping->value.HasMember(entry.first.c_str())) {
        moved = canonical_uri(required_string(mapping->value, entry.first.c_str()));
        if (std::none_of(targets.begin(), targets.end(), [&](const auto& to) {
              return within(moved, to);
            })) {
          throw std::invalid_argument("Item move target is outside the destination subtree");
        }
      }
      if (target_indexed &&
          (((sources.size() > 1 || mapping != request.MemberEnd()) &&
            !moved_roots.insert(moved).second) || account.roots.count(moved) ||
           std::any_of(targets.begin(), targets.end(), [&](const auto& to) {
             return account.roots.count(to + relative) != 0;
           }))) {
        throw std::invalid_argument("Item move target already has a declaration");
      }
      if (op == "validate_move") {
        source_items.PushBack(text(entry.first, alloc), alloc);
        return;
      }
      changes.emplace(entry.first, std::nullopt);
      if (target_indexed) changes.emplace(moved, entry.second);
    });
    if (op == "validate_move") {
      result.AddMember("has_items", touches_item, alloc);
      result.AddMember("source_items", std::move(source_items), alloc);
      JsonValue target_items(rapidjson::kArrayType);
      for (const auto& to : targets) {
        visit_subtree(account.roots, to, [&](const auto& entry) {
          target_items.PushBack(text(entry.first, alloc), alloc);
        });
      }
      result.AddMember("target_items", std::move(target_items), alloc);
      return json_stringify(result);
    }
    if (!touches_item && !vector_ops.empty()) {
      throw std::invalid_argument("Move does not affect an Item");
    }
    if (!saved.empty()) {
      receipt["phase"].SetString("committed", receipt.GetAllocator());
      receipt.RemoveMember("files");
      receipt.RemoveMember("directories");
      vector_ops.push_back({StorageOp::PUT_OP, key, json_stringify(receipt)});
    }
    commit(scope, account, changes, std::move(vector_ops));
  } else {
    throw std::invalid_argument("Unknown Item Catalog operation: " + op);
  }
  return json_stringify(result);
}

}  // namespace vectordb
