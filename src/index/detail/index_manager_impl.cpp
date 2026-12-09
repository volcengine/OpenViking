// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
#include "index/detail/index_manager_impl.h"
#include <algorithm>
#include <cmath>
#include <numeric>
#include <stdexcept>
#include <memory>
#include <chrono>
#include <limits>
#include <thread>
#include <unordered_map>
#include <unordered_set>
#include "spdlog/spdlog.h"
#include "common/ann_utils.h"
#include "index/detail/scalar/filter/op_base.h"
#include "index/detail/scalar/filter/filter_ops.h"
#include "index/detail/scalar/filter/sort_ops.h"
#include "index/detail/scalar/bitmap_holder/bitmap.h"

namespace vectordb {

const std::string kMetaFile = "manager_meta.json";
const std::string kVectorIndexDir = "vector_index";
const std::string kScalarIndexDir = "scalar_index";
constexpr size_t kFilterTokenCacheCapacity = 32;
constexpr uint64_t kFilterLayoutInverseMaxSpanFactor = 4;
constexpr uint32_t kMissingFilterLayoutOffset =
    std::numeric_limits<uint32_t>::max();

IndexManagerImpl::IndexManagerImpl(const std::string& path_or_json,
                                   bool normalize_vector) {
  std::filesystem::path dir(path_or_json);
  std::error_code ec;
  if (std::filesystem::exists(dir, ec)) {
    load_from_path(dir);
  } else {
    JsonDoc json;
    json.Parse(path_or_json.c_str());
    if (json.HasParseError()) {
      return;
    }
    init_from_json(json);
  }
  manager_meta_->vector_index_meta->normalize_vector = normalize_vector;
}

void IndexManagerImpl::init_from_json(const JsonDoc& json) {
  manager_meta_ = std::make_shared<ManagerMeta>();
  if (manager_meta_->init_from_json(json) != 0) {
    SPDLOG_ERROR(
        "IndexManagerImpl::init_from_json manager_meta_ init_from_json failed");
    throw std::runtime_error(
        "IndexManagerImpl::init_from_json manager_meta_ init_from_json failed");
  }
  SPDLOG_DEBUG("IndexManagerImpl::init_from_json vector_index_type: {}",
               manager_meta_->vector_index_type);

  if (manager_meta_->vector_index_type == "flat") {
    auto bf_meta = std::dynamic_pointer_cast<BruteForceMeta>(
        manager_meta_->vector_index_meta);
    vector_index_ = std::make_shared<BruteForceIndex>(bf_meta);
  } else {
    SPDLOG_ERROR("IndexManagerImpl::init_from_json not support index_type={}",
                 manager_meta_->vector_index_type);
    throw std::runtime_error(
        "IndexManagerImpl::init_from_json not support index_type=" +
        manager_meta_->vector_index_type);
  }
  if (manager_meta_->scalar_index_meta) {
    scalar_index_ =
        std::make_shared<ScalarIndex>(manager_meta_->scalar_index_meta);
    register_label_offset_converter_();
  } else {
    SPDLOG_WARN(
        "IndexManagerImpl::init_from_json manager_meta_ scalar_index_meta is "
        "null");
  }
  return;
}

void IndexManagerImpl::load_from_path(const std::filesystem::path& dir) {
  auto meta_path = dir / kMetaFile;
  manager_meta_ = std::make_shared<ManagerMeta>();
  int ret = 0;
  ret = manager_meta_->init_from_file(meta_path);
  if (ret != 0) {
    SPDLOG_ERROR("IndexManagerImpl::load meta file failed, ret={}", ret);
    throw std::runtime_error("IndexManagerImpl::load meta file failed, ret=" +
                             std::to_string(ret));
  }

  if (manager_meta_->vector_index_type == "flat") {
    auto bf_meta = std::dynamic_pointer_cast<BruteForceMeta>(
        manager_meta_->vector_index_meta);
    vector_index_ = std::make_shared<BruteForceIndex>(bf_meta);
  } else {
    SPDLOG_ERROR("IndexLoader::load not support index_type={}",
                 manager_meta_->vector_index_type);
    throw std::runtime_error("IndexManagerImpl::not support index_type=" +
                             manager_meta_->vector_index_type);
  }
  auto vector_index_dir = dir / kVectorIndexDir;
  ret = vector_index_->load(vector_index_dir);
  if (ret != 0) {
    SPDLOG_ERROR("IndexManagerImpl::load index failed, ret={}", ret);
    throw std::runtime_error("IndexManagerImpl::load  index failed, ret=" +
                             std::to_string(ret));
  }

  auto scalar_index_dir = dir / kScalarIndexDir;
  scalar_index_ = std::make_shared<ScalarIndex>(
      manager_meta_->scalar_index_meta, scalar_index_dir);
  register_label_offset_converter_();
  SPDLOG_DEBUG("IndexManagerImpl::load_from_path success, path: {}",
               dir.string());
}

void IndexManagerImpl::register_label_offset_converter_() {
  scalar_index_->get_field_sets()->register_label_offset_converter(
      [this](const std::vector<uint64_t>& labels,
             std::vector<uint32_t>& offsets) -> bool {
        try {
          offsets.clear();
          offsets.reserve(labels.size());
          for (auto label : labels) {
            if (!vector_index_) {
              SPDLOG_ERROR("label_offset_converter vector_index_ is null");
              return false;
            }
            int offset = vector_index_->get_offset_by_label(label);
            if (offset >= 0) {
              offsets.push_back(static_cast<uint32_t>(offset));
            }
          }
          return true;
        } catch (const std::exception& e) {
          SPDLOG_ERROR("label_offset_converter exception: {}", e.what());
          return false;
        } catch (...) {
          SPDLOG_ERROR("label_offset_converter unknown exception");
          return false;
        }
      });
}

int parse_dsl_query(const std::string& dsl_filter_query_str,
                    SearchContext& ctx) {
  if (dsl_filter_query_str.empty()) {
    return 0;
  }
  JsonDoc dsl_filter_query;

  dsl_filter_query.Parse(dsl_filter_query_str.c_str());

  bool has_filter = false;
  bool has_sorter = false;
  if (parse_and_precheck_op_parts(dsl_filter_query, has_filter, has_sorter) <
      0) {
    return -1;
  }
  if (has_filter) {
    ctx.filter_op = parse_filter_json_doc_outter(dsl_filter_query);
  }
  if (has_sorter) {
    ctx.sorter_op = parse_sorter_json_doc_outter(dsl_filter_query);
  }
  return 0;
}

int IndexManagerImpl::search(const SearchRequest& req, SearchResult& result) {
  auto start = std::chrono::high_resolution_clock::now();
  const auto& dsl_filter_query_str = req.dsl;

  SearchContext ctx;
  if (int ret = parse_dsl_query(dsl_filter_query_str, ctx); ret != 0) {
    SPDLOG_ERROR("IndexManagerImpl::search [{}] scalar index search fail",
                 dsl_filter_query_str);
    return ret;
  }

  std::shared_lock<std::shared_mutex> lock(rw_mutex_);

  BitmapPtr bitmap = nullptr;
  if (ctx.filter_op) {
    bitmap = calculate_filter_bitmap(ctx, dsl_filter_query_str);
    if (!bitmap) {
      SPDLOG_DEBUG(
          "IndexManagerImpl::search calculate_filter_bitmap returned null");
      return -1;
    }
  }

  int ret = 0;
  if (ctx.sorter_op) {
    ret = handle_sorter_query(ctx, bitmap, result, dsl_filter_query_str);
  } else if (!req.query.empty()) {
    ret = perform_vector_recall(req, ctx, bitmap, result);
  }

  if (ret == 0) {
    auto end = std::chrono::high_resolution_clock::now();
    auto duration =
        std::chrono::duration_cast<std::chrono::microseconds>(end - start)
            .count();
    SPDLOG_DEBUG(
        "IndexManagerImpl::search finish, dsl: {}, query size: {}, topk: {}, "
        "result size: {}, cost: {}us",
        req.dsl, req.query.size(), req.topk, result.labels.size(), duration);
  }

  return ret;
}

int IndexManagerImpl::search_with_filter_token(const SearchRequest& req,
                                               uint64_t filter_token,
                                               SearchResult& result,
                                               bool& token_found) {
  token_found = false;
  if (filter_token == 0 || req.query.empty()) {
    return 0;
  }

  std::shared_lock<std::shared_mutex> lock(rw_mutex_);
  BitmapPtr bitmap;
  {
    std::lock_guard<std::mutex> token_lock(filter_token_mutex_);
    const auto it = filter_token_cache_.find(filter_token);
    if (it == filter_token_cache_.end()) {
      return 0;
    }
    bitmap = it->second;
  }

  token_found = true;
  SearchContext ctx;
  return perform_vector_recall(req, ctx, bitmap, result);
}

int IndexManagerImpl::set_filter_layout(
    const std::vector<uint64_t>& ordered_labels) {
  std::unique_lock<std::shared_mutex> lock(rw_mutex_);
  clear_filter_layout_();
  filter_layout_offsets_.reserve(ordered_labels.size());
  uint64_t valid_offset_count = 0;
  uint32_t min_offset = kMissingFilterLayoutOffset;
  uint32_t max_offset = 0;
  for (const uint64_t label : ordered_labels) {
    const int offset = vector_index_->get_offset_by_label(label);
    if (offset < 0) {
      filter_layout_offsets_.push_back(kMissingFilterLayoutOffset);
      continue;
    }
    const auto logical_offset = static_cast<uint32_t>(offset);
    filter_layout_offsets_.push_back(logical_offset);
    ++valid_offset_count;
    min_offset = std::min(min_offset, logical_offset);
    max_offset = std::max(max_offset, logical_offset);
  }

  if (valid_offset_count == 0) {
    return 0;
  }
  const uint64_t inverse_span =
      static_cast<uint64_t>(max_offset) - min_offset + 1;
  if (inverse_span >
      kFilterLayoutInverseMaxSpanFactor * valid_offset_count) {
    return 0;
  }

  filter_layout_rows_by_offset_.assign(
      static_cast<size_t>(inverse_span), kMissingFilterLayoutOffset);
  for (size_t row = 0; row < filter_layout_offsets_.size(); ++row) {
    const uint32_t offset = filter_layout_offsets_[row];
    if (offset == kMissingFilterLayoutOffset) {
      continue;
    }
    const size_t inverse_row = static_cast<size_t>(offset - min_offset);
    if (filter_layout_rows_by_offset_[inverse_row] !=
        kMissingFilterLayoutOffset) {
      filter_layout_rows_by_offset_.clear();
      return 0;
    }
    filter_layout_rows_by_offset_[inverse_row] = static_cast<uint32_t>(row);
  }
  filter_layout_inverse_base_ = min_offset;
  filter_layout_inverse_ready_ = true;
  return 0;
}

int IndexManagerImpl::evaluate_filter(const std::string& dsl,
                                      uint64_t max_cached_candidates,
                                      FilterResult& result) {
  SearchContext ctx;
  if (int ret = parse_dsl_query(dsl, ctx); ret != 0) {
    SPDLOG_ERROR("IndexManagerImpl::evaluate_filter [{}] parse failed", dsl);
    return ret;
  }

  std::shared_lock<std::shared_mutex> lock(rw_mutex_);
  BitmapPtr bitmap = nullptr;
  if (ctx.filter_op) {
    bitmap = calculate_filter_bitmap(ctx, dsl);
    if (!bitmap) {
      SPDLOG_DEBUG(
          "IndexManagerImpl::evaluate_filter calculate_filter_bitmap returned null");
      return -1;
    }
  }

  result.eligible_count = 0;
  result.bitset_words.assign((filter_layout_offsets_.size() + 31) / 32, 0);
  for (size_t row = 0; row < filter_layout_offsets_.size(); ++row) {
    const uint32_t offset = filter_layout_offsets_[row];
    const bool eligible = offset != std::numeric_limits<uint32_t>::max() &&
                          (!bitmap || bitmap->Isset(offset));
    if (!eligible) {
      continue;
    }
    result.bitset_words[row / 32] |=
        static_cast<uint32_t>(1U << (row % 32));
    ++result.eligible_count;
  }
  if (bitmap && result.eligible_count > 0 &&
      result.eligible_count <= max_cached_candidates) {
    result.native_filter_token = cache_filter_bitmap_(bitmap);
  }
  return 0;
}

int IndexManagerImpl::evaluate_filter_for_routing(
    const std::string& dsl, uint64_t native_threshold,
    FilterResult& result) {
  if (native_threshold == 0) {
    return evaluate_filter(dsl, 0, result);
  }

  SearchContext ctx;
  if (int ret = parse_dsl_query(dsl, ctx); ret != 0) {
    SPDLOG_ERROR(
        "IndexManagerImpl::evaluate_filter_for_routing [{}] parse failed",
        dsl);
    return ret;
  }

  std::shared_lock<std::shared_mutex> lock(rw_mutex_);
  BitmapPtr bitmap = nullptr;
  if (ctx.filter_op) {
    bitmap = calculate_filter_bitmap(ctx, dsl);
    if (!bitmap) {
      SPDLOG_DEBUG(
          "IndexManagerImpl::evaluate_filter_for_routing "
          "calculate_filter_bitmap returned null");
      return -1;
    }
  }

  result.eligible_count = 0;
  result.bitset_words.clear();
  result.native_filter_token = 0;

  // A selective scalar bitmap can be projected through the inverse layout in
  // O(bitmap cardinality), without scanning every external dense-index row.
  if (bitmap && filter_layout_inverse_ready_ &&
      bitmap->nbit() <= native_threshold) {
    std::vector<uint32_t> eligible_offsets;
    bitmap->get_set_list(eligible_offsets);
    for (const uint32_t offset : eligible_offsets) {
      if (offset < filter_layout_inverse_base_) {
        continue;
      }
      const uint64_t inverse_row =
          static_cast<uint64_t>(offset) - filter_layout_inverse_base_;
      if (inverse_row >= filter_layout_rows_by_offset_.size() ||
          filter_layout_rows_by_offset_[inverse_row] ==
              kMissingFilterLayoutOffset) {
        continue;
      }
      ++result.eligible_count;
    }
    if (result.eligible_count > 0) {
      result.native_filter_token = cache_filter_bitmap_(bitmap);
    }
    return 0;
  }

  // Keep at most threshold + 1 row ids while counting. If the filter is wide,
  // allocate the full projection only after the route decision is known.
  std::vector<uint32_t> narrow_rows;
  const bool cannot_exceed_threshold =
      native_threshold >= filter_layout_offsets_.size();
  if (!cannot_exceed_threshold) {
    narrow_rows.reserve(static_cast<size_t>(native_threshold + 1));
  }
  for (size_t row = 0; row < filter_layout_offsets_.size(); ++row) {
    const uint32_t offset = filter_layout_offsets_[row];
    const bool eligible = offset != kMissingFilterLayoutOffset &&
                          (!bitmap || bitmap->Isset(offset));
    if (!eligible) {
      continue;
    }
    ++result.eligible_count;
    if (cannot_exceed_threshold) {
      continue;
    }
    if (result.bitset_words.empty()) {
      narrow_rows.push_back(static_cast<uint32_t>(row));
      if (result.eligible_count <= native_threshold) {
        continue;
      }
      result.bitset_words.assign((filter_layout_offsets_.size() + 31) / 32,
                                 0);
      for (const uint32_t narrow_row : narrow_rows) {
        result.bitset_words[narrow_row / 32] |=
            static_cast<uint32_t>(1U << (narrow_row % 32));
      }
      narrow_rows.clear();
      continue;
    }
    result.bitset_words[row / 32] |=
        static_cast<uint32_t>(1U << (row % 32));
  }

  if (bitmap && result.eligible_count > 0 &&
      result.eligible_count <= native_threshold) {
    result.native_filter_token = cache_filter_bitmap_(bitmap);
  }
  return 0;
}

uint64_t IndexManagerImpl::cache_filter_bitmap_(const BitmapPtr& bitmap) {
  std::lock_guard<std::mutex> lock(filter_token_mutex_);
  uint64_t token = next_filter_token_++;
  if (token == 0) {
    token = next_filter_token_++;
  }
  filter_token_cache_[token] = bitmap;
  filter_token_order_.push_back(token);
  while (filter_token_order_.size() > kFilterTokenCacheCapacity) {
    filter_token_cache_.erase(filter_token_order_.front());
    filter_token_order_.pop_front();
  }
  return token;
}

void IndexManagerImpl::clear_filter_token_cache_() {
  std::lock_guard<std::mutex> lock(filter_token_mutex_);
  filter_token_cache_.clear();
  filter_token_order_.clear();
}

void IndexManagerImpl::clear_filter_layout_() {
  filter_layout_offsets_.clear();
  filter_layout_rows_by_offset_.clear();
  filter_layout_inverse_base_ = 0;
  filter_layout_inverse_ready_ = false;
}

BitmapPtr IndexManagerImpl::calculate_filter_bitmap(const SearchContext& ctx,
                                                    const std::string& dsl) {
  auto bitmap = ctx.filter_op->calc_bitmap(scalar_index_->get_field_sets(),
                                           nullptr, ctx.filter_op->op_name());
  if (!bitmap) {
    SPDLOG_DEBUG("ScalarIndex::search [{}] calc_bitmap fail", dsl);
  }
  return bitmap;
}

int IndexManagerImpl::handle_sorter_query(const SearchContext& ctx,
                                          const BitmapPtr& bitmap,
                                          SearchResult& result,
                                          const std::string& dsl) {
  const auto* counter = dynamic_cast<const CounterOp*>(ctx.sorter_op.get());
  if (counter && counter->is_total_count() && !ctx.filter_op) {
    uint64_t valid_data_num = vector_index_->get_data_num();

    JsonDoc json_result;
    json_result.SetObject();
    JsonDoc::AllocatorType& allocator = json_result.GetAllocator();

    JsonValue key;
    JsonValue value;
    key.SetString("__total_count__", sizeof("__total_count__") - 1, allocator);
    value.SetInt64(static_cast<int64_t>(valid_data_num));
    json_result.AddMember(key, value, allocator);

    result.extra_json = json_stringify(json_result);

    SPDLOG_DEBUG(
        "Count without filter: returning {} from vector index, dsl: {}",
        valid_data_num, dsl);
    return 0;
  }

  auto sorter_res =
      ctx.sorter_op->calc_topk_result(scalar_index_->get_field_sets(), bitmap);
  if (sorter_res) {
    for (size_t i = 0; i < sorter_res->offsets.size(); ++i) {
      auto label = vector_index_->get_label_by_offset(sorter_res->offsets[i]);
      sorter_res->labels_u64.push_back(label);
    }
    std::swap(result.scores, sorter_res->scores);
    std::swap(result.labels, sorter_res->labels_u64);
    if (sorter_res->dsl_op_extra_json) {
      result.extra_json = json_stringify(*sorter_res->dsl_op_extra_json);
    }
  }
  return 0;
}

int IndexManagerImpl::perform_vector_recall(const SearchRequest& req,
                                            SearchContext& ctx,
                                            const BitmapPtr& bitmap,
                                            SearchResult& result) {
  JsonDoc decay;
  const bool apply_decay = !req.time_decay.empty();
  if (apply_decay) {
    decay.Parse(req.time_decay.c_str());
    if (decay.HasParseError() || !decay.IsObject() ||
        !decay.HasMember("field") || !decay["field"].IsString()) {
      throw std::invalid_argument("invalid time-decay field");
    }
    for (const auto* key : {"origin_ms", "offset_ms", "scale_ms", "decay"}) {
      if (!decay.HasMember(key) || !decay[key].IsNumber() ||
          !std::isfinite(decay[key].GetDouble())) {
        throw std::invalid_argument("invalid time-decay numeric parameter");
      }
    }
    if (decay["offset_ms"].GetDouble() < 0 ||
        decay["scale_ms"].GetDouble() <= 0 ||
        decay["decay"].GetDouble() <= 0 || decay["decay"].GetDouble() >= 1 ||
        req.topk > 100000) {
      throw std::invalid_argument("invalid time-decay range or topk");
    }
  }
  // The native recall owns candidate amplification; callers receive only topk.
  const uint32_t recall_topk = apply_decay ? std::min(req.topk * 3u, 100000u) : req.topk;
  VectorRecallRequest recall_request{
      .dense_vector = req.query.data(),
      .topk = recall_topk,
      .bitmap = bitmap.get(),
      .sparse_terms =
          req.sparse_raw_terms.empty() ? nullptr : &req.sparse_raw_terms,
      .sparse_values =
          req.sparse_values.empty() ? nullptr : &req.sparse_values};

  VectorRecallResult recall_result;
  int ret = vector_index_->recall(recall_request, recall_result);
  if (ret != 0) {
    SPDLOG_ERROR("IndexManagerImpl::search vector recall failed, ret={}", ret);
    return ret;
  }

  if (!apply_decay) {
    std::swap(result.labels, recall_result.labels);
    std::swap(result.scores, recall_result.scores);
    return 0;
  }
  const auto time_values = scalar_index_->get_field_sets()->get_rangedmap_ptr(
      decay["field"].GetString());
  const double origin = decay["origin_ms"].GetDouble();
  const double protection = decay["offset_ms"].GetDouble();
  const double rate = std::log(decay["decay"].GetDouble()) / decay["scale_ms"].GetDouble();
  std::vector<float> fused = recall_result.scores;
  std::vector<double> time_scores(fused.size(), std::numeric_limits<double>::quiet_NaN());
  for (size_t i = 0; i < fused.size(); ++i) {
    const int offset = vector_index_->get_offset_by_label(recall_result.labels[i]);
    if (!time_values || offset < 0 || static_cast<uint32_t>(offset) >= time_values->size()) continue;
    const double updated = time_values->get_score_by_offset(offset);
    if (!std::isfinite(updated)) continue;
    time_scores[i] = std::exp(rate * std::max(0.0, std::abs(origin - updated) - protection));
    fused[i] *= time_scores[i];
  }
  std::vector<size_t> order(fused.size());
  std::iota(order.begin(), order.end(), 0);
  std::stable_sort(order.begin(), order.end(), [&](size_t a, size_t b) {
    return fused[a] > fused[b];
  });
  order.resize(std::min(order.size(), static_cast<size_t>(req.topk)));
  JsonDoc details;
  details.SetObject();
  auto& allocator = details.GetAllocator();
  for (const size_t i : order) {
    result.labels.push_back(recall_result.labels[i]);
    result.scores.push_back(fused[i]);
    rapidjson::Value detail(rapidjson::kObjectType);
    detail.AddMember("origin_score", recall_result.scores[i], allocator);
    if (std::isfinite(time_scores[i])) detail.AddMember("addition_score", time_scores[i], allocator);
    const auto label = std::to_string(recall_result.labels[i]);
    rapidjson::Value key(label.c_str(), allocator);
    details.AddMember(key, detail, allocator);
  }
  result.extra_json = json_stringify(details);
  return 0;
}

int IndexManagerImpl::add_data(const std::vector<AddDataRequest>& data_list) {
  auto start = std::chrono::high_resolution_clock::now();
  std::vector<FieldsDict> parsed_fields_list(data_list.size());
  std::vector<FieldsDict> parsed_old_fields_list(data_list.size());

  for (size_t i = 0; i < data_list.size(); ++i) {
    if (!data_list[i].fields_str.empty()) {
      parsed_fields_list[i].parse_from_json(data_list[i].fields_str);
    }
    if (!data_list[i].old_fields_str.empty()) {
      parsed_old_fields_list[i].parse_from_json(data_list[i].old_fields_str);
    }
  }

  bool has_update = false;
  std::unique_lock<std::shared_mutex> lock(rw_mutex_);
  for (size_t i = 0; i < data_list.size(); ++i) {
    const auto& data = data_list[i];
    FloatValSparseDatapointLowLevel sparse_datapoint(&data.sparse_raw_terms,
                                                     &data.sparse_values);
    vector_index_->stream_add_data(data.label, data.vector.data(),
                                   &sparse_datapoint);
    int offset = vector_index_->get_offset_by_label(data.label);
    if (offset < 0) {
      SPDLOG_WARN("IndexManagerImpl::add_data label={} not found", data.label);
      continue;
    } else {
      has_update = true;
    }

    scalar_index_->add_row_data(offset, parsed_fields_list[i],
                                parsed_old_fields_list[i]);
  }
  if (has_update) {
    clear_filter_layout_();
    clear_filter_token_cache_();
    auto duration = std::chrono::system_clock::now().time_since_epoch();
    manager_meta_->update_timestamp =
        std::chrono::duration_cast<std::chrono::nanoseconds>(duration).count();
  }

  auto end = std::chrono::high_resolution_clock::now();
  auto duration_us =
      std::chrono::duration_cast<std::chrono::microseconds>(end - start)
          .count();
  SPDLOG_DEBUG("IndexManagerImpl::add_data finish, batch size: {}, cost: {}us",
               data_list.size(), duration_us);

  return 0;
}

int IndexManagerImpl::delete_data(
    const std::vector<DeleteDataRequest>& data_list) {
  auto start = std::chrono::high_resolution_clock::now();
  std::vector<FieldsDict> parsed_old_fields_list(data_list.size());
  for (size_t i = 0; i < data_list.size(); ++i) {
    if (!data_list[i].old_fields_str.empty()) {
      parsed_old_fields_list[i].parse_from_json(data_list[i].old_fields_str);
    }
  }

  bool has_update = false;
  std::unique_lock<std::shared_mutex> lock(rw_mutex_);
  for (size_t i = 0; i < data_list.size(); ++i) {
    const auto& data = data_list[i];
    int offset = vector_index_->get_offset_by_label(data.label);
    if (offset < 0) {
      SPDLOG_DEBUG("IndexManagerImpl::delete_data label={} not found",
                   data.label);
      continue;
    } else {
      has_update = true;
    }

    scalar_index_->delete_row_data(offset, parsed_old_fields_list[i]);
    vector_index_->stream_delete_data(data.label);
  }
  if (has_update) {
    clear_filter_layout_();
    clear_filter_token_cache_();
    auto duration = std::chrono::system_clock::now().time_since_epoch();
    manager_meta_->update_timestamp =
        std::chrono::duration_cast<std::chrono::nanoseconds>(duration).count();
  }
  auto end = std::chrono::high_resolution_clock::now();
  auto duration_us =
      std::chrono::duration_cast<std::chrono::microseconds>(end - start)
          .count();
  SPDLOG_DEBUG(
      "IndexManagerImpl::delete_data finish, batch size: {}, cost: {}us",
      data_list.size(), duration_us);
  return 0;
}

int IndexManagerImpl::rebuild_scalar_index(
    const std::string& scalar_index_json,
    const std::function<bool(std::vector<AddDataRequest>&)>& read_batch) {
  JsonDoc scalar_index_doc;
  scalar_index_doc.Parse(scalar_index_json.c_str());
  if (scalar_index_doc.HasParseError() || !scalar_index_doc.IsArray()) {
    throw std::invalid_argument("Invalid scalar index metadata");
  }

  auto next_meta = std::make_shared<ScalarIndexMeta>();
  if (next_meta->init_from_json(scalar_index_doc) != 0) {
    throw std::invalid_argument("Invalid scalar index metadata");
  }

  auto next_scalar_index = std::make_shared<ScalarIndex>(next_meta);
  std::unique_lock<std::shared_mutex> lock(rw_mutex_);
  std::vector<AddDataRequest> batch;
  while (read_batch(batch)) {
    for (const auto& data : batch) {
      FieldsDict fields;
      if (fields.parse_from_json(data.fields_str) != 0) {
        throw std::runtime_error(
            "Failed to parse scalar fields for label=" +
            std::to_string(data.label));
      }
      const int offset = vector_index_->get_offset_by_label(data.label);
      if (offset < 0) {
        SPDLOG_WARN("IndexManagerImpl::rebuild_scalar_index label={} not found",
                    data.label);
        continue;
      }
      if (next_scalar_index->add_row_data(offset, fields, FieldsDict{}) != 0) {
        throw std::runtime_error(
            "Failed to rebuild scalar fields for label=" +
            std::to_string(data.label));
      }
    }
    batch.clear();
  }

  scalar_index_ = std::move(next_scalar_index);
  manager_meta_->scalar_index_meta = std::move(next_meta);
  register_label_offset_converter_();
  clear_filter_layout_();
  clear_filter_token_cache_();
  const auto now = std::chrono::duration_cast<std::chrono::nanoseconds>(
                       std::chrono::system_clock::now().time_since_epoch())
                       .count();
  manager_meta_->update_timestamp = std::max(
      manager_meta_->update_timestamp + 1, static_cast<uint64_t>(now));
  return 0;
}

int64_t IndexManagerImpl::dump(const std::string& dir) {
  std::filesystem::path dir_path(dir);
  std::shared_lock<std::shared_mutex> lock(rw_mutex_);
  auto start = std::chrono::high_resolution_clock::now();
  auto scalar_index_dir = dir_path / kScalarIndexDir;
  std::error_code ec;
  std::filesystem::create_directories(scalar_index_dir, ec);
  if (ec) {
    SPDLOG_ERROR(
        "IndexManagerImpl::dump create_directories failed, path={}, ec={}",
        scalar_index_dir.string(), ec.message());
    throw std::runtime_error(
        "IndexManagerImpl::dump create_directories failed, path=" +
        scalar_index_dir.string());
  }
  scalar_index_->dump(scalar_index_dir);

  auto vector_index_dir = dir_path / kVectorIndexDir;
  std::filesystem::create_directories(vector_index_dir, ec);
  if (ec) {
    SPDLOG_ERROR(
        "IndexManagerImpl::dump create_directories failed, path={}, ec={}",
        vector_index_dir.string(), ec.message());
    throw std::runtime_error(
        "IndexManagerImpl::dump create_directories failed, path=" +
        vector_index_dir.string());
  }
  vector_index_->dump(vector_index_dir);
  auto manager_meta_path = dir_path / kMetaFile;
  manager_meta_->save_to_file(manager_meta_path);

  auto end = std::chrono::high_resolution_clock::now();
  auto duration_total =
      std::chrono::duration_cast<std::chrono::microseconds>(end - start);
  SPDLOG_DEBUG("IndexManagerImpl::dump finish, path: {}, cost: {}us", dir,
               duration_total.count());

  return manager_meta_->update_timestamp;
}

int IndexManagerImpl::get_state(StateResult& state_result) {
  state_result.update_timestamp = manager_meta_->update_timestamp;
  return 0;
}

namespace {

constexpr size_t kNoItemGroup = std::numeric_limits<size_t>::max();

struct ItemDeclaration {
  std::string uuid;
  uint32_t offset;
  size_t group = kNoItemGroup;
};
// Keys refer to URI postings protected by the index read lock.
using ItemRoots = std::unordered_map<std::string_view, ItemDeclaration>;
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

std::string_view item_path(const JsonValue& filter) {
  if (member_text(filter, "op") != "must" || member_text(filter, "field") != "uri" ||
      !filter.HasMember("conds") || !filter["conds"].IsArray() ||
      filter["conds"].Size() != 1 || !filter["conds"][0].IsString()) return {};
  auto path = std::string_view(filter["conds"][0].GetString(), filter["conds"][0].GetStringLength());
  if (path.size() < 2 || path.front() != '/' || path.find("//") != std::string_view::npos) return {};
  if (path.back() == '/') path.remove_suffix(1);
  return path;
}

// Only required positive paths may restrict the walk, including a flat union
// of recursive PathScope leaves. The candidate bitmap still applies the full filter.
std::vector<std::string_view> required_item_paths(const JsonValue& filter) {
  const auto op = member_text(filter, "op");
  if ((op == "and" || op == "or") && filter.HasMember("conds") && filter["conds"].IsArray()) {
    const auto children = filter["conds"].GetArray();
    if (op == "or") {
      if (children.Size() == 1) return required_item_paths(children[0]);
      std::vector<std::string_view> paths;
      for (const auto& child : children) {
        const auto path = item_path(child);
        if (path.empty() || member_text(child, "para") != "-d=-1") return {};
        paths.push_back(path);
      }
      return paths;
    }
    std::vector<std::string_view> narrowest;
    size_t best = 0;
    for (const auto& child : children) {
      auto paths = required_item_paths(child);
      if (paths.empty()) continue;
      size_t shortest = paths.front().size();
      for (auto path : paths) shortest = std::min(shortest, path.size());
      if (shortest > best) {
        best = shortest;
        narrowest = std::move(paths);
      }
    }
    return narrowest;
  }
  const auto path = item_path(filter);
  return path.empty() ? std::vector<std::string_view>{} : std::vector<std::string_view>{path};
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
ItemFilter compile_item_filter(const JsonValue& filter, const FieldBitmapGroupSetPtr& fields) {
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
      auto compiled = compile_item_filter(child, fields);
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
  const auto match = member_bitmap(filter, fields);
  return {nullptr, [match](const ItemDeclaration& root, uint32_t) {
    return match->Isset(root.offset);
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
    item.AddMember("candidate_members_count", group.count, alloc);
    item.AddMember("candidate_members_truncated", group.count > group.members.size(), alloc);
    std::sort(group.members.begin(), group.members.end(), better);
    JsonValue members(rapidjson::kArrayType);
    for (const auto& hit : group.members) {
      auto uri = std::string_view(*hit.uri);
      members.PushBack(text(uri, alloc), alloc);
    }
    item.AddMember("candidate_members_uri", std::move(members), alloc);
    output.PushBack(std::move(item), alloc);
  }
  result.AddMember("groups", std::move(output), alloc);
  return json_stringify(result);
}

}  // namespace

std::string IndexManagerImpl::search_items(const SearchRequest& req,
                                           const ItemSearchOptions& options) {
  if (options.scope.empty() || options.max_groups == 0 ||
      (options.score_threshold && !std::isfinite(*options.score_threshold))) {
    throw std::invalid_argument("Invalid Item Search options");
  }
  std::vector<ItemGroup> groups;

  JsonDoc dsl;
  dsl.Parse(req.dsl.data(), req.dsl.size());
  if (dsl.HasParseError() || !dsl.IsObject() || dsl.HasMember("sorter")) {
    throw std::invalid_argument("Invalid Item Search filter");
  }
  const auto& predicate = dsl.HasMember("filter") ? dsl["filter"] : dsl;
  if (!predicate.IsObject()) throw std::invalid_argument("Invalid Item Search predicate");

  std::shared_lock read_lock(rw_mutex_);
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
      auto plan = compile_item_filter(predicate, fields);
      if (plan.candidates) plan.candidates->Intersect(*candidates);
      filtered = std::move(plan.candidates);
      matches = std::move(plan.matches);
    } else {
      filtered = member_bitmap(predicate, fields);
      filtered->Intersect(*candidates);
    }
    if (filtered) candidates = filtered.get();
  }
  if (candidates->empty()) return render(groups, options, req.query.empty());

  // Join the existing scalar postings for this request only. No Item store,
  // snapshot, move hook, or mutable per-row membership index.
  const auto* account = fields->get_bitmap("account_id", options.scope);
  const auto* l0 = fields->get_bitmap("level", "0");
  const auto ids = fields->find_field_group("item_uuids");
  const auto uris = fields->find_field_group("uri");
  if (!ids || !uris || !l0) return render(groups, options, req.query.empty());
  ItemRoots roots;
  std::unordered_map<uint32_t, const std::string*> member_paths;
  std::vector<uint32_t> offsets;
  const auto path_scopes = required_item_paths(predicate);
  const auto visit_paths = [&](const auto& visit) {
    if (path_scopes.empty()) {
      uris->visit_postings(visit);
      return true;
    }
    const bool multiple = path_scopes.size() > 1;
    std::unordered_set<std::string_view> targets, ancestors;
    if (multiple) targets.insert(path_scopes.begin(), path_scopes.end());
    for (auto scope : path_scopes) {
      if (multiple) {
        if (ancestors.find(scope) != ancestors.end()) continue;
        bool covered = false;
        for (auto parent = scope.substr(0, scope.rfind('/')); !parent.empty();
             parent = parent.substr(0, parent.rfind('/'))) {
          if (targets.find(parent) != targets.end()) {
            covered = true;
            break;
          }
        }
        if (covered) continue;
      }
      if (!uris->visit_postings_with_prefix(std::string(scope) + '/', visit)) return false;
      // The prefix omits the scope itself and its ancestors.
      for (auto path = scope; !path.empty(); path = path.substr(0, path.rfind('/'))) {
        if (multiple && !ancestors.insert(path).second) break;
        bool keep_going = true;
        uris->visit_posting(std::string(path), [&](const std::string& uri, const Bitmap& posting) {
          keep_going = visit(uri, posting);
        });
        if (!keep_going) return false;
      }
    }
    return true;
  };

  // Resolve small scopes from existing L0 rows instead of scanning every UUID.
  // Large scopes keep the in-memory join rather than reading many Store rows.
  constexpr size_t kScopeProbeLimit = 128;
  std::vector<std::pair<const std::string*, uint32_t>> root_rows;
  bool point_read = false;
  if (!path_scopes.empty() && candidates->nbit() <= kScopeProbeLimit && options.fetch_root_fields) {
    size_t remaining_paths = kScopeProbeLimit;
    point_read = visit_paths([&](const std::string& uri, const Bitmap& posting) {
      if (remaining_paths == 0) return false;
      --remaining_paths;
      offsets.clear();
      // Common single-row postings do not need a temporary bitmap.
      if (posting.nbit() <= 1) {
        posting.get_set_list(offsets);
      } else {
        Bitmap scoped(posting);
        scoped.Intersect(*account);
        scoped.get_set_list(offsets);
      }
      for (auto n : offsets) {
        if (candidates->Isset(n)) member_paths.emplace(n, &uri);
        if (account->Isset(n) && l0->Isset(n)) {
          if (root_rows.size() == kScopeProbeLimit) return false;
          root_rows.emplace_back(&uri, n);
        }
      }
      return true;
    });
  }
  if (point_read && !root_rows.empty()) {
    std::vector<uint64_t> labels;
    labels.reserve(root_rows.size());
    for (const auto& row : root_rows) labels.push_back(vector_index_->get_label_by_offset(row.second));
    const auto payloads = options.fetch_root_fields(labels);
    for (size_t i = 0; i < root_rows.size(); ++i) {
      if (payloads[i].empty()) continue;
      const auto& [uri, offset] = root_rows[i];
      JsonDoc row;
      row.Parse(payloads[i].data(), payloads[i].size());
      if (row.HasParseError() || member_text(row, "account_id") != options.scope ||
          member_text(row, "uri") != *uri || !row.HasMember("level") ||
          !row["level"].IsInt() || row["level"].GetInt() != 0 ||
          !row.HasMember("item_uuids")) continue;
      const auto& values = row["item_uuids"];
      if (!values.IsArray() || values.Size() != 1 || !values[0].IsString()) continue;
      std::string uuid(values[0].GetString(), values[0].GetStringLength());
      // The Store can be ahead of the index during an ordinary write.
      const auto* posting = ids->get_bitmap(uuid);
      if (!uuid.empty() && posting && posting->Isset(offset)) {
        roots.emplace(*uri, ItemDeclaration{std::move(uuid), offset});
      }
    }
  } else if (!point_read) {
    std::unordered_map<uint32_t, std::string> declared;
    ids->visit_postings([&](const std::string& uuid, const Bitmap& posting) {
      if (uuid.empty()) return;
      offsets.clear();
      posting.get_set_list(offsets);
      for (auto n : offsets) if (account->Isset(n) && l0->Isset(n)) declared.emplace(n, uuid);
    });
    if (declared.empty()) return render(groups, options, req.query.empty());
    visit_paths([&](const std::string& uri, const Bitmap& posting) {
      offsets.clear();
      posting.get_set_list(offsets);
      for (auto n : offsets) {
        const auto root = declared.find(n);
        if (root != declared.end()) roots.emplace(uri, ItemDeclaration{root->second, n});
        if (candidates->Isset(n)) member_paths.emplace(n, &uri);
      }
      return true;
    });
  }
  if (roots.empty()) return render(groups, options, req.query.empty());
  VectorRecallRequest request{
      .dense_vector = req.query.empty() ? nullptr : req.query.data(),
      .topk = 0,
      .bitmap = candidates,
      .sparse_terms = req.sparse_raw_terms.empty() ? nullptr : &req.sparse_raw_terms,
      .sparse_values = req.sparse_values.empty() ? nullptr : &req.sparse_values};
  vector_index_->visit_scores(request, [&](size_t, uint64_t label, uint32_t offset, float score) {
    auto member = member_paths.find(offset);
    if (member == member_paths.end() || !std::isfinite(score)) return;
    const auto* uri = member->second;
    std::string_view path(*uri);
    while (!path.empty()) {
      auto root = roots.find(path);
      if (root != roots.end() && (!matches || matches(root->second, offset))) {
        auto& group = root->second.group;
        if (group == kNoItemGroup) {
          group = groups.size();
          groups.push_back({&*root, 0, 0, {}});
        }
        groups[group].add({score, label, uri}, options.sum);
      }
      const auto slash = path.rfind('/');
      if (slash == std::string_view::npos) break;
      path = path.substr(0, slash);
    }
  });
  return render(groups, options, req.query.empty());
}

}  // namespace vectordb
