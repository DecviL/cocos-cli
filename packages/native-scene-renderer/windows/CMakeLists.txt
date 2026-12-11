cmake_minimum_required(VERSION 3.20)
project(PinKSceneHost LANGUAGES C CXX ASM)

if(NOT WIN32 OR NOT CMAKE_SIZEOF_VOID_P EQUAL 8)
    message(FATAL_ERROR "PinKSceneHost requires 64-bit Windows")
endif()
set(CC_USE_GLES3 ON)
include(../engine.cmake)

add_executable(PinKSceneHost WIN32 ../SceneApplication.cpp SceneHost.cpp SharedFrame.cpp)
target_link_libraries(PinKSceneHost PRIVATE cocos_engine d3d11 dxgi bcrypt)
target_compile_definitions(PinKSceneHost PRIVATE NOMINMAX WIN32_LEAN_AND_MEAN)
