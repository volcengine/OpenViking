// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
#pragma once

#include <cstdint>
#include <map>
#include <optional>
#include <shared_mutex>
#include <string>
#include <string_view>
#include <unordered_map>
#include <vector>

#include "store/common_structs.h"

namespace vectordb {

class KVStore;

struct ItemDeclaration {
  std::string uuid;
  std::vector<std::string> attrs;
};

using ItemRoots = std::map<std::string, ItemDeclaration, std::less<>>;

struct ItemSearchOptions {
  std::string scope;
  uint32_t max_groups = 10;
  bool sum = false;
  std::optional<double> score_threshold;
};

// A collection-owned namespace within its existing KVStore.
class ItemCatalog {
 public:
  explicit ItemCatalog(KVStore& store);

  std::string execute(const std::string& request,
                      std::vector<StorageOp> source_deletes = {});

  struct ReadView {
    std::shared_lock<std::shared_mutex> lock;
    const ItemRoots& roots;
  };
  ReadView read(const std::string& account) const;

 private:
  struct Account {
    ItemRoots roots;
    std::unordered_map<std::string, std::string> uuids;
  };
  using Changes = std::map<std::string, std::optional<ItemDeclaration>>;
  void commit(const std::string& account, Account& declarations, const Changes& changes,
              std::vector<StorageOp> operations = {});

  KVStore& store_;
  mutable std::shared_mutex mutex_;
  std::unordered_map<std::string, Account> accounts_;
};

std::string_view item_path(std::string_view uri);

}  // namespace vectordb
