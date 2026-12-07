#pragma once

#include <functional>
#include "index/detail/scalar/filter/filter_ops.h"
#include "index/detail/scalar/filter/sort_ops.h"

namespace vectordb {

struct SearchContext {
  FilterOpBasePtr filter_op;
  SorterOpBasePtr sorter_op;
};

}  // namespace vectordb
