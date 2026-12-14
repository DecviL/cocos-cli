#include "../SceneHost.h"
#include "cocos/renderer/gfx-base/GFXDevice.h"
#include "cocos/renderer/gfx-base/GFXTexture.h"
#include "cocos/renderer/gfx-gles-common/eglw.h"
#include "cocos/renderer/gfx-gles-common/gles2w.h"
#include "cocos/renderer/gfx-gles-common/gles3w.h"
#include <d3d11.h>
#include <dxgi1_3.h>
#include <wrl/client.h>
#include <io.h>
#include <stdexcept>

using Microsoft::WRL::ComPtr;
namespace pink {
namespace {
struct FrameSlot : FrameLease {
    ComPtr<ID3D11Texture2D> target;
    ComPtr<IDXGIKeyedMutex> mutex;
    HANDLE shared = nullptr;
    GLuint texture = 0;
    GLuint framebuffer = 0;
    GLuint readTarget = 0;
    D3D11_TEXTURE2D_DESC desc{};
    void discard();
    ~FrameSlot() { if (shared) CloseHandle(shared); }
};
FramePool<FrameSlot> slots;
uint64_t nextSequence = 1;
ComPtr<ID3D11Query> completion;
bool adapterReported = false;

void check(HRESULT result, const char *operation) {
    if (FAILED(result)) throw std::runtime_error(std::string(operation) + " HRESULT=" + std::to_string(result));
}

void FrameSlot::discard() {
    if (framebuffer) glDeleteFramebuffers(1, &framebuffer);
    if (readTarget) glDeleteFramebuffers(1, &readTarget);
    if (texture) glDeleteTextures(1, &texture);
    readTarget = framebuffer = texture = 0;
    if (shared) { CloseHandle(shared); shared = nullptr; }
    target.Reset();
    mutex.Reset();
    desc = {};
}

void allocate(FrameSlot &slot, ID3D11Device *device, EGLDisplay display, UINT width, UINT height) {
    slot.discard();
    slot.desc.Width = width;
    slot.desc.Height = height;
    slot.desc.MipLevels = slot.desc.ArraySize = slot.desc.SampleDesc.Count = 1;
    slot.desc.Format = DXGI_FORMAT_R8G8B8A8_UNORM;
    slot.desc.Usage = D3D11_USAGE_DEFAULT;
    slot.desc.BindFlags = D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE;
    slot.desc.MiscFlags = D3D11_RESOURCE_MISC_SHARED_NTHANDLE | D3D11_RESOURCE_MISC_SHARED_KEYEDMUTEX;
    check(device->CreateTexture2D(&slot.desc, nullptr, &slot.target), "CreateTexture2D");
    ComPtr<IDXGIResource1> resource;
    check(slot.target.As(&resource), "IDXGIResource1");
    check(slot.target.As(&slot.mutex), "IDXGIKeyedMutex");
    check(resource->CreateSharedHandle(nullptr, DXGI_SHARED_RESOURCE_READ | DXGI_SHARED_RESOURCE_WRITE, nullptr, &slot.shared), "CreateSharedHandle");

    // EGL_ANGLE_image_d3d11_texture, from ANGLE's eglext_angle.h.
    constexpr EGLenum d3d11TextureAngle = 0x3484;
    auto image = eglCreateImageKHR(display, EGL_NO_CONTEXT, d3d11TextureAngle,
                                   reinterpret_cast<EGLClientBuffer>(slot.target.Get()), nullptr);
    if (image == EGL_NO_IMAGE_KHR) throw std::runtime_error("ANGLE could not import the shared scene texture");
    GLint boundTexture{}, drawFramebuffer{};
    glGetIntegerv(GL_TEXTURE_BINDING_2D, &boundTexture);
    glGetIntegerv(GL_DRAW_FRAMEBUFFER_BINDING, &drawFramebuffer);
    glGenTextures(1, &slot.texture);
    glBindTexture(GL_TEXTURE_2D, slot.texture);
    glEGLImageTargetTexture2DOES(GL_TEXTURE_2D, image);
    eglDestroyImageKHR(display, image);
    glGenFramebuffers(1, &slot.framebuffer);
    glBindFramebuffer(GL_DRAW_FRAMEBUFFER, slot.framebuffer);
    glFramebufferTexture2D(GL_DRAW_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, slot.texture, 0);
    const GLenum status = glCheckFramebufferStatus(GL_DRAW_FRAMEBUFFER);
    glBindFramebuffer(GL_DRAW_FRAMEBUFFER, drawFramebuffer);
    glBindTexture(GL_TEXTURE_2D, boundTexture);
    if (status != GL_FRAMEBUFFER_COMPLETE) throw std::runtime_error("Incomplete shared scene framebuffer");
}
} // namespace

// Descriptor pipe is inherited only by our child process. Project script output is on stdout/stderr.
void sendMessage(const std::string &message) {
    const std::string line = message + "\n";
    int written = _write(3, line.data(), static_cast<unsigned>(line.size()));
    if (written < 0 || static_cast<size_t>(written) != line.size()) throw std::runtime_error("Scene renderer disconnected");
}

void publishFrame(const std::string &view, uint64_t frame, cc::gfx::Texture *source) {
    auto *slot = slots.acquire(view);
    if (!slot) return;
    EGLAttrib eglDevice{}, devicePointer{};
    auto display = eglGetCurrentDisplay();
    if (!eglCreateImageKHR || !eglDestroyImageKHR || !glEGLImageTargetTexture2DOES || !eglQueryDisplayAttribEXT || !eglQueryDeviceAttribEXT ||
        !eglQueryDisplayAttribEXT(display, EGL_DEVICE_EXT, &eglDevice) ||
        !eglQueryDeviceAttribEXT(reinterpret_cast<EGLDeviceEXT>(eglDevice), EGL_D3D11_DEVICE_ANGLE, &devicePointer) ||
        !devicePointer) throw std::runtime_error("The native scene requires ANGLE with a D3D11 device");
    auto *device = reinterpret_cast<ID3D11Device *>(devicePointer);
    if (!adapterReported) {
        ComPtr<IDXGIDevice> dxgi;
        ComPtr<IDXGIAdapter> adapter;
        DXGI_ADAPTER_DESC info{};
        check(device->QueryInterface(IID_PPV_ARGS(&dxgi)), "Query graphics adapter");
        check(dxgi->GetAdapter(&adapter), "Get graphics adapter");
        check(adapter->GetDesc(&info), "Describe graphics adapter");
        sendMessage("{\"type\":\"adapter\",\"vendor\":" + std::to_string(info.VendorId) +
            ",\"device\":" + std::to_string(info.DeviceId) + "}");
        adapterReported = true;
    }
    ComPtr<ID3D11DeviceContext> context;
    device->GetImmediateContext(&context);
    EGLint width{}, height{};
    if (source) {
        width = static_cast<EGLint>(source->getWidth());
        height = static_cast<EGLint>(source->getHeight());
        if (!source->getGLTextureHandle()) return;
    } else {
        const auto surface = eglGetCurrentSurface(EGL_DRAW);
        if (!eglQuerySurface(display, surface, EGL_WIDTH, &width) || !eglQuerySurface(display, surface, EGL_HEIGHT, &height)) return;
    }
    if (width <= 0 || height <= 0) return;
    if (!slot->target || slot->desc.Width != static_cast<UINT>(width) || slot->desc.Height != static_cast<UINT>(height))
        allocate(*slot, device, display, width, height);
    if (!completion) {
        const D3D11_QUERY_DESC query{D3D11_QUERY_EVENT, 0};
        check(device->CreateQuery(&query, &completion), "Create frame completion query");
    }
    HRESULT lock = slot->mutex->AcquireSync(0, 0);
    if (lock == WAIT_TIMEOUT) return;
    if (lock != S_OK) throw std::runtime_error("Shared scene texture mutex unavailable");
    // Read the composed target explicitly. The last camera can belong to
    // another scene and its framebuffer may already have been unbound.
    GLint readFramebuffer{}, drawFramebuffer{};
    glGetIntegerv(GL_READ_FRAMEBUFFER_BINDING, &readFramebuffer);
    glGetIntegerv(GL_DRAW_FRAMEBUFFER_BINDING, &drawFramebuffer);
    const GLboolean scissor = glIsEnabled(GL_SCISSOR_TEST);
    if (scissor) glDisable(GL_SCISSOR_TEST);
    if (source && !slot->readTarget) glGenFramebuffers(1, &slot->readTarget);
    glBindFramebuffer(GL_READ_FRAMEBUFFER, source ? slot->readTarget : 0);
    if (source) glFramebufferTexture2D(GL_READ_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, source->getGLTextureHandle(), 0);
    glBindFramebuffer(GL_DRAW_FRAMEBUFFER, slot->framebuffer);
    glBlitFramebuffer(0, 0, width, height, 0, 0, width, height, GL_COLOR_BUFFER_BIT, GL_NEAREST);
    if (source) glFramebufferTexture2D(GL_READ_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, 0, 0);
    glBindFramebuffer(GL_READ_FRAMEBUFFER, readFramebuffer);
    glBindFramebuffer(GL_DRAW_FRAMEBUFFER, drawFramebuffer);
    if (scissor) glEnable(GL_SCISSOR_TEST);
    glFlush();
    check(slot->mutex->ReleaseSync(0), "Release frame mutex");
    context->End(completion.Get());
    context->Flush();
    HRESULT result;
    const auto start = GetTickCount64();
    while ((result = context->GetData(completion.Get(), nullptr, 0, 0)) == S_FALSE) {
        if (GetTickCount64() - start > 3000) throw std::runtime_error("Native scene GPU timed out");
        SwitchToThread();
    }
    check(result, "Complete scene frame");
    slot->sequence = nextSequence++;
    sendMessage("{\"type\":\"frame\",\"view\":\"" + view + "\",\"seq\":" + std::to_string(slot->sequence) +
        ",\"frame\":" + std::to_string(frame) +
        ",\"width\":" + std::to_string(width) + ",\"height\":" + std::to_string(height) +
        ",\"pixelFormat\":\"rgba\",\"handle\":\"" + std::to_string(reinterpret_cast<uintptr_t>(slot->shared)) + "\"}");
}

void releaseFrame(uint64_t sequence) {
    slots.release(sequence);
}

void retireFrames(const std::string &view) {
    slots.retire(view);
}

void trimGraphicsMemory() {
    HEAP_OPTIMIZE_RESOURCES_INFORMATION heap{HEAP_OPTIMIZE_RESOURCES_CURRENT_VERSION, 0};
    HeapSetInformation(nullptr, HeapOptimizeResources, &heap, sizeof(heap));
    const auto display = eglGetCurrentDisplay();
    EGLAttrib eglDevice{}, devicePointer{};
    if (display == EGL_NO_DISPLAY || !eglQueryDisplayAttribEXT || !eglQueryDeviceAttribEXT ||
        !eglQueryDisplayAttribEXT(display, EGL_DEVICE_EXT, &eglDevice) ||
        !eglQueryDeviceAttribEXT(reinterpret_cast<EGLDeviceEXT>(eglDevice), EGL_D3D11_DEVICE_ANGLE, &devicePointer) ||
        !devicePointer) return;
    auto *device = reinterpret_cast<ID3D11Device *>(devicePointer);
    ComPtr<IDXGIDevice3> dxgi;
    if (SUCCEEDED(device->QueryInterface(IID_PPV_ARGS(&dxgi)))) {
        glFlush();
        dxgi->Trim();
    }
}
} // namespace pink
