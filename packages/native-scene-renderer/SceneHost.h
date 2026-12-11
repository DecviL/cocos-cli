#pragma once

#include <cstddef>
#include <cstdint>
#include <string>

namespace pink {
void createSceneWindow(int width, int height);
void resizeSceneWindow(int width, int height);
void configureSceneRenderer();
void readCommands(std::string &pending);
bool fillRandomBytes(uint8_t *bytes, size_t length);
void publishFrame();
void releaseFrame(uint64_t sequence);
void retireFrames();
void trimGraphicsMemory();
void sendMessage(const std::string &message);
}
