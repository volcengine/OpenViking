#pragma once
#include <string>

namespace vectordb {

struct StorageOp {
  enum OpType {
    PUT_OP = 0,
    DELETE_OP = 1,
  };

  OpType type = PUT_OP;
  std::string key;
  std::string value;
};

}  // namespace vectordb
