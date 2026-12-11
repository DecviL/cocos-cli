cmake_minimum_required(VERSION 3.20)
project(PinKSceneHost LANGUAGES C CXX ASM OBJC OBJCXX)

set(CMAKE_OBJCXX_STANDARD 17)
include(../engine.cmake)
add_dependencies(cocos_engine genbindings)
# The engine exports this Xcode build setting as a link library.
if(NOT CMAKE_GENERATOR STREQUAL "Xcode")
    get_target_property(engine_libraries cocos_engine INTERFACE_LINK_LIBRARIES)
    list(REMOVE_ITEM engine_libraries "$(inherited)")
    set_property(TARGET cocos_engine PROPERTY INTERFACE_LINK_LIBRARIES "${engine_libraries}")
endif()

add_executable(PinKSceneHost ../SceneApplication.cpp SceneHost.mm SharedFrame.mm)
target_link_libraries(PinKSceneHost PRIVATE cocos_engine "-framework IOSurface" "-framework Metal" "-framework QuartzCore" "-framework AppKit")
