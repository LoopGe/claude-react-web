#pragma once
#include <windows.h>
#include <dwmapi.h>
#include <objidl.h>
#include <gdiplus.h>
#include <algorithm>
#include <cmath>
#include <new>
#include "update-banner-text.h"

namespace update_banner {
constexpr wchar_t stateKey[] = L"CrwUpdateBanner.State";
constexpr wchar_t titleText[] = L"Claude React Web";
constexpr int iconId = 0xffff, titleId = 76, bodyId = 1030;
constexpr UINT_PTR timerId = 1;
constexpr UINT timerIntervalMs = 16;
// One leg of the indeterminate slide. CSS `ease-in-out` is approximated by a
// cosine ease; a full round trip is two legs (forward, back).
constexpr ULONGLONG slideLegMs = 1600;
constexpr double thumbFraction = 0.34;
constexpr double pi = 3.14159265358979323846;

struct Style {
    DLGPROC previous;
    HBRUSH brush;
    HFONT font;
    HFONT titleFont;
    update_banner::Palette palette;
    HBITMAP bitmap;
    RECT bar{};
    UINT_PTR timer{};
    bool animate{};
    bool smooth{};
    ULONGLONG started{};
};

// DWM keeps its shadow and rounded corners while WM_NCCALCSIZE hides the caption.
inline void ApplyDwmFrame(HWND window) {
    SetWindowLongW(window, GWL_STYLE, GetWindowLongW(window, GWL_STYLE) | WS_THICKFRAME | WS_CAPTION);
    const DWMNCRENDERINGPOLICY policy = DWMNCRP_ENABLED;
    if (FAILED(DwmSetWindowAttribute(window, DWMWA_NCRENDERING_POLICY, &policy, sizeof(policy)))) return;
    const DWORD rounded = 2;
    // Windows 10 does not know the Windows 11 corner preference attribute (33).
    DwmSetWindowAttribute(window, 33, &rounded, sizeof(rounded));
    const MARGINS margins = {1, 1, 1, 1};
    DwmExtendFrameIntoClientArea(window, &margins);
    SetWindowPos(window, nullptr, 0, 0, 0, 0,
        SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED);
}

inline void AddRoundedRect(Gdiplus::GraphicsPath& path, const Gdiplus::RectF& rect, float radius) {
    const float diameter = radius * 2;
    path.AddArc(rect.X, rect.Y, diameter, diameter, 180, 90);
    path.AddArc(rect.GetRight() - diameter, rect.Y, diameter, diameter, 270, 90);
    path.AddArc(rect.GetRight() - diameter, rect.GetBottom() - diameter, diameter, diameter, 0, 90);
    path.AddArc(rect.X, rect.GetBottom() - diameter, diameter, diameter, 90, 90);
    path.CloseFigure();
}

inline void FillRoundedRect(HDC dc, const RECT& rect, int radius, COLORREF color, bool smooth) {
    if (!smooth) {
        HBRUSH brush = CreateSolidBrush(color);
        FillRect(dc, &rect, brush);
        DeleteObject(brush);
        return;
    }
    Gdiplus::Graphics graphics(dc);
    graphics.SetSmoothingMode(Gdiplus::SmoothingModeAntiAlias);
    Gdiplus::SolidBrush brush(Gdiplus::Color(255, GetRValue(color), GetGValue(color), GetBValue(color)));
    Gdiplus::GraphicsPath path;
    const Gdiplus::RectF bounds(static_cast<float>(rect.left), static_cast<float>(rect.top),
        static_cast<float>(rect.right - rect.left), static_cast<float>(rect.bottom - rect.top));
    AddRoundedRect(path, bounds, static_cast<float>(radius));
    graphics.FillPath(&brush, &path);
}

// Draws the indeterminate bar into the caller's offscreen DC (a single BitBlt
// then publishes the whole card, so a frame never shows a cleared bar).
inline void PaintProgress(HDC offscreen, const Style* state) {
    const int width = state->bar.right - state->bar.left;
    const int height = state->bar.bottom - state->bar.top;
    if (width <= 0 || height <= 0) return;
    const int radius = std::max(1, height / 2);
    FillRoundedRect(offscreen, state->bar, radius, state->palette.track, state->smooth);
    const int thumbWidth = std::max(height, static_cast<int>(width * thumbFraction));
    const int travel = width - thumbWidth;
    int offset = travel / 2;
    if (state->animate && state->started != 0) {
        const ULONGLONG elapsed = GetTickCount64() - state->started;
        const ULONGLONG leg = elapsed / slideLegMs;
        double progress = static_cast<double>(elapsed % slideLegMs) / static_cast<double>(slideLegMs);
        if ((leg & 1) != 0) progress = 1 - progress;
        const double eased = 0.5 - 0.5 * std::cos(progress * pi);
        offset = static_cast<int>(std::lround(travel * eased));
    }
    const RECT thumbRect{state->bar.left + offset, state->bar.top, state->bar.left + offset + thumbWidth,
        state->bar.bottom};
    FillRoundedRect(offscreen, thumbRect, radius, state->palette.thumb, state->smooth);
}

inline INT_PTR CALLBACK DialogProc(HWND window, UINT message, WPARAM wp, LPARAM lp) {
    auto* state = static_cast<Style*>(GetPropW(window, stateKey));
    if (message == WM_NCCALCSIZE && wp) {
        SetWindowLongPtrW(window, DWLP_MSGRESULT, 0);
        return TRUE;
    }
    // Static labels pass pointer hits to the dialog; let Windows own the move loop.
    if (message == WM_NCHITTEST) {
        SetWindowLongPtrW(window, DWLP_MSGRESULT, HTCAPTION);
        return TRUE;
    }
    if (message == WM_ERASEBKGND) return TRUE;
    if (message == WM_PAINT) {
        PAINTSTRUCT paint{};
        HDC dc = BeginPaint(window, &paint);
        RECT bounds{};
        GetClientRect(window, &bounds);
        if (state != nullptr) {
            const int width = bounds.right - bounds.left;
            const int height = bounds.bottom - bounds.top;
            HDC memory = CreateCompatibleDC(dc);
            HBITMAP buffer = width > 0 && height > 0 ? CreateCompatibleBitmap(dc, width, height) : nullptr;
            if (memory && buffer) {
                HGDIOBJ old = SelectObject(memory, buffer);
                FillRect(memory, &bounds, state->brush);
                if (state->bar.right > state->bar.left) PaintProgress(memory, state);
                BitBlt(dc, bounds.left, bounds.top, width, height, memory, 0, 0, SRCCOPY);
                SelectObject(memory, old);
            }
            if (buffer) DeleteObject(buffer);
            if (memory) DeleteDC(memory);
        }
        EndPaint(window, &paint);
        return TRUE;
    }
    if (message == WM_CTLCOLORDLG || message == WM_CTLCOLORSTATIC) {
        if (state != nullptr) {
            const auto dc = reinterpret_cast<HDC>(wp);
            SetTextColor(dc, state->palette.foreground);
            SetBkColor(dc, state->palette.background);
            return reinterpret_cast<INT_PTR>(state->brush);
        }
    }
    if (message == WM_TIMER && state != nullptr && wp == timerId) {
        InvalidateRect(window, &state->bar, FALSE);
        return TRUE;
    }
    auto result = state != nullptr ? state->previous(window, message, wp, lp) : 0;
    if (message == WM_NCDESTROY && state != nullptr) {
        if (state->timer) KillTimer(window, timerId);
        RemovePropW(window, stateKey);
        DeleteObject(state->font);
        DeleteObject(state->titleFont);
        DeleteObject(state->brush);
        if (state->bitmap) DeleteObject(state->bitmap);
        delete state;
    }
    return result;
}
}  // namespace update_banner

// Sizes the localized paragraph with the font and wrapping used by its static
// control, then lays out icon, title, paragraph and the indeterminate bar.
static void InstallerStyleBanner(HWND window, LPCWSTR text, LPCWSTR locale, LPCWSTR face, int logicalFontSize,
        const update_banner::Palette& palette, bool gdiplus) {
    const HWND label = GetDlgItem(window, update_banner::bodyId);
    const HWND title = GetDlgItem(window, update_banner::titleId);
    const HWND icon = GetDlgItem(window, update_banner::iconId);
    if (!label || !title || !icon) return;
    const HMODULE user = GetModuleHandleW(L"user32.dll");
#pragma warning(push)
#pragma warning(disable: 4191)
    const auto getDpi = reinterpret_cast<decltype(&GetDpiForWindow)>(GetProcAddress(user, "GetDpiForWindow"));
#pragma warning(pop)
    const UINT dpi = getDpi ? getDpi(window) : 96;
    const auto px = [dpi](int value) { return MulDiv(value, dpi, 96); };
    auto* state = new (std::nothrow) update_banner::Style{};
    if (!state) return;
    state->previous = reinterpret_cast<DLGPROC>(GetWindowLongPtrW(window, DWLP_DLGPROC));
    state->palette = palette;
    state->smooth = gdiplus;
    state->brush = CreateSolidBrush(palette.background);
    state->font = CreateFontW(-px(logicalFontSize), 0, 0, 0, FW_NORMAL, FALSE, FALSE, FALSE, DEFAULT_CHARSET,
        OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY, DEFAULT_PITCH, face);
    state->titleFont = CreateFontW(-px(16), 0, 0, 0, FW_SEMIBOLD, FALSE, FALSE, FALSE, DEFAULT_CHARSET,
        OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY, DEFAULT_PITCH, face);
    state->started = GetTickCount64();
    BOOL animations = TRUE;
    state->animate = SystemParametersInfoW(SPI_GETCLIENTAREAANIMATION, 0, &animations, 0) && animations != FALSE;
    if (!state->brush || !state->font || !state->titleFont || !SetPropW(window, update_banner::stateKey, state)) {
        DeleteObject(state->font);
        DeleteObject(state->titleFont);
        DeleteObject(state->brush);
        delete state;
        return;
    }
    SetWindowLongPtrW(window, DWLP_DLGPROC, reinterpret_cast<LONG_PTR>(&update_banner::DialogProc));

    const int padding = px(20), gap = px(12), iconSize = px(32), width = px(388);
    const int titleHeight = px(22), titleGap = px(4), barGap = px(12), barHeight = px(4);
    const int bodyWidth = width - 2 * padding - gap - iconSize;
    RECT paragraph{0, 0, bodyWidth, 0};
    HDC dc = GetDC(window);
    HGDIOBJ previousFont = SelectObject(dc, state->font);
    DrawTextW(dc, text, -1, &paragraph, DT_CALCRECT | DT_WORDBREAK | DT_NOPREFIX | DT_EDITCONTROL);
    SelectObject(dc, previousFont);
    ReleaseDC(window, dc);
    state->bitmap = RenderBannerParagraph(window, text, face, locale, logicalFontSize, bodyWidth, dpi, palette,
        paragraph.bottom);
    const int titleBlockHeight = titleHeight + titleGap;
    const int textHeight =
        titleBlockHeight + static_cast<int>(paragraph.bottom) + barGap + barHeight;
    const int contentHeight = std::max(iconSize, textHeight);
    const int height = 2 * padding + contentHeight;

    // The stock dialog frame draws a raised system edge outside the themed client area.
    SetWindowLongPtrW(window, GWL_STYLE,
        GetWindowLongPtrW(window, GWL_STYLE) & ~static_cast<LONG_PTR>(DS_MODALFRAME));
    SetWindowLongPtrW(window, GWL_EXSTYLE,
        GetWindowLongPtrW(window, GWL_EXSTYLE) &
            ~static_cast<LONG_PTR>(WS_EX_DLGMODALFRAME | WS_EX_WINDOWEDGE));
    const BOOL dark = palette.dark;
    DwmSetWindowAttribute(window, DWMWA_USE_IMMERSIVE_DARK_MODE, &dark, sizeof(dark));
    update_banner::ApplyDwmFrame(window);
    RECT client{}, outer{};
    GetClientRect(window, &client);
    GetWindowRect(window, &outer);
    const int newWidth = width + (outer.right - outer.left) - client.right;
    const int newHeight = height + (outer.bottom - outer.top) - client.bottom;
    SetWindowPos(window, nullptr, (outer.left + outer.right - newWidth) / 2,
        (outer.top + outer.bottom - newHeight) / 2, newWidth, newHeight, SWP_NOACTIVATE | SWP_NOZORDER);

    const int textLeft = padding + iconSize + gap;
    const int textTop = (height - textHeight) / 2;
    SetWindowLongPtrW(title, GWL_STYLE,
        (GetWindowLongPtrW(title, GWL_STYLE) & ~static_cast<LONG_PTR>(SS_TYPEMASK)) | SS_LEFT | SS_NOPREFIX);
    SetWindowTextW(title, update_banner::titleText);
    SendMessageW(title, WM_SETFONT, reinterpret_cast<WPARAM>(state->titleFont), FALSE);
    SetWindowPos(title, nullptr, textLeft, textTop, bodyWidth, titleHeight, SWP_NOZORDER | SWP_SHOWWINDOW);
    const LONG_PTR labelStyle = GetWindowLongPtrW(label, GWL_STYLE);
    SetWindowLongPtrW(label, GWL_STYLE,
        (labelStyle & ~static_cast<LONG_PTR>(SS_TYPEMASK)) | SS_LEFT | SS_NOPREFIX | SS_EDITCONTROL);
    SendMessageW(label, WM_SETFONT, reinterpret_cast<WPARAM>(state->font), FALSE);
    SetWindowPos(icon, nullptr, padding, (height - iconSize) / 2, iconSize, iconSize, SWP_NOZORDER);
    const int bodyTop = textTop + titleBlockHeight;
    SetWindowPos(label, nullptr, textLeft, bodyTop, bodyWidth, static_cast<int>(paragraph.bottom), SWP_NOZORDER);
    if (state->bitmap) {
        SetWindowLongPtrW(label, GWL_STYLE,
            (GetWindowLongPtrW(label, GWL_STYLE) & ~static_cast<LONG_PTR>(SS_TYPEMASK)) | SS_BITMAP);
        SendMessageW(label, STM_SETIMAGE, IMAGE_BITMAP, reinterpret_cast<LPARAM>(state->bitmap));
    }
    state->bar = RECT{textLeft, bodyTop + static_cast<int>(paragraph.bottom) + barGap,
        textLeft + bodyWidth, bodyTop + static_cast<int>(paragraph.bottom) + barGap + barHeight};
    if (state->animate) state->timer = SetTimer(window, update_banner::timerId, update_banner::timerIntervalMs, nullptr);
    RedrawWindow(window, nullptr, nullptr, RDW_INVALIDATE | RDW_ERASE | RDW_ALLCHILDREN | RDW_UPDATENOW);
}
