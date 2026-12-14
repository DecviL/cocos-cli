#include "../SceneHost.h"
#include "cocos/base/Agent.h"
#include "cocos/core/Root.h"
#include "cocos/scene/RenderWindow.h"
#import "cocos/renderer/gfx-metal/MTLDevice.h"
#import "cocos/renderer/gfx-metal/MTLGPUObjects.h"
#import "cocos/renderer/gfx-metal/MTLQueue.h"
#import "cocos/renderer/gfx-metal/MTLSwapchain.h"
#import "cocos/renderer/gfx-metal/MTLTexture.h"
#import <IOSurface/IOSurface.h>
#include <mach/mach.h>
#include <servers/bootstrap.h>
#include <unistd.h>
#include <cerrno>
#include <stdexcept>

namespace pink {
namespace {
struct FrameSlot : FrameLease {
    IOSurfaceRef surface = nullptr;
    id<MTLTexture> texture = nil;
    mach_port_t port = MACH_PORT_NULL;

    void discard() {
        [texture release];
        texture = nil;
        if (port) mach_port_deallocate(mach_task_self(), port);
        port = MACH_PORT_NULL;
        if (surface) CFRelease(surface);
        surface = nullptr;
    }
    ~FrameSlot() { discard(); }
};
FramePool<FrameSlot> slots;
uint64_t nextSequence = 1;

void allocate(FrameSlot &slot, id<MTLTexture> source) {
    slot.discard();
    NSDictionary *properties = @{
        (id)kIOSurfaceWidth: @(source.width), (id)kIOSurfaceHeight: @(source.height),
        (id)kIOSurfaceBytesPerElement: @4, (id)kIOSurfacePixelFormat: @((uint32_t)'BGRA'),
    };
    slot.surface = IOSurfaceCreate((CFDictionaryRef)properties);
    if (!slot.surface) throw std::runtime_error("Could not allocate shared scene surface");
    auto *desc = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:source.pixelFormat
                     width:source.width height:source.height mipmapped:NO];
    slot.texture = [source.device newTextureWithDescriptor:desc iosurface:slot.surface plane:0];
    if (!slot.texture) throw std::runtime_error("Could not create shared scene texture");
    slot.port = IOSurfaceCreateMachPort(slot.surface);
    if (!MACH_PORT_VALID(slot.port)) throw std::runtime_error("Could not export shared scene surface");
}

mach_port_t workbenchPort() {
    mach_port_t port = MACH_PORT_NULL;
    const char *service = std::getenv("PINK_SCENE_MACH_SERVICE");
    if (!service || bootstrap_look_up(bootstrap_port, service, &port) != KERN_SUCCESS)
        throw std::runtime_error("Native scene workbench port is unavailable");
    return port;
}

void sendSurface(mach_port_t port) {
    static const mach_port_t destination = workbenchPort();
    struct {
        mach_msg_header_t header;
        mach_msg_body_t body;
        mach_msg_port_descriptor_t surface;
    } message{};
    message.header.msgh_bits = MACH_MSGH_BITS_COMPLEX | MACH_MSGH_BITS(MACH_MSG_TYPE_COPY_SEND, 0);
    message.header.msgh_size = sizeof(message);
    message.header.msgh_remote_port = destination;
    message.body.msgh_descriptor_count = 1;
    message.surface.name = port;
    message.surface.disposition = MACH_MSG_TYPE_COPY_SEND;
    message.surface.type = MACH_MSG_PORT_DESCRIPTOR;
    auto status = mach_msg(&message.header, MACH_SEND_MSG | MACH_SEND_TIMEOUT, sizeof(message), 0, MACH_PORT_NULL, 0, MACH_PORT_NULL);
    if (status != MACH_MSG_SUCCESS) throw std::runtime_error("Could not send shared scene surface");
}
} // namespace

void sendMessage(const std::string &message) {
    const std::string line = message + "\n";
    size_t offset = 0;
    while (offset < line.size()) {
        ssize_t written = write(3, line.data() + offset, line.size() - offset);
        if (written < 0 && errno == EINTR) continue;
        if (written <= 0) throw std::runtime_error("Scene renderer disconnected");
        offset += static_cast<size_t>(written);
    }
}

static id<MTLTexture> sourceTexture(cc::gfx::Texture *target) {
    if (target) {
        while (auto *agent = dynamic_cast<cc::Agent<cc::gfx::Texture> *>(target)) target = agent->getActor();
        auto *metal = dynamic_cast<cc::gfx::CCMTLTexture *>(target);
        if (!metal) throw std::runtime_error("Native scene target requires Metal");
        return metal->getMTLTexture();
    }
    auto *window = cc::Root::getInstance()->getMainWindow();
    if (!window) return nil;
    auto *swapchain = window->getSwapchain();
    while (auto *agent = dynamic_cast<cc::Agent<cc::gfx::Swapchain> *>(swapchain)) swapchain = agent->getActor();
    auto *metal = dynamic_cast<cc::gfx::CCMTLSwapchain *>(swapchain);
    if (!metal) throw std::runtime_error("Native scene swapchain requires Metal");
    return metal->currentDrawable().texture;
}

void publishFrame(const std::string &view, uint64_t frame, cc::gfx::Texture *target) {
    id<MTLTexture> source = sourceTexture(target);
    if (!source) return;
    if (auto *available = slots.acquire(view)) {
        auto &slot = *available;
        if (!slot.texture || slot.texture.width != source.width || slot.texture.height != source.height) allocate(slot, source);
        // The scene's submitted draw and our blit use the same queue, before the drawable is presented.
        auto *queue = static_cast<cc::gfx::CCMTLQueue *>(cc::gfx::CCMTLDevice::getInstance()->getQueue());
        id<MTLCommandBuffer> copy = [queue->gpuQueueObj()->mtlCommandQueue commandBuffer];
        id<MTLBlitCommandEncoder> blit = [copy blitCommandEncoder];
        [blit copyFromTexture:source sourceSlice:0 sourceLevel:0 sourceOrigin:MTLOriginMake(0, 0, 0)
                   sourceSize:MTLSizeMake(source.width, source.height, 1) toTexture:slot.texture
             destinationSlice:0 destinationLevel:0 destinationOrigin:MTLOriginMake(0, 0, 0)];
        // On Intel Macs Metal may keep a separate GPU copy of a managed IOSurface.
        if (slot.texture.storageMode == MTLStorageModeManaged) [blit synchronizeResource:slot.texture];
        [blit endEncoding];
        [copy commit];
        [copy waitUntilCompleted];
        if (copy.status != MTLCommandBufferStatusCompleted) throw std::runtime_error("Metal scene frame copy failed");
        slot.sequence = nextSequence++;
        sendSurface(slot.port);
        sendMessage("{\"type\":\"frame\",\"view\":\"" + view + "\",\"seq\":" + std::to_string(slot.sequence) + ",\"width\":" + std::to_string(source.width) +
            ",\"frame\":" + std::to_string(frame) +
            ",\"height\":" + std::to_string(source.height) + ",\"pixelFormat\":\"bgra\",\"handle\":\"" + std::to_string(IOSurfaceGetID(slot.surface)) + "\"}");
    }
}

void releaseFrame(uint64_t sequence) {
    slots.release(sequence);
}

void retireFrames(const std::string &view) {
    slots.retire(view);
}

void trimGraphicsMemory() {}
} // namespace pink
