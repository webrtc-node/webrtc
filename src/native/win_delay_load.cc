#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <delayimp.h>
#include <cstring>

// Resolve Node-API imports from the host even when the executable was renamed.
static FARPROC WINAPI ResolveNode(unsigned event, PDelayLoadInfo info) {
	if (event != dliNotePreLoadLibrary || _stricmp(info->szDll, "node.exe") != 0)
		return nullptr;
	HMODULE host = GetModuleHandleW(L"node.dll");
	return reinterpret_cast<FARPROC>(host ? host : GetModuleHandleW(nullptr));
}

decltype(__pfnDliNotifyHook2) __pfnDliNotifyHook2 = ResolveNode;
