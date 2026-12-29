// Native Windows installer update banner for the NSIS silent update handoff.
//
// electron-updater starts the installer with `--updated /S --force-run` when
// the user confirms "Install and restart" (desktop/updater.ts). The installer
// include (desktop/installer/installer.nsh) calls InstallerStartUpdateBanner,
// which spawns a small rundll32 process that belongs to a private Job Object:
// the card lives in its own process (working directory System32, so the
// install directory can be renamed/replaced) and dies with the installer via
// JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE — no IPC with the installer is needed.
//
// Built as a 32-bit DLL with static CRT by desktop/installer/build.mjs, because
// NSIS is a 32-bit process and extracts it into $PLUGINSDIR at runtime.
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#define UNICODE
#include <windows.h>
#include <shellapi.h>
#include <dwmapi.h>
#include <objidl.h>
#include <gdiplus.h>
#include <memory>
#include <new>
#include <string>
#include "update-banner-window.h"

namespace {
struct Launch {
    std::wstring command;
    std::wstring program;
    std::wstring directory;
    HANDLE job;
    HMODULE module;
};

// Process creation can involve security software. The installer never joins this thread.
DWORD WINAPI LaunchWorker(void* data) {
    std::unique_ptr<Launch> launch(static_cast<Launch*>(data));
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    SIZE_T bytes = 0;
    InitializeProcThreadAttributeList(nullptr, 1, 0, &bytes);
    auto* attributes = static_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(HeapAlloc(GetProcessHeap(), 0, bytes));
    bool started = false;
    if (attributes &&
            SetInformationJobObject(launch->job, JobObjectExtendedLimitInformation, &limits, sizeof(limits)) &&
            InitializeProcThreadAttributeList(attributes, 1, 0, &bytes)) {
        if (UpdateProcThreadAttribute(attributes, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST, &launch->job, sizeof(HANDLE),
                nullptr, nullptr)) {
            STARTUPINFOEXW startup{};
            startup.StartupInfo.cb = sizeof(startup);
            startup.lpAttributeList = attributes;
            PROCESS_INFORMATION process{};
            started = CreateProcessW(launch->program.c_str(), &launch->command[0], nullptr, nullptr, FALSE,
                EXTENDED_STARTUPINFO_PRESENT, nullptr, launch->directory.c_str(), &startup.StartupInfo,
                &process) != FALSE;
            if (started) {
                CloseHandle(process.hThread);
                CloseHandle(process.hProcess);
            }
        }
        DeleteProcThreadAttributeList(attributes);
    }
    if (attributes) HeapFree(GetProcessHeap(), 0, attributes);
    CloseHandle(launch->job);
    FreeLibrary(launch->module);
    return 0;
}

INT_PTR CALLBACK BannerDialog(HWND window, UINT message, WPARAM, LPARAM) {
    if (message == WM_CLOSE) {
        DestroyWindow(window);
        return TRUE;
    }
    if (message == WM_DESTROY) {
        PostQuitMessage(0);
        return TRUE;
    }
    return FALSE;
}
}  // namespace

// The shell host is a member of a private job from its first instruction. Parent exit
// terminates even a stuck window, without a child-to-installer IPC or acknowledgment.
extern "C" __declspec(dllexport) HANDLE __cdecl InstallerStartUpdateBanner(LPCWSTR installer, LPCWSTR theme,
        int language, LPCWSTR text) noexcept {
    try {
        if (!installer || !theme || !text) return nullptr;
        // Take a reference for the worker thread and release it there, rather
        // than pinning: the installer must be able to delete this DLL from
        // $PLUGINSDIR after the banner's process is gone.
        HMODULE module{};
        if (!GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS,
                reinterpret_cast<LPCWSTR>(&LaunchWorker), &module))
            return nullptr;
        wchar_t dll[MAX_PATH]{}, system[MAX_PATH]{};
        const DWORD length = GetModuleFileNameW(module, dll, ARRAYSIZE(dll));
        const UINT sysLength = GetSystemDirectoryW(system, ARRAYSIZE(system));
        if (!length || length >= ARRAYSIZE(dll) || !sysLength || sysLength >= ARRAYSIZE(system)) {
            FreeLibrary(module);
            return nullptr;
        }
        auto launch = std::make_unique<Launch>();
        launch->module = module;
        // An inherited installation directory would prevent its rename while the banner is alive.
        launch->directory = system;
        launch->program = std::wstring(system) + L"\\rundll32.exe";
        // Rundll32 resolves the W-suffixed export and passes Unicode only when
        // the entry name on the command line has no W suffix.
        launch->command = L"\"" + launch->program + L"\" \"" + dll + L"\",ShowUpdateBanner \"" + installer +
            L"\" " + std::to_wstring(language) + L" " + theme + L" " + text;
        HANDLE owner = CreateJobObjectW(nullptr, nullptr);
        if (!owner) {
            FreeLibrary(module);
            return nullptr;
        }
        if (!DuplicateHandle(GetCurrentProcess(), owner, GetCurrentProcess(), &launch->job, 0, FALSE,
                DUPLICATE_SAME_ACCESS)) {
            FreeLibrary(module);
            CloseHandle(owner);
            return nullptr;
        }
        auto* args = launch.release();
        HANDLE thread = CreateThread(nullptr, 0, LaunchWorker, args, 0, nullptr);
        if (thread) {
            CloseHandle(thread);
            return owner;
        }
        FreeLibrary(module);
        CloseHandle(owner);
        CloseHandle(args->job);
        delete args;
    } catch (const std::bad_alloc&) {
        // A missing banner never changes the installation result.
    }
    return nullptr;
}

// Ends the card before electron-builder relaunches the app and waits for the
// job's process to be gone, so NSIS can delete $PLUGINSDIR\update-banner.dll
// (closing the job alone kills the child asynchronously and the delete races it).
extern "C" __declspec(dllexport) void __cdecl InstallerStopUpdateBanner(HANDLE job) noexcept {
    if (!job) return;
    TerminateJobObject(job, 0);
    WaitForSingleObject(job, 1000);
    CloseHandle(job);
}

#if defined(_M_IX86)
#pragma comment(linker, "/EXPORT:ShowUpdateBannerW=_ShowUpdateBannerW@16")
#else
#pragma comment(linker, "/EXPORT:ShowUpdateBannerW")
#endif
extern "C" void CALLBACK ShowUpdateBannerW(HWND, HINSTANCE instance, LPWSTR raw, int) {
    SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX | SEM_NOOPENFILEERRORBOX);
    if (!raw || *raw != L'"') return;
    wchar_t* end = wcschr(raw + 1, L'"');
    if (!end || end[1] != L' ') return;
    *end = 0;
    const wchar_t* installer = raw + 1;
    wchar_t* theme{};
    const long language = wcstol(end + 2, &theme, 10);
    if (*theme != L' ') return;
    wchar_t* text = wcschr(++theme, L' ');
    if (!text) return;
    *text++ = 0;
    const bool dark = wcscmp(theme, L"dark") == 0;
    wchar_t locale[LOCALE_NAME_MAX_LENGTH]{};
    LCIDToLocaleName(MAKELCID(language, SORT_DEFAULT), locale, ARRAYSIZE(locale), 0);
    const wchar_t* localeName = locale[0] ? locale : L"en-US";
#pragma warning(push)
#pragma warning(disable: 4191)
    const auto setDpi = reinterpret_cast<decltype(&SetThreadDpiAwarenessContext)>(
        GetProcAddress(GetModuleHandleW(L"user32.dll"), "SetThreadDpiAwarenessContext"));
#pragma warning(pop)
    if (setDpi) setDpi(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    struct {
        DLGTEMPLATE dialog;
        WORD menu, cls, title;
    } layout{};
    layout.dialog.style = WS_POPUP | WS_CLIPCHILDREN | DS_CENTER | DS_MODALFRAME;
    layout.dialog.dwExtendedStyle = WS_EX_APPWINDOW;
    layout.dialog.cx = 180;
    layout.dialog.cy = 50;
    HWND window = CreateDialogIndirectParamW(instance, &layout.dialog, nullptr, BannerDialog, 0);
    if (!window) return;
    SetWindowTextW(window, update_banner::titleText);
    const DWORD style = WS_CHILD | WS_VISIBLE;
    HWND image = CreateWindowW(L"STATIC", L"", style | SS_ICON, 0, 0, 0, 0, window,
        reinterpret_cast<HMENU>(static_cast<INT_PTR>(update_banner::iconId)), instance, nullptr);
    HWND title = CreateWindowW(L"STATIC", L"", style, 0, 0, 0, 0, window,
        reinterpret_cast<HMENU>(static_cast<INT_PTR>(update_banner::titleId)), instance, nullptr);
    HWND label = CreateWindowW(L"STATIC", text, style, 0, 0, 0, 0, window,
        reinterpret_cast<HMENU>(static_cast<INT_PTR>(update_banner::bodyId)), instance, nullptr);
    if (!image || !title || !label) {
        DestroyWindow(window);
        return;
    }
    HICON large{}, smallIcon{};
    ExtractIconExW(installer, 0, &large, &smallIcon, 1);
    SendMessageW(image, STM_SETICON, reinterpret_cast<WPARAM>(large), 0);
    SendMessageW(window, WM_SETICON, ICON_BIG, reinterpret_cast<LPARAM>(large));
    SendMessageW(window, WM_SETICON, ICON_SMALL, reinterpret_cast<LPARAM>(smallIcon));
    Gdiplus::GdiplusStartupInput input;
    ULONG_PTR token = 0;
    const bool gdiplus = Gdiplus::GdiplusStartup(&token, &input, nullptr) == Gdiplus::Ok;
    const update_banner::Palette palette{
        dark ? RGB(21, 21, 23) : RGB(255, 255, 255),
        dark ? RGB(255, 255, 255) : RGB(15, 17, 21),
        dark ? RGB(48, 48, 52) : RGB(233, 236, 242),
        dark ? RGB(255, 255, 255) : RGB(15, 17, 21),
        dark,
    };
    InstallerStyleBanner(window, text, localeName, L"Microsoft YaHei UI", 14, palette, gdiplus);
    if (GetPropW(window, update_banner::stateKey)) {
        ShowWindow(window, SW_SHOWNOACTIVATE);
        MSG message{};
        while (GetMessageW(&message, nullptr, 0, 0) > 0) {
            TranslateMessage(&message);
            DispatchMessageW(&message);
        }
    }
    if (IsWindow(window)) DestroyWindow(window);
    if (gdiplus) Gdiplus::GdiplusShutdown(token);
    if (large) DestroyIcon(large);
    if (smallIcon) DestroyIcon(smallIcon);
}
