// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
#pragma once

#include <sstream>
#include <string>
#include <unordered_map>
#include <utility>
#include <vector>
#include "spdlog/spdlog.h"
#include "rapidjson/document.h"

namespace vectordb {

struct FieldsDict {
  // Keep one entry per array element. Delimiter-joined strings cannot
  // distinguish ["a;b"] from ["a", "b"] during indexing or deletion.
  using StringFields = std::vector<std::pair<std::string, std::string>>;
  StringFields str_fields_;
  std::unordered_map<std::string, double> dbl_kv_map_;

  bool empty() const {
    return str_fields_.empty() && dbl_kv_map_.empty();
  }

  size_t size() const {
    return str_fields_.size() + dbl_kv_map_.size();
  }

  std::string to_string() const {
    std::stringstream ss;
    for (const auto& item : str_fields_) {
      ss << item.first << "=" << item.second << ", ";
    }
    for (const auto& item : dbl_kv_map_) {
      ss << item.first << "=" << std::to_string(item.second) << ", ";
    }
    return ss.str();
  }

  int parse_from_json(const std::string& json) {
    if (json.empty()) {
      return 1;
    }
    rapidjson::Document doc;
    doc.Parse(json.c_str());

    if (doc.HasParseError() || !doc.IsObject()) {
      SPDLOG_ERROR("Expected a JSON object for scalar fields");
      return 1;
    }
    str_fields_.reserve(doc.MemberCount());
    for (rapidjson::Value::ConstMemberIterator it = doc.MemberBegin();
         it != doc.MemberEnd(); ++it) {
      std::string key = it->name.GetString();
      const rapidjson::Value& val = it->value;
      if (val.IsInt64()) {
        str_fields_.emplace_back(key, std::to_string(val.GetInt64()));
        dbl_kv_map_[key] = double(val.GetInt64());
      } else if (val.IsDouble()) {
        dbl_kv_map_[key] = val.GetDouble();
      } else if (val.IsString()) {
        str_fields_.emplace_back(
            key, std::string(val.GetString(), val.GetStringLength()));
      } else if (val.IsBool()) {
        str_fields_.emplace_back(key, std::to_string(val.GetBool()));
      } else if (val.IsArray()) {
        for (const auto& element : val.GetArray()) {
          if (element.IsInt64()) {
            str_fields_.emplace_back(key, std::to_string(element.GetInt64()));
          } else if (element.IsString()) {
            str_fields_.emplace_back(
                key, std::string(element.GetString(), element.GetStringLength()));
          }
        }
      }
    }
    return 0;
  }
};

}  // namespace vectordb
