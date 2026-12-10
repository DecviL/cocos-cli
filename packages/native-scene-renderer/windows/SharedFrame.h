#pragma once

#include <cstdint>
#include <string>

namespace pink {
void publishFrame();
void releaseFrame(uint64_t sequence);
void retireFrames();
void trimGraphicsMemory();
void sendMessage(const std::string &message);
}
