#pragma once
#include <functional>

namespace vectordb {

using offset_filter_t = std::function<bool(uint32_t)>;

}
