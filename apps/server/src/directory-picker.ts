import { spawn, type ChildProcess } from "node:child_process";
import { access, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type {
  WorkspaceBrowseResponse,
  WorkspaceDirectoryEntry,
  WorkspacePickResponse
} from "@thought-tour/shared";

export type PickDirectoryResult = WorkspacePickResponse;
export type ParsedWindowsPickerOutput = PickDirectoryResult & { unsupportedDesktop?: string };

export interface PickDirectoryOptions {
  initialDir?: string;
  title?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface BrowseDirectoryOptions {
  dir?: string;
  fallbackDir?: string;
  showHidden?: boolean;
}

export class DirectoryPickerError extends Error {
  readonly statusCode: number;
  readonly code?: string;

  constructor(message: string, statusCode = 500, code?: string) {
    super(message);
    this.name = "DirectoryPickerError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

export const PICKER_RESULT_PREFIX = "THOUGHT_TOUR_PICKER_RESULT:";
export const PICKER_CANCELLED_MARKER = "THOUGHT_TOUR_PICKER_CANCELLED";
export const PICKER_UNSUPPORTED_PREFIX = "THOUGHT_TOUR_PICKER_UNSUPPORTED:";

const DEFAULT_TIMEOUT_MS = 300_000;
const DEFAULT_TITLE = "选择本地代码库目录";
const MAX_BROWSE_ENTRIES = 300;
const HINT_BATCH_SIZE = 24;

const IGNORED_WINDOWS_SYSTEM_DIRS = new Set([
  "$recycle.bin",
  "system volume information",
  "config.msi",
  "recovery",
  "$winreagent",
  "documents and settings"
]);

let cachedNonInteractiveDesktop: string | null = null;

/** Resets the cached desktop check for unit tests. */
export function resetPickerDesktopCacheForTests(): void {
  cachedNonInteractiveDesktop = null;
}

function createNonInteractiveDesktopError(): DirectoryPickerError {
  return new DirectoryPickerError(
    "当前服务端运行在后台隔离桌面会话中，无法直接弹出 Windows 系统窗口；已切换为内置目录浏览窗口（若需 Windows 原生弹窗，请在本地终端运行 pnpm start）",
    501,
    "NON_INTERACTIVE_DESKTOP"
  );
}

/** Encodes a PowerShell script as UTF-16LE Base64 for `-EncodedCommand`. */
export function encodePowerShellCommand(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

/** Builds the Windows STA PowerShell script using IFileOpenDialog (`FOS_PICKFOLDERS`). */
export function buildWindowsPickerScript(): string {
  return `
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
$csharp = @"
using System;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

public static class ThoughtTourFolderPicker {
    private const uint FOS_PICKFOLDERS = 0x00000020u;
    private const uint FOS_FORCEFILESYSTEM = 0x00000040u;
    private const uint FOS_PATHMUSTEXIST = 0x00000800u;
    private const uint SIGDN_FILESYSPATH = 0x80058000u;
    private const int ERROR_CANCELLED_HR = unchecked((int)0x800704C7);

    [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")]
    internal class FileOpenDialog {}

    [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IFileOpenDialog {
        [PreserveSig] int Show(IntPtr parent);
        void SetFileTypes();
        void SetFileTypeIndex(uint iFileType);
        void GetFileTypeIndex(out uint piFileType);
        void Advise();
        void Unadvise();
        void SetOptions(uint fos);
        void GetOptions(out uint pfos);
        void SetDefaultFolder(IShellItem psi);
        void SetFolder(IShellItem psi);
        void GetFolder(out IShellItem ppsi);
        void GetCurrentSelection(out IShellItem ppsi);
        void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string pszName);
        void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string pszName);
        void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string pszTitle);
        void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string pszText);
        void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string pszLabel);
        void GetResult(out IShellItem ppsi);
        void AddPlace(IShellItem psi, int alignment);
        void SetDefaultExtension([MarshalAs(UnmanagedType.LPWStr)] string pszDefaultExtension);
        void Close(int hr);
        void SetClientGuid();
        void ClearClientData();
        void SetFilter([MarshalAs(UnmanagedType.Interface)] IntPtr pFilter);
        void GetResults([MarshalAs(UnmanagedType.Interface)] out IntPtr ppenum);
        void GetSelectedItems([MarshalAs(UnmanagedType.Interface)] out IntPtr ppsai);
    }

    [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IShellItem {
        void BindToHandler();
        void GetParent();
        void GetDisplayName(uint sigdnName, [MarshalAs(UnmanagedType.LPWStr)] out string ppszName);
        void GetAttributes();
        void Compare();
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = true)]
    internal static extern int SHCreateItemFromParsingName(
        [MarshalAs(UnmanagedType.LPWStr)] string pszPath,
        IntPtr pbc,
        [MarshalAs(UnmanagedType.LPStruct)] Guid riid,
        out IShellItem ppv);

    [DllImport("user32.dll")]
    internal static extern bool SetProcessDPIAware();

    [DllImport("user32.dll")]
    internal static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);

    [DllImport("user32.dll")]
    internal static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    internal static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll")]
    internal static extern IntPtr GetProcessWindowStation();

    [DllImport("user32.dll")]
    internal static extern IntPtr GetThreadDesktop(uint dwThreadId);

    [DllImport("kernel32.dll")]
    internal static extern uint GetCurrentThreadId();

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    internal static extern bool GetUserObjectInformation(IntPtr hObj, int nIndex, byte[] pvInfo, uint nLength, out uint lpnLengthNeeded);

    private static string GetUserObjectName(IntPtr handle) {
        if (handle == IntPtr.Zero) return "";
        uint needed;
        GetUserObjectInformation(handle, 2, null, 0, out needed);
        if (needed == 0) return "";
        byte[] buf = new byte[needed];
        if (!GetUserObjectInformation(handle, 2, buf, needed, out needed)) return "";
        return Encoding.Unicode.GetString(buf).TrimEnd('\\0');
    }

    public static string GetDesktopSessionName() {
        string winsta = GetUserObjectName(GetProcessWindowStation());
        string desk = GetUserObjectName(GetThreadDesktop(GetCurrentThreadId()));
        if (string.IsNullOrEmpty(winsta) && string.IsNullOrEmpty(desk)) {
            return Environment.UserInteractive ? "unknown" : "non-interactive";
        }
        return winsta + "\\\\" + desk;
    }

    public static bool IsInteractiveUserDesktop() {
        if (!Environment.UserInteractive) return false;
        string winsta = GetUserObjectName(GetProcessWindowStation());
        string desk = GetUserObjectName(GetThreadDesktop(GetCurrentThreadId()));
        return string.Equals(winsta, "WinSta0", StringComparison.OrdinalIgnoreCase)
            && string.Equals(desk, "Default", StringComparison.OrdinalIgnoreCase);
    }

    private static void EnableDpiAwareness() {
        try {
            if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) {
                SetProcessDPIAware();
            }
        } catch {
            try { SetProcessDPIAware(); } catch {}
        }
    }

    private static Form CreateOwnerForm(string title) {
        var area = Screen.FromPoint(Cursor.Position).WorkingArea;
        var owner = new Form();
        owner.Text = string.IsNullOrEmpty(title) ? "${DEFAULT_TITLE}" : title;
        owner.TopMost = true;
        owner.StartPosition = FormStartPosition.Manual;
        owner.FormBorderStyle = FormBorderStyle.None;
        owner.ShowInTaskbar = true;
        owner.Opacity = 0;
        owner.Size = new Size(1, 1);
        owner.Location = new Point(area.Left + area.Width / 2, area.Top + area.Height / 2);
        return owner;
    }

    public static string PickFolder(string initialDir, string title) {
        EnableDpiAwareness();
        Application.EnableVisualStyles();
        using (var owner = CreateOwnerForm(title)) {
            owner.Show();
            ShowWindow(owner.Handle, 5);
            owner.Activate();
            SetForegroundWindow(owner.Handle);
            try {
                try {
                    var dlg = (IFileOpenDialog)new FileOpenDialog();
                    try {
                        uint opts;
                        dlg.GetOptions(out opts);
                        dlg.SetOptions(opts | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST);
                        if (!string.IsNullOrEmpty(title)) {
                            dlg.SetTitle(title);
                        }
                        if (!string.IsNullOrEmpty(initialDir) && Directory.Exists(initialDir)) {
                            IShellItem folder;
                            Guid shellItemGuid = new Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE");
                            if (SHCreateItemFromParsingName(initialDir, IntPtr.Zero, shellItemGuid, out folder) == 0 && folder != null) {
                                try {
                                    dlg.SetFolder(folder);
                                } finally {
                                    Marshal.ReleaseComObject(folder);
                                }
                            }
                        }
                        int hr = dlg.Show(owner.Handle);
                        if (hr == ERROR_CANCELLED_HR) {
                            return null;
                        }
                        if (hr == 0) {
                            IShellItem resultItem;
                            dlg.GetResult(out resultItem);
                            if (resultItem != null) {
                                try {
                                    string selectedPath;
                                    resultItem.GetDisplayName(SIGDN_FILESYSPATH, out selectedPath);
                                    return selectedPath;
                                } finally {
                                    Marshal.ReleaseComObject(resultItem);
                                }
                            }
                            return null;
                        }
                        Marshal.ThrowExceptionForHR(hr);
                        return null;
                    } finally {
                        Marshal.ReleaseComObject(dlg);
                    }
                } catch {
                    using (var fallback = new FolderBrowserDialog()) {
                        if (!string.IsNullOrEmpty(title)) {
                            fallback.Description = title;
                        }
                        if (!string.IsNullOrEmpty(initialDir) && Directory.Exists(initialDir)) {
                            fallback.SelectedPath = initialDir;
                        }
                        fallback.ShowNewFolderButton = false;
                        if (fallback.ShowDialog(owner) == DialogResult.OK && !string.IsNullOrEmpty(fallback.SelectedPath)) {
                            return fallback.SelectedPath;
                        }
                        return null;
                    }
                }
            } finally {
                owner.Close();
            }
        }
    }
}
"@
Add-Type -TypeDefinition $csharp -Language CSharp -ReferencedAssemblies System.Windows.Forms,System.Drawing
if (-not [ThoughtTourFolderPicker]::IsInteractiveUserDesktop()) {
    $desk = [ThoughtTourFolderPicker]::GetDesktopSessionName()
    $b64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($desk))
    Write-Output ("${PICKER_UNSUPPORTED_PREFIX}" + $b64)
    exit 0
}
$picked = [ThoughtTourFolderPicker]::PickFolder($env:THOUGHT_TOUR_PICKER_INITIAL_DIR, $env:THOUGHT_TOUR_PICKER_TITLE)
if (-not [string]::IsNullOrWhiteSpace($picked)) {
    $b64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($picked))
    Write-Output ("${PICKER_RESULT_PREFIX}" + $b64)
} else {
    Write-Output "${PICKER_CANCELLED_MARKER}"
}
`;
}

/** Parses stdout emitted by the Windows folder picker PowerShell script. */
export function parseWindowsPickerOutput(stdout: string): ParsedWindowsPickerOutput | null {
  const unsupportedMatch = /THOUGHT_TOUR_PICKER_UNSUPPORTED:([A-Za-z0-9+/=]+)/.exec(stdout);
  if (unsupportedMatch) {
    const decoded = Buffer.from(unsupportedMatch[1], "base64").toString("utf8").trim();
    return { path: null, canceled: false, unsupportedDesktop: decoded || "non-interactive" };
  }
  const match = /THOUGHT_TOUR_PICKER_RESULT:([A-Za-z0-9+/=]+)/.exec(stdout);
  if (match) {
    const decoded = Buffer.from(match[1], "base64").toString("utf8").trim();
    return decoded ? { path: decoded, canceled: false } : { path: null, canceled: true };
  }
  if (stdout.includes(PICKER_CANCELLED_MARKER)) {
    return { path: null, canceled: true };
  }
  return null;
}

function terminatePickerChild(child: ChildProcess): void {
  try {
    child.kill();
  } catch {
    // Ignore errors if the child process already exited.
  }
  if (process.platform === "win32" && child.pid) {
    try {
      const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
        detached: true
      });
      killer.on("error", () => undefined);
      killer.unref();
    } catch {
      // Ignore taskkill launch failures.
    }
  }
}

interface CommandOutput {
  code: number | null;
  stdout: string;
  stderr: string;
  aborted: boolean;
  timedOut: boolean;
}

function runPickerCommand(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<CommandOutput> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      resolve({ code: null, stdout: "", stderr: "", aborted: true, timedOut: false });
      return;
    }

    const child = spawn(command, args, {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;
    let aborted = false;
    let timedOut = false;

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };

    const onAbort = () => {
      aborted = true;
      terminatePickerChild(child);
      if (!settled) {
        settled = true;
        cleanup();
        resolve({
          code: null,
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
          aborted: true,
          timedOut: false
        });
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      terminatePickerChild(child);
      if (!settled) {
        settled = true;
        cleanup();
        reject(new DirectoryPickerError("等待文件夹选择超时，请重试或直接输入路径", 500));
      }
    }, timeoutMs);

    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        code,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        aborted,
        timedOut
      });
    });
  });
}

async function pickWindowsDirectory(
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<PickDirectoryResult> {
  if (cachedNonInteractiveDesktop) {
    throw createNonInteractiveDesktopError();
  }

  const encoded = encodePowerShellCommand(buildWindowsPickerScript());
  let output: CommandOutput;
  try {
    output = await runPickerCommand(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
      env,
      timeoutMs,
      signal
    );
  } catch (err) {
    if (err instanceof DirectoryPickerError) throw err;
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new DirectoryPickerError("未找到 powershell.exe，无法打开 Windows 文件夹选择窗口", 501);
    }
    throw new DirectoryPickerError(
      `打开 Windows 文件夹选择窗口失败: ${err instanceof Error ? err.message : String(err)}`,
      500
    );
  }

  if (output.aborted) return { path: null, canceled: true };
  const parsed = parseWindowsPickerOutput(output.stdout);
  if (parsed?.unsupportedDesktop) {
    cachedNonInteractiveDesktop = parsed.unsupportedDesktop;
    throw createNonInteractiveDesktopError();
  }
  if (parsed) {
    return { path: parsed.path, canceled: parsed.canceled };
  }

  const detail = output.stderr.trim();
  throw new DirectoryPickerError(
    detail ? `文件夹选择窗口异常退出: ${detail.slice(0, 240)}` : "文件夹选择窗口未返回有效路径",
    500
  );
}

export function buildMacPickerScript(): string {
  return `
set initialDir to system attribute "THOUGHT_TOUR_PICKER_INITIAL_DIR"
set dialogTitle to system attribute "THOUGHT_TOUR_PICKER_TITLE"
if dialogTitle is "" then set dialogTitle to "${DEFAULT_TITLE}"
try
  activate
  if initialDir is not "" then
    try
      set chosenFolder to choose folder with prompt dialogTitle default location (POSIX file initialDir)
    on error errMsg number errNum
      if errNum is -128 then return "${PICKER_CANCELLED_MARKER}"
      set chosenFolder to choose folder with prompt dialogTitle
    end try
  else
    set chosenFolder to choose folder with prompt dialogTitle
  end if
  return POSIX path of chosenFolder
on error errMsg number errNum
  if errNum is -128 then return "${PICKER_CANCELLED_MARKER}"
  error errMsg number errNum
end try
`;
}

async function pickMacDirectory(
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<PickDirectoryResult> {
  const script = buildMacPickerScript();
  let output: CommandOutput;
  try {
    output = await runPickerCommand("osascript", ["-e", script], env, timeoutMs, signal);
  } catch (err) {
    if (err instanceof DirectoryPickerError) throw err;
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new DirectoryPickerError("未找到 osascript，无法打开 macOS 文件夹选择窗口", 501);
    }
    throw new DirectoryPickerError("打开 macOS 文件夹选择窗口失败", 500);
  }

  if (output.aborted) return { path: null, canceled: true };
  const stdout = output.stdout.trim();
  if (stdout === PICKER_CANCELLED_MARKER || output.stderr.includes("-128")) {
    return { path: null, canceled: true };
  }
  if (output.code === 0 && stdout) {
    const cleaned = stdout.length > 1 ? stdout.replace(/\/+$/, "") : stdout;
    return { path: cleaned, canceled: false };
  }
  throw new DirectoryPickerError(output.stderr.trim().slice(0, 240) || "打开 macOS 文件夹选择窗口失败", 500);
}

async function pickLinuxDirectory(
  initialDir: string | undefined,
  title: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<PickDirectoryResult> {
  const zenityArgs = ["--file-selection", "--directory", `--title=${title}`];
  if (initialDir) {
    zenityArgs.push(`--filename=${initialDir.endsWith("/") ? initialDir : initialDir + "/"}`);
  }
  try {
    const output = await runPickerCommand("zenity", zenityArgs, env, timeoutMs, signal);
    if (output.aborted || output.code === 1 || output.code === 5) {
      return { path: null, canceled: true };
    }
    if (output.code === 0 && output.stdout.trim()) {
      return { path: output.stdout.trim(), canceled: false };
    }
    throw new DirectoryPickerError(output.stderr.trim().slice(0, 240) || "zenity 文件夹选择失败", 500);
  } catch (err) {
    if (err instanceof DirectoryPickerError) throw err;
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new DirectoryPickerError("打开 Linux 文件夹选择窗口失败", 500);
    }
  }

  const kdialogArgs = ["--getexistingdirectory", initialDir ?? "", "--title", title];
  try {
    const output = await runPickerCommand("kdialog", kdialogArgs, env, timeoutMs, signal);
    if (output.aborted || output.code === 1) {
      return { path: null, canceled: true };
    }
    if (output.code === 0 && output.stdout.trim()) {
      return { path: output.stdout.trim(), canceled: false };
    }
    throw new DirectoryPickerError(output.stderr.trim().slice(0, 240) || "kdialog 文件夹选择失败", 500);
  } catch (err) {
    if (err instanceof DirectoryPickerError) throw err;
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new DirectoryPickerError("当前桌面环境未找到原生文件夹选择工具（zenity 或 kdialog），请手动输入路径", 501);
    }
    throw new DirectoryPickerError("打开 Linux 文件夹选择窗口失败", 500);
  }
}

/** Opens the native OS folder-selection dialog and returns the selected local directory path. */
export async function pickSystemDirectory(options: PickDirectoryOptions = {}): Promise<PickDirectoryResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const title = options.title?.trim() || DEFAULT_TITLE;
  if (options.signal?.aborted) {
    return { path: null, canceled: true };
  }

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    THOUGHT_TOUR_PICKER_INITIAL_DIR: options.initialDir ?? "",
    THOUGHT_TOUR_PICKER_TITLE: title
  };

  if (process.platform === "win32") {
    return pickWindowsDirectory(env, timeoutMs, options.signal);
  }
  if (process.platform === "darwin") {
    return pickMacDirectory(env, timeoutMs, options.signal);
  }
  if (process.platform === "linux") {
    return pickLinuxDirectory(options.initialDir, title, env, timeoutMs, options.signal);
  }
  throw new DirectoryPickerError("当前系统暂不支持弹出文件夹选择窗口", 501);
}

export interface PickSaveFileOptions {
  defaultFilename?: string;
  initialDir?: string;
  title?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

function buildWindowsSaveDialogScript(): string {
  return `
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
Add-Type -AssemblyName System.Windows.Forms
$dlg = New-Object System.Windows.Forms.SaveFileDialog
$dlg.Title = if ($env:THOUGHT_TOUR_SAVE_TITLE) { $env:THOUGHT_TOUR_SAVE_TITLE } else { "导出离线交互式 HTML 导览" }
$dlg.Filter = "HTML 文件 (*.html)|*.html|所有文件 (*.*)|*.*"
$dlg.DefaultExt = "html"
$dlg.AddExtension = $true
$dlg.OverwritePrompt = $true
if ($env:THOUGHT_TOUR_SAVE_FILENAME) { $dlg.FileName = $env:THOUGHT_TOUR_SAVE_FILENAME }
if ($env:THOUGHT_TOUR_SAVE_INITIAL_DIR -and (Test-Path -LiteralPath $env:THOUGHT_TOUR_SAVE_INITIAL_DIR)) {
  $dlg.InitialDirectory = $env:THOUGHT_TOUR_SAVE_INITIAL_DIR
}
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen
$owner.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
$owner.Opacity = 0
$owner.Size = New-Object System.Drawing.Size(1, 1)
$owner.Show()
$owner.Activate()
try {
  $res = $dlg.ShowDialog($owner)
  if ($res -eq [System.Windows.Forms.DialogResult]::OK -and $dlg.FileName) {
    $b64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($dlg.FileName))
    Write-Output ("${PICKER_RESULT_PREFIX}" + $b64)
  } else {
    Write-Output "${PICKER_CANCELLED_MARKER}"
  }
} finally {
  $owner.Dispose()
  $dlg.Dispose()
}
`;
}

/** Opens the native OS Save File dialog for exporting `.html` walkthroughs. */
export async function pickSystemSaveFilePath(
  options: PickSaveFileOptions = {}
): Promise<PickDirectoryResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const title = options.title?.trim() || "导出离线交互式 HTML 导览";
  const defaultFilename = (options.defaultFilename?.trim() || "thought-tour-walkthrough.html")
    .replace(/[\\/:*?"<>|\0]/g, "-");
  if (options.signal?.aborted) {
    return { path: null, canceled: true };
  }

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    THOUGHT_TOUR_SAVE_TITLE: title,
    THOUGHT_TOUR_SAVE_FILENAME: defaultFilename,
    THOUGHT_TOUR_SAVE_INITIAL_DIR: options.initialDir ?? ""
  };

  if (process.platform === "win32") {
    if (cachedNonInteractiveDesktop) {
      throw createNonInteractiveDesktopError();
    }
    const encoded = encodePowerShellCommand(buildWindowsSaveDialogScript());
    const output = await runPickerCommand(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-STA", "-WindowStyle", "Hidden", "-EncodedCommand", encoded],
      env,
      timeoutMs,
      options.signal
    );
    if (output.aborted) return { path: null, canceled: true };
    const parsed = parseWindowsPickerOutput(output.stdout);
    if (parsed) return { path: parsed.path, canceled: parsed.canceled };
    throw new DirectoryPickerError(output.stderr.trim().slice(0, 240) || "保存文件对话框异常退出", 500);
  }

  if (process.platform === "darwin") {
    const script = `
set saveName to system attribute "THOUGHT_TOUR_SAVE_FILENAME"
set dialogTitle to system attribute "THOUGHT_TOUR_SAVE_TITLE"
set initialDir to system attribute "THOUGHT_TOUR_SAVE_INITIAL_DIR"
try
  activate
  if initialDir is not "" then
    set chosen to choose file name with prompt dialogTitle default name saveName default location (POSIX file initialDir)
  else
    set chosen to choose file name with prompt dialogTitle default name saveName
  end if
  return POSIX path of chosen
on error errMsg number errNum
  if errNum is -128 then return "${PICKER_CANCELLED_MARKER}"
  error errMsg number errNum
end try
`;
    const output = await runPickerCommand("osascript", ["-e", script], env, timeoutMs, options.signal);
    if (output.aborted) return { path: null, canceled: true };
    const stdout = output.stdout.trim();
    if (stdout === PICKER_CANCELLED_MARKER || output.stderr.includes("-128")) {
      return { path: null, canceled: true };
    }
    if (output.code === 0 && stdout) return { path: stdout, canceled: false };
    throw new DirectoryPickerError(output.stderr.trim().slice(0, 240) || "打开 macOS 保存文件窗口失败", 500);
  }

  if (process.platform === "linux") {
    const initial = options.initialDir ? join(options.initialDir, defaultFilename) : defaultFilename;
    try {
      const output = await runPickerCommand(
        "zenity",
        ["--file-selection", "--save", "--confirm-overwrite", `--title=${title}`, `--filename=${initial}`],
        env,
        timeoutMs,
        options.signal
      );
      if (output.aborted || output.code === 1 || output.code === 5) return { path: null, canceled: true };
      if (output.code === 0 && output.stdout.trim()) return { path: output.stdout.trim(), canceled: false };
      throw new DirectoryPickerError(output.stderr.trim().slice(0, 240) || "zenity 保存窗口失败", 500);
    } catch (err) {
      if (err instanceof DirectoryPickerError) throw err;
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new DirectoryPickerError("打开 Linux 保存文件窗口失败", 500);
      }
      throw new DirectoryPickerError("未找到原生保存文件对话框工具（zenity）", 501);
    }
  }

  throw new DirectoryPickerError("当前系统暂不支持原生保存文件窗口", 501);
}

async function isDirectoryPath(targetPath: string): Promise<boolean> {
  return (await stat(targetPath).catch(() => null))?.isDirectory() === true;
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function listFilesystemRoots(): Promise<string[]> {
  if (process.platform !== "win32") {
    return ["/"];
  }
  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("");
  const checks = await Promise.all(
    letters.map(async (letter) => {
      const root = `${letter}:\\`;
      return (await isDirectoryPath(root)) ? root : null;
    })
  );
  const found = checks.filter((item): item is string => item !== null);
  return found.length > 0 ? found : ["C:\\"];
}

async function detectDirectoryEntryHints(entryPath: string): Promise<Pick<WorkspaceDirectoryEntry, "isGitRepo" | "projectKind">> {
  const [hasGit, hasNode, hasGo, hasPyproject, hasReqs, hasRust, hasPom, hasGradle, hasGradleKts] =
    await Promise.all([
      pathExists(join(entryPath, ".git")),
      pathExists(join(entryPath, "package.json")),
      pathExists(join(entryPath, "go.mod")),
      pathExists(join(entryPath, "pyproject.toml")),
      pathExists(join(entryPath, "requirements.txt")),
      pathExists(join(entryPath, "Cargo.toml")),
      pathExists(join(entryPath, "pom.xml")),
      pathExists(join(entryPath, "build.gradle")),
      pathExists(join(entryPath, "build.gradle.kts"))
    ]);

  const projectKind: WorkspaceDirectoryEntry["projectKind"] = hasNode
    ? "node"
    : hasGo
      ? "go"
      : hasPyproject || hasReqs
        ? "python"
        : hasRust
          ? "rust"
          : hasPom || hasGradle || hasGradleKts
            ? "java"
            : undefined;

  return {
    ...(hasGit ? { isGitRepo: true } : {}),
    ...(projectKind ? { projectKind } : {})
  };
}

/** Lists local filesystem roots and subdirectories for the in-app visual folder browser. */
export async function browseLocalDirectory(options: BrowseDirectoryOptions = {}): Promise<WorkspaceBrowseResponse> {
  const roots = await listFilesystemRoots();
  const userHome = homedir();
  const homeDir = (await isDirectoryPath(userHome)) ? userHome : roots[0];

  let currentDir: string | undefined;
  const requested = options.dir?.trim();
  if (requested) {
    if (requested.includes("\0") || requested.length > 4096) {
      throw new DirectoryPickerError("目录路径无效", 400);
    }
    const candidate = process.platform === "win32" && /^[A-Za-z]:$/.test(requested)
      ? `${requested}\\`
      : requested;
    if (!(await isDirectoryPath(candidate))) {
      throw new DirectoryPickerError("目录不存在或无法访问", 400);
    }
    currentDir = await realpath(candidate).catch(() => resolve(candidate));
  } else {
    const candidates = [options.fallbackDir, homeDir, roots[0]].filter(
      (item): item is string => typeof item === "string" && item.length > 0
    );
    for (const candidate of candidates) {
      if (await isDirectoryPath(candidate)) {
        currentDir = await realpath(candidate).catch(() => resolve(candidate));
        break;
      }
    }
  }

  if (!currentDir) {
    throw new DirectoryPickerError("目录不存在或无法访问", 400);
  }

  const rawParent = dirname(currentDir);
  const parentDir = rawParent && rawParent !== currentDir ? rawParent : null;

  let dirents;
  try {
    dirents = await readdir(currentDir, { withFileTypes: true });
  } catch {
    throw new DirectoryPickerError("无法读取该目录内容（可能缺少权限）", 403);
  }

  const showHidden = options.showHidden === true;
  const dirCandidates: Array<{ name: string; path: string }> = [];

  for (const dirent of dirents) {
    if (!showHidden && dirent.name.startsWith(".")) continue;
    if (process.platform === "win32" && IGNORED_WINDOWS_SYSTEM_DIRS.has(dirent.name.toLowerCase())) {
      continue;
    }
    const fullPath = join(currentDir, dirent.name);
    if (dirent.isDirectory()) {
      dirCandidates.push({ name: dirent.name, path: fullPath });
    } else if (dirent.isSymbolicLink() && await isDirectoryPath(fullPath)) {
      dirCandidates.push({ name: dirent.name, path: fullPath });
    }
  }

  dirCandidates.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  const truncated = dirCandidates.length > MAX_BROWSE_ENTRIES;
  const sliced = dirCandidates.slice(0, MAX_BROWSE_ENTRIES);

  const entries: WorkspaceDirectoryEntry[] = [];
  for (let i = 0; i < sliced.length; i += HINT_BATCH_SIZE) {
    const batch = sliced.slice(i, i + HINT_BATCH_SIZE);
    const enriched = await Promise.all(
      batch.map(async (item) => ({
        name: item.name,
        path: item.path,
        ...(await detectDirectoryEntryHints(item.path))
      }))
    );
    entries.push(...enriched);
  }

  return {
    currentDir,
    parentDir,
    homeDir,
    roots,
    entries,
    truncated
  };
}
