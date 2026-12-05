// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
#include "persist_store.h"
#include "spdlog/spdlog.h"
#include <stdexcept>
#include <filesystem>
#include <memory>
#include "leveldb/write_batch.h"

namespace vectordb {
namespace {

std::string summarize_leveldb_status(const leveldb::Status& status) {
  // POSIX errors are formatted as "type: file context: system reason".
  // Keep the actionable ends while leaving the full context in server logs.
  const std::string message = status.ToString();
  const size_t type_separator = message.find(": ");
  if (type_separator == std::string::npos) {
    return "LevelDB error";
  }

  const size_t reason_separator = message.rfind(": ");
  if (reason_separator == type_separator) {
    return message.substr(0, type_separator);
  }
  return message.substr(0, type_separator + 2) +
         message.substr(reason_separator + 2);
}

}  // namespace

PersistStore::PersistStore(const std::string& path) {
  leveldb::Options options;
  options.create_if_missing = true;  // Create database if it doesn't exist
  std::error_code ec;
  std::filesystem::create_directories(path, ec);
  if (ec) {
    throw std::runtime_error(
        "PersistStore::PersistStore create_directories failed, path=" + path);
  }
  auto status = leveldb::DB::Open(options, path, &db_);
  if (!status.ok()) {
    SPDLOG_ERROR("Failed to open data db: {}", status.ToString());
    throw std::runtime_error(status.ToString());
  }
  SPDLOG_DEBUG("PersistStore init success, path: {}", path);
}
PersistStore::~PersistStore() {
  delete db_;
}

std::vector<std::string> PersistStore::get_data(
    const std::vector<std::string>& keys) {
  std::vector<std::string> values(keys.size());
  leveldb::ReadOptions options;
  const leveldb::Snapshot* snapshot = db_->GetSnapshot();
  options.snapshot = snapshot;

  for (size_t i = 0; i < keys.size(); ++i) {
    auto status = db_->Get(options, keys[i], &values[i]);
    if (!status.ok()) {
      if (!status.IsNotFound()) {
        SPDLOG_WARN("Failed to get data for key {}: {}", keys[i],
                    status.ToString());
      }
      continue;
    }
  }
  db_->ReleaseSnapshot(snapshot);
  return values;
}

leveldb::Status PersistStore::write_batch(leveldb::WriteBatch& batch) {
  if (reopen_required_.load()) {
    return leveldb::Status::IOError("Reopen required after an uncertain Store write");
  }
  leveldb::WriteOptions options;
  options.sync = true;
  auto status = db_->Write(options, &batch);
  if (!status.ok()) {
    // A WAL write may be recovered even though no rows were installed in the
    // live memtable. Do not allow later writes to pass this commit boundary.
    reopen_required_.store(true);
  }
  return status;
}

int PersistStore::put_data(const std::vector<std::string>& keys,
                           const std::vector<std::string>& values) {
  leveldb::WriteBatch batch;
  for (size_t i = 0; i < keys.size(); ++i) {
    batch.Put(keys[i], values[i]);
  }
  auto status = write_batch(batch);
  if (!status.ok()) {
    SPDLOG_WARN("Failed to put data db: {}", status.ToString());
    return -1;
  }
  return 0;
}

int PersistStore::delete_data(const std::vector<std::string>& keys) {
  leveldb::WriteBatch batch;
  for (const auto& key : keys) {
    batch.Delete(key);
  }
  auto status = write_batch(batch);
  if (!status.ok()) {
    SPDLOG_WARN("Failed to delete data db: {}", status.ToString());
    return -1;
  }
  return 0;
}

int PersistStore::clear_data() {
  leveldb::WriteBatch batch;
  leveldb::Iterator* it = db_->NewIterator(leveldb::ReadOptions());
  for (it->SeekToFirst(); it->Valid(); it->Next()) {
    batch.Delete(it->key().ToString());
  }
  auto status = write_batch(batch);
  if (!status.ok()) {
    SPDLOG_WARN("Failed to clear data db: {}", status.ToString());
    return -1;
  }
  return 0;
}

std::vector<std::pair<std::string, std::string>> PersistStore::seek_range(
    const std::string& start_key, const std::string& end_key) {
  std::vector<std::pair<std::string, std::string>> key_values;
  leveldb::Iterator* it = db_->NewIterator(leveldb::ReadOptions());
  for (it->Seek(start_key); it->Valid() && it->key().ToString() < end_key;
       it->Next()) {
    key_values.push_back({it->key().ToString(), it->value().ToString()});
  }
  if (!it->status().ok()) {
    SPDLOG_WARN("PersistStore::seek_range iterate error: {}",
                it->status().ToString());
  }
  delete it;
  return key_values;
}

std::vector<std::pair<std::string, std::string>>
PersistStore::seek_range_page(const std::string& start_key,
                              const std::string& end_key, size_t limit,
                              size_t max_bytes, bool start_exclusive) {
  std::vector<std::pair<std::string, std::string>> key_values;
  if (limit == 0 || max_bytes == 0) {
    return key_values;
  }
  size_t page_bytes = 0;
  std::unique_ptr<leveldb::Iterator> it(
      db_->NewIterator(leveldb::ReadOptions()));
  it->Seek(start_key);
  if (start_exclusive && it->Valid() && it->key().ToString() == start_key) {
    it->Next();
  }
  for (; it->Valid() && it->key().ToString() < end_key &&
         key_values.size() < limit;
       it->Next()) {
    const auto key = it->key();
    const auto value = it->value();
    const size_t item_bytes = key.size() + value.size();
    // Always admit one oversized row so pagination can make progress. Every
    // additional row must fit within the encoded-byte budget.
    if (!key_values.empty() &&
        (page_bytes >= max_bytes || item_bytes > max_bytes - page_bytes)) {
      break;
    }
    key_values.push_back({key.ToString(), value.ToString()});
    page_bytes += item_bytes;
  }
  if (!it->status().ok()) {
    throw std::runtime_error("PersistStore::seek_range_page iterate error: " +
                             it->status().ToString());
  }
  return key_values;
}

int PersistStore::exec_op(const std::vector<StorageOp>& ops) {
  leveldb::WriteBatch batch;
  for (const auto& op : ops) {
    if (op.type == StorageOp::PUT_OP) {
      batch.Put(op.key, op.value);
    } else if (op.type == StorageOp::DELETE_OP) {
      batch.Delete(op.key);
    } else {
      SPDLOG_WARN("Unknown op type: {}", static_cast<int>(op.type));
      continue;
    }
  }
  auto status = write_batch(batch);
  if (!status.ok()) {
    SPDLOG_WARN("Failed to exec op data db: {}", status.ToString());
    throw std::runtime_error("PersistStore::exec_op failed: " +
                             summarize_leveldb_status(status));
  }
  return 0;
}

}  // namespace vectordb
