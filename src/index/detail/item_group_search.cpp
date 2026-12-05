// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
#include "index/detail/index_manager_impl.h"

#include <cmath>
#include <unordered_set>

namespace vectordb {
namespace {

using GroupPredicate = std::function<bool(const ItemDeclaration&, uint32_t)>;

struct ItemFilter {
  // Null means this part of the filter does not constrain member candidates.
  BitmapPtr candidates;
  GroupPredicate matches;
};

std::string_view member_text(const JsonValue& obj, const char* name) {
  if (!obj.IsObject() || !obj.HasMember(name) || !obj[name].IsString()) return {};
  const auto& value = obj[name];
  return {value.GetString(), value.GetStringLength()};
}

bool contains_attrs(const JsonValue& filter) {
  if (member_text(filter, "field") == "item_attrs") return true;
  const auto op = member_text(filter, "op");
  if (op != "and" && op != "or") return false;
  if (!filter.HasMember("conds") || !filter["conds"].IsArray()) {
    throw std::invalid_argument("Invalid Item filter conditions");
  }
  const auto children = filter["conds"].GetArray();
  return std::any_of(children.begin(), children.end(), contains_attrs);
}

BitmapPtr member_bitmap(const JsonValue& filter, const FieldBitmapGroupSetPtr& fields) {
  JsonDoc doc;
  doc.CopyFrom(filter, doc.GetAllocator());
  const auto parsed = parse_filter_json_doc(doc);
  if (!parsed) throw std::invalid_argument("Invalid Item member filter");
  auto bitmap = parsed->calc_bitmap(fields, nullptr, parsed->op_name());
  return bitmap ? bitmap : std::make_shared<Bitmap>();
}

// The bitmap is a candidate-level approximation. Evaluating the same tree
// against a particular group preserves the meaning of OR with member filters,
// or multiple attribute conditions on a nested candidate.
ItemFilter compile_item_filter(const JsonValue& filter, const FieldBitmapGroupSetPtr& fields,
                               const ItemRoots* bitmap_roots) {
  if (!contains_attrs(filter)) {
    auto bitmap = member_bitmap(filter, fields);
    return {bitmap, [bitmap](const ItemDeclaration&, uint32_t offset) {
      return bitmap->Isset(offset);
    }};
  }

  const auto op = member_text(filter, "op");
  if (op == "and" || op == "or") {
    const bool conjunction = op == "and";
    std::vector<GroupPredicate> tests;
    BitmapPtr candidates;
    bool unrestricted = false;
    for (const auto& child : filter["conds"].GetArray()) {
      auto compiled = compile_item_filter(child, fields, bitmap_roots);
      if (!compiled.candidates) {
        unrestricted = unrestricted || !conjunction;
      } else if (!unrestricted) {
        if (!candidates) {
          candidates = std::make_shared<Bitmap>();
          candidates->Union(*compiled.candidates);
        } else if (conjunction) {
          candidates->Intersect(*compiled.candidates);
        } else {
          candidates->Union(*compiled.candidates);
        }
      }
      tests.push_back(std::move(compiled.matches));
    }
    if (unrestricted) candidates.reset();
    return {std::move(candidates),
            [tests = std::move(tests), conjunction](const ItemDeclaration& root, uint32_t offset) {
      auto match = [&](const auto& test) { return test(root, offset); };
      return conjunction ? std::all_of(tests.begin(), tests.end(), match)
                         : std::any_of(tests.begin(), tests.end(), match);
    }};
  }

  if ((op != "must" && op != "must_not") || !filter.HasMember("conds") ||
      !filter["conds"].IsArray()) {
    throw std::invalid_argument("item_attrs requires must or must_not and a list of strings");
  }
  std::vector<std::string_view> attrs;
  for (const auto& attr : filter["conds"].GetArray()) {
    if (!attr.IsString()) throw std::invalid_argument("item_attrs filter values must be strings");
    attrs.emplace_back(attr.GetString(), attr.GetStringLength());
  }
  auto matches_attrs = [attrs = std::move(attrs), required = op == "must"](
                           const ItemDeclaration& declaration, uint32_t) {
    const auto has_attr = std::any_of(attrs.begin(), attrs.end(), [&](auto attr) {
      return std::binary_search(declaration.attrs.begin(), declaration.attrs.end(), attr,
                                std::less<>{});
    });
    return has_attr == required;
  };
  if (!bitmap_roots) return {nullptr, std::move(matches_attrs)};

  std::vector<std::string> paths;
  std::unordered_set<const ItemDeclaration*> matches;
  for (const auto& [uri, declaration] : *bitmap_roots) {
    if (matches_attrs(declaration, 0)) {
      matches.insert(&declaration);
      paths.push_back(uri);
      // The collection adapter uses absolute paths. Low-level callers can also
      // have indexed scheme-prefixed URIs.
      paths.push_back("/viking:/" + uri);
    }
  }
  auto candidates = paths.empty() ? std::make_shared<Bitmap>()
                                   : fields->make_path_field_copy("uri", paths, -1);
  if (!candidates) throw std::invalid_argument("Item Search requires an indexed URI path");
  return {std::move(candidates),
          [matches = std::move(matches)](const ItemDeclaration& root, uint32_t) {
    return matches.count(&root) != 0;
  }};
}

struct ItemEvidence {
  float score;
  uint64_t label;
  const std::string* uri;
};

bool better(const ItemEvidence& left, const ItemEvidence& right) {
  return left.score != right.score ? left.score > right.score : left.label < right.label;
}

struct ItemGroup {
  const ItemRoots::value_type* root;
  double score = 0;
  uint64_t count = 0;
  std::vector<ItemEvidence> members;

  void add(ItemEvidence member, bool sum) {
    constexpr size_t kEvidenceLimit = 1000;
    score = sum ? score + member.score : count ? std::max<double>(score, member.score)
                                               : member.score;
    ++count;
    if (members.size() < kEvidenceLimit) {
      members.push_back(member);
      if (members.size() == kEvidenceLimit) {
        std::make_heap(members.begin(), members.end(), better);
      }
    } else if (better(member, members.front())) {
      std::pop_heap(members.begin(), members.end(), better);
      members.back() = member;
      std::push_heap(members.begin(), members.end(), better);
    }
  }
};

struct ItemGroupLocation {
  const ItemRoots::value_type* root;
  std::optional<size_t> group_index;
};

JsonValue text(std::string_view value, JsonAllocator& alloc) {
  return JsonValue(value.data(), value.size(), alloc);
}

std::string render(std::vector<ItemGroup>& groups, const ItemSearchOptions& options,
                   bool filter_only) {
  std::vector<ItemGroup*> top;
  for (auto& group : groups) {
    if (group.count && (filter_only || !options.score_threshold ||
                        group.score >= *options.score_threshold)) {
      top.push_back(&group);
    }
  }
  const auto count = std::min<size_t>(options.max_groups, top.size());
  std::partial_sort(top.begin(), top.begin() + count, top.end(),
                    [](const auto* a, const auto* b) {
    return a->score != b->score ? a->score > b->score
                                : a->root->second.uuid < b->root->second.uuid;
  });

  JsonDoc result(rapidjson::kObjectType);
  auto& alloc = result.GetAllocator();
  JsonValue output(rapidjson::kArrayType);
  for (size_t i = 0; i < count; ++i) {
    auto& group = *top[i];
    const auto& [uri, declaration] = *group.root;
    JsonValue item(rapidjson::kObjectType);
    item.AddMember("entity_id", text(declaration.uuid, alloc), alloc);
    item.AddMember("entity_uri", text(uri, alloc), alloc);
    item.AddMember("entity_score", group.score, alloc);
    JsonValue attrs(rapidjson::kArrayType);
    for (const auto& value : declaration.attrs) attrs.PushBack(text(value, alloc), alloc);
    item.AddMember("entity_attrs", std::move(attrs), alloc);
    item.AddMember("candidate_members_count", group.count, alloc);
    item.AddMember("candidate_members_truncated", group.count > group.members.size(), alloc);
    std::sort(group.members.begin(), group.members.end(), better);
    JsonValue members(rapidjson::kArrayType);
    for (const auto& hit : group.members) {
      auto uri = std::string_view(*hit.uri);
      // The URI path index can prefix legacy scheme-bearing values with a slash.
      if (uri.compare(0, 10, "/viking://") == 0) uri.remove_prefix(1);
      members.PushBack(text(uri, alloc), alloc);
    }
    item.AddMember("candidate_members_uri", std::move(members), alloc);
    output.PushBack(std::move(item), alloc);
  }
  result.AddMember("groups", std::move(output), alloc);
  return json_stringify(result);
}

}  // namespace

void IndexManagerImpl::build_item_paths() {
  const auto fields = scalar_index_->get_field_sets();
  const auto uri = fields->find_field_group("uri");
  if (!uri || uri->get_type_id() != BitmapGroupBase::kBitmapGroupDir) {
    throw std::invalid_argument("Item Search requires an indexed URI path");
  }
  std::vector<const std::string*> paths(vector_index_->get_data_num(), nullptr);
  std::vector<uint32_t> offsets;
  uri->visit_postings([&](const std::string& path, const Bitmap& bitmap) {
    offsets.clear();
    bitmap.get_set_list(offsets);
    for (const auto offset : offsets) {
      const int row = vector_index_->get_row_by_offset(offset);
      if (row >= 0) paths[row] = &path;
    }
  });
  item_paths_.emplace(std::move(paths));
}

void IndexManagerImpl::update_item_path(size_t row, const FieldsDict& fields) {
  const auto uri = fields.str_kv_map_.find("uri");
  const auto field = scalar_index_->get_field_sets()->find_field_group("uri");
  (*item_paths_)[row] = uri == fields.str_kv_map_.end() || !field
                            ? nullptr : field->indexed_path(uri->second);
}

std::string IndexManagerImpl::search_items(const SearchRequest& req, const ItemRoots& roots,
                                           const ItemSearchOptions& options) {
  if (options.scope.empty() || options.max_groups == 0 ||
      (options.score_threshold && !std::isfinite(*options.score_threshold))) {
    throw std::invalid_argument("Invalid Item Search options");
  }
  std::vector<ItemGroup> groups;
  if (roots.empty()) return render(groups, options, req.query.empty());

  JsonDoc dsl;
  dsl.Parse(req.dsl.data(), req.dsl.size());
  if (dsl.HasParseError() || !dsl.IsObject() || dsl.HasMember("sorter")) {
    throw std::invalid_argument("Invalid Item Search filter");
  }
  const auto& predicate = dsl.HasMember("filter") ? dsl["filter"] : dsl;
  if (!predicate.IsObject()) throw std::invalid_argument("Invalid Item Search predicate");

  std::shared_lock read_lock(rw_mutex_);
  while (!item_paths_) {
    read_lock.unlock();
    {
      std::unique_lock write_lock(rw_mutex_);
      if (!item_paths_) build_item_paths();
    }
    read_lock.lock();
  }
  if (!req.query.empty() && req.query.size() != vector_index_->get_embedding_dim()) {
    throw std::invalid_argument("Invalid Item query dimension");
  }
  const auto fields = scalar_index_->get_field_sets();
  auto candidates = fields->get_bitmap("account_id", options.scope);
  if (!candidates || candidates->empty()) return render(groups, options, req.query.empty());
  BitmapPtr filtered;
  GroupPredicate matches;
  if (!predicate.ObjectEmpty()) {
    if (contains_attrs(predicate)) {
      auto plan = compile_item_filter(predicate, fields, nullptr);
      if (plan.candidates) plan.candidates->Intersect(*candidates);
      const auto& possible = plan.candidates ? *plan.candidates : *candidates;
      if (possible.empty()) return render(groups, options, req.query.empty());

      // A selective member filter can be cheaper than expanding attribute
      // matches across all declarations. Preserve attribute pushdown for
      // scans at least as large as the declaration set.
      if (possible.nbit() >= roots.size()) {
        plan = compile_item_filter(predicate, fields, &roots);
        if (plan.candidates) plan.candidates->Intersect(*candidates);
      }
      filtered = std::move(plan.candidates);
      matches = std::move(plan.matches);
    } else {
      filtered = member_bitmap(predicate, fields);
      filtered->Intersect(*candidates);
    }
    if (filtered) candidates = filtered.get();
  }
  if (candidates->empty()) return render(groups, options, req.query.empty());

  std::unordered_map<std::string_view, ItemGroupLocation> root_lookup;
  const bool wide = candidates->nbit() > roots.size();
  if (wide) {
    // A wide scan reuses the same ancestor lookups across many members.
    root_lookup.reserve(roots.size());
    for (const auto& root : roots) {
      root_lookup.emplace(root.first, ItemGroupLocation{&root, std::nullopt});
    }
  }

  VectorRecallRequest request{
      .dense_vector = req.query.empty() ? nullptr : req.query.data(),
      .topk = 0,
      .bitmap = candidates,
      .sparse_terms = req.sparse_raw_terms.empty() ? nullptr : &req.sparse_raw_terms,
      .sparse_values = req.sparse_values.empty() ? nullptr : &req.sparse_values};
  vector_index_->visit_scores(request, [&](size_t row, uint64_t label, uint32_t offset, float score) {
    const auto* uri = (*item_paths_)[row];
    if (!uri || !std::isfinite(score)) return;
    auto path = item_path(*uri);
    while (!path.empty()) {
      auto found = root_lookup.find(path);
      if (found == root_lookup.end() && !wide) {
        const auto root = roots.find(path);
        if (root != roots.end()) {
          found = root_lookup.emplace(root->first, ItemGroupLocation{&*root, std::nullopt}).first;
        }
      }
      if (found != root_lookup.end()) {
        auto& [root, group_index] = found->second;
        if (!matches || matches(root->second, offset)) {
          if (!group_index) {
            group_index = groups.size();
            groups.push_back({root, 0, 0, {}});
          }
          groups[*group_index].add({score, label, uri}, options.sum);
        }
      }
      const auto slash = path.rfind('/');
      if (slash == std::string_view::npos) break;
      path = path.substr(0, slash);
    }
  });
  return render(groups, options, req.query.empty());
}

}  // namespace vectordb
