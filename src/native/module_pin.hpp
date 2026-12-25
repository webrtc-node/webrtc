#pragma once

#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#else
#include <dlfcn.h>
#endif

namespace webrtc_node {

// Node unloads an addon when the last environment using it exits, such as a Worker.
// Native threads (peer teardown, DNS lookups) can outlive that environment, so the
// code they run must stay mapped until the process ends.
inline void PinModule() noexcept {
#ifdef _WIN32
	static const wchar_t anchor = 0;
	HMODULE module = nullptr;
	GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_PIN,
	                   &anchor, &module);
#else
	static const char anchor = 0;
	Dl_info info;
	if (dladdr(&anchor, &info) != 0 && info.dli_fname)
		dlopen(info.dli_fname, RTLD_NOW | RTLD_NOLOAD | RTLD_NODELETE);
#endif
}

} // namespace webrtc_node
