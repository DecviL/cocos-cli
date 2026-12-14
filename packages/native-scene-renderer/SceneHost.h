#pragma once

#include <cstddef>
#include <cstdint>
#include <list>
#include <string>
#include <unordered_set>

namespace cc::gfx {
class Texture;
}

namespace pink {
void createSceneWindow(int width, int height);
void resizeSceneWindow(int width, int height);
void configureSceneRenderer();
void readCommands(std::string &pending);
bool fillRandomBytes(uint8_t *bytes, size_t length);
void sendMessage(const std::string &message);
// Each visible view owns up to two export textures. A slow window must not
// consume the other views' slots, even while the editor switches scenes.
template <typename Slot>
class FramePool {
public:
    Slot *acquire(const std::string &view) {
        int busy = 0;
        for (auto &slot : slots) {
            if (slot.view != view) continue;
            if (!slot.sequence) {
                waiting.erase(view);
                return &slot;
            }
            ++busy;
        }
        if (busy >= 2) {
            if (!view.empty()) waiting.insert(view);
            return nullptr;
        }
        waiting.erase(view);
        auto &slot = slots.emplace_back();
        slot.view = view;
        return &slot;
    }

    void release(uint64_t sequence) {
        for (auto it = slots.begin(); it != slots.end(); ++it) {
            if (it->sequence != sequence) continue;
            it->sequence = 0;
            if (waiting.erase(it->view)) {
                // Edit-mode scenes only draw on demand. Retry the missed draw
                // when the consumer returns a slot, not on every engine tick.
                sendMessage("{\"type\":\"redraw\",\"view\":\"" + it->view + "\"}");
            }
            if (it->retired) {
                it->discard();
                slots.erase(it);
            }
            return;
        }
    }

    void retire(const std::string &view) {
        if (view.empty()) waiting.clear();
        else waiting.erase(view);
        for (auto it = slots.begin(); it != slots.end();) {
            if (!view.empty() && it->view != view) {
                ++it;
            } else if (it->sequence) {
                it->retired = true;
                ++it;
            } else {
                it->discard();
                it = slots.erase(it);
            }
        }
    }

private:
    std::list<Slot> slots;
    std::unordered_set<std::string> waiting;
};

struct FrameLease {
    std::string view;
    uint64_t sequence = 0;
    bool retired = false;
};

void publishFrame(const std::string &view, uint64_t frame, cc::gfx::Texture *source);
void releaseFrame(uint64_t sequence);
void retireFrames(const std::string &view = {});
void trimGraphicsMemory();
}
