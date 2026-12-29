# Agent Note: Native Windows install banner for the silent update relaunch

Status: implemented

## Problem

The install confirmation promises "Install and restart": `desktop/updater.ts`
calls `quitAndInstall(true, true)`, the desktop app quits, and electron-updater
runs the NSIS installer silently (`--updated /S --force-run`). On Windows the
user then saw nothing for the whole install — the app was gone, no window
explained the pause, and a silent failure looked identical to a slow start.
The installer wizard pages cannot fill the gap: silent updates never show them.

The banner has to survive the app process (the app has already quit), must not
hold the installation directory (files are replaced while it is up), must not
block the installer's own thread, and must disappear reliably when the install
ends — including when the installer fails or crashes.

## Decision

`desktop/installer/` holds a small native Win32 helper that the NSIS installer
runs during the silent update relaunch:

- **Trigger**: `desktop/installer/installer.nsh` (wired via `nsis.include` in
  `desktop/electron-builder.yml`) shows the card in `customInit` only when
  `${Silent} && ${isUpdated} && ${isForceRun}`. `--force-run` is the discriminator:
  install-on-quit (`autoInstallOnAppQuit` in `desktop/updater.ts`) runs
  `--updated /S` without it, the app is not relaunched there, and the copy
  ("will restart automatically") would be false. Manual installs use the wizard.
- **Process model** (`update-banner.cpp`): NSIS calls the DLL export
  `InstallerStartUpdateBanner(exePath, theme, languageId, text)` from
  `$PLUGINSDIR\update-banner.dll`. It creates a Job Object with
  `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` and spawns
  `rundll32.exe update-banner.dll,ShowUpdateBanner "…" <lcid> <theme> <text>`
  from a worker thread, with working directory `System32` (never the install
  directory). The entry name deliberately omits the `W` suffix: rundll32 then
  resolves the DLL's `ShowUpdateBannerW` export and passes a Unicode command
  line; naming the `W` export directly makes rundll32 pass ANSI bytes (which
  garbles the localized copy). The job handle goes back to NSIS (`$CrwUpdateBannerJob`);
  `customInstall` calls `InstallerStopUpdateBanner(job)`
  (`TerminateJobObject` + wait + close) just before electron-builder relaunches
  the app, and the final `System::Call ... ?cu` unloads the plug-in DLL so NSIS
  can delete `$PLUGINSDIR` (System::Call otherwise keeps it mapped and the temp
  copy leaks). Installer exit/crash closes the job handle too — the system
  kills the card. No IPC, no orphan window, no lock on the install directory;
  only a forcibly killed installer leaves its temp plug-in dir behind.
- **Rendering** (`update-banner-window.h`, `update-banner-text.h`): a borderless
  Win32 dialog with three static controls (32px icon extracted from the
  installer EXE, 16px/600 title, 14px/400 body) and an indeterminate 4px
  progress bar painted by the dialog itself. The body paragraph is measured
  with `DrawText` and rasterized with DirectWrite/Direct2D into a bitmap
  (both loaded from System32 at runtime; GDI static fallback), so CJK/Latin
  wrapping and height match DirectWrite metrics across DPI. Each paint frame
  composes the whole card into an offscreen bitmap and publishes it with one
  `BitBlt` (with `WS_CLIPCHILDREN` so the statics are never overdrawn), so the
  timer-driven bar never shows a cleared intermediate frame. DWM supplies the
  rounded corners, shadow and dark-mode frame; `WM_NCCALCSIZE` removes the
  caption, `WM_NCHITTEST` makes the whole card draggable, `SW_SHOWNOACTIVATE`
  keeps focus where it was. Light/dark follows `AppsUseLightTheme`; text and
  palette match the app's update dialog (`#FFFFFF/#0F1115`, `#151517/#FFFFFF`,
  track `#E9ECF2/#303034`).
- **Progress is indeterminate on purpose**: electron-builder's NSIS install
  runs stock `File`/7z extraction with no external progress hook, and silent
  mode has no `$mui.InstFilesPage.ProgressBar`. Our script only runs at the
  start (`customInit`) and end (`customInstall`) of the install section. A
  sliding pill (`SetTimer` 16ms, cosine ease, 1.6s per leg; static centered
  pill when `SPI_GETCLIENTAREAANIMATION` is off) communicates "working" without
  inventing a percentage. Real percentages would mean replacing the extraction
  pipeline the way DSH's fully custom installer does — out of scope.
- **Strings** stay in `installer.nsh` as `LangString INSTALLER_UPDATE_WAIT
  1033/2052` (installer runs before the app and cannot read the dictionaries);
  `scripts/verify-installer-locales.mjs` now also checks that every
  `installerLanguages` entry has a non-empty LangString, no LCID outlives a
  dropped language, and `nsis.include` points at the script.
- **Build** (`desktop/installer/build.mjs`): locates Visual Studio Build Tools
  through `vswhere`, calls `vcvars32.bat` and compiles x86 `/LD /MT /O1 /W4 /WX`
  to `dist/desktop/installer/update-banner.dll` (NSIS is 32-bit; static CRT;
  no import dependency on DirectWrite/Direct2D). `desktop/package.mjs` runs it
  for Windows targets before electron-builder, so a missing toolchain fails
  with a clear message instead of an opaque NSIS error. `preview.mjs` launches
  the same rundll32 entry locally for visual review, reading the copy from the
  NSIS script.

The app side is unchanged: `quitAndInstall(true, true)` already produced the
flags the trigger requires.

## Alternatives considered

**An Electron window.** Rejected: the main process has already quit by the time
the installer runs, so the window would die with it; keeping a helper Electron
process alive would duplicate the runtime just to paint one card and would still
need a lifecycle tie to the installer.

**A custom NSIS page / progress page.** Rejected: silent updates skip wizard
pages by design; installing UI would also mean rebuilding electron-builder's
install section and breaking the stock extraction pipeline.

**Painting from a thread inside the installer process.** Rejected: NSIS plugins
run synchronously on the installer's thread; a background UI thread needs a
thread-safe exit handshake with NSIS teardown, and a hang would block the
install. A separate process owned by a Job Object is killed by the OS in every
outcome with no cooperation.

**Determinate progress.** Rejected for now (see Decision): no honest percentage
source exists without replacing the extraction pipeline like DSH's custom
installer; a fake or heuristic bar would lie.

## Consequences

Bought: the silent relaunch window explains itself with a native, themed card
that cannot block the install, leak an orphan window, or lock the install
directory; installer languages and the include wiring are gated in `verify`.

Given up, knowingly:

- Windows packaging now needs Visual Studio Build Tools (C++ x86 toolchain);
  other platforms are unaffected. CI's `windows-latest` runner ships it.
- The DLL is x86 with the static CRT, and is currently unsigned — when code
  signing is configured for the installer, `update-banner.dll` should be signed
  too (it is spawned via rundll32 from `$PLUGINSDIR`).
- The silent installer's `$LANGUAGE` comes from the language saved to the
  registry by the interactive install; a never-saved/silent first install falls
  back to the default (English) — same as electron-builder's own installer
  strings.
- No percentage and no close button (Alt+F4 works); the card lives only for the
  install and has no animation toggle beyond the system animation setting.

## Related

- The in-app install confirmation this banner follows:
  [2026-12-16-desktop-update-button-and-install-dialog.md](2026-12-16-desktop-update-button-and-install-dialog.md).
- Prior art: DeepSeek Harness `apps/desktop/installer/restart-{banner,status,text}.h`
  and `apps/desktop/scripts/restart-banner.nsh` (Job Object + rundll32 + DWM
  status card; DSH additionally owns a custom installer UI and native extractor,
  which this repo does not).
