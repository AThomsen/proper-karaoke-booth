[CmdletBinding()]
param(
    [Parameter(Mandatory)][UInt32]$OwnerProcessId,
    [Parameter(Mandatory)][Int64]$OwnerHandle,
    [Parameter(Mandatory)][ValidateSet('menu', 'dialog')][string]$Surface,
    [string]$OutputFile,
    [ValidateSet('', 'Cancel', 'End Show')][string]$Button
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing,System.Windows.Forms
Add-Type -ReferencedAssemblies System.Drawing,System.Windows.Forms -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

public static class EndShowWin32 {
    [StructLayout(LayoutKind.Sequential)]
    struct Rect { public int Left, Top, Right, Bottom; }
    delegate bool WindowCallback(IntPtr window, IntPtr data);
    [DllImport("user32.dll")] static extern bool EnumWindows(WindowCallback callback, IntPtr data);
    [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr window, WindowCallback callback, IntPtr data);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr window, out Rect bounds);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr window);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr window, uint flags);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder text, int length);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder text, int length);
    [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr window, uint message, IntPtr wparam, IntPtr lparam);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr window, uint attribute, out Rect value, int size);
    [DllImport("dwmapi.dll", EntryPoint = "DwmGetWindowAttribute")]
    static extern int GetCloaked(IntPtr window, uint attribute, out int value, int size);

    static List<IntPtr> TopWindows() {
        var list = new List<IntPtr>();
        EnumWindows((window, _) => { list.Add(window); return true; }, IntPtr.Zero);
        return list;
    }
    static uint Owner(IntPtr handle) {
        uint process;
        GetWindowThreadProcessId(handle, out process);
        return process;
    }
    static string Text(IntPtr handle, bool className = false) {
        var text = new StringBuilder(256);
        if (className) GetClassName(handle, text, text.Capacity);
        else GetWindowText(handle, text, text.Capacity);
        return text.ToString();
    }
    static bool Visible(IntPtr handle) {
        int cloaked;
        return IsWindowVisible(handle) && (GetCloaked(handle, 14, out cloaked, sizeof(int)) != 0 || cloaked == 0);
    }
    static Rectangle Bounds(IntPtr handle) {
        Rect r;
        if (DwmGetWindowAttribute(handle, 9, out r, Marshal.SizeOf(typeof(Rect))) != 0 && !GetWindowRect(handle, out r))
            return Rectangle.Empty;
        return Rectangle.FromLTRB(r.Left, r.Top, r.Right, r.Bottom);
    }
    static void VerifyOwner(IntPtr hwnd, uint process) {
        var owner = Owner(hwnd);
        if (owner != process || !Visible(hwnd))
            throw new InvalidOperationException("The requested window is not visible in the disposable Electron process. "
                + "Expected process " + process + ", window owner " + owner + ".");
    }
    public static IntPtr FindSurface(IntPtr host, uint process, bool dialog) {
        VerifyOwner(host, process);
        foreach (var window in TopWindows()) {
            if (window == host || Owner(window) != process || !Visible(window) || GetAncestor(window, 3) != host) continue;
            if (dialog && Text(window) == "End Show") return window;
            if (!dialog && Text(window).Length == 0) return window;
        }
        return IntPtr.Zero;
    }
    static void VerifyUnobstructed(IntPtr hwnd, uint process, Rectangle area) {
        VerifyOwner(hwnd, process);
        foreach (var window in TopWindows()) {
            if (window == hwnd) return;
            if (Owner(window) != process && Visible(window) && Bounds(window).IntersectsWith(area))
                throw new InvalidOperationException("A different process overlaps the disposable capture area.");
        }
        throw new InvalidOperationException("The screenshot window is no longer visible.");
    }
    public static void Capture(IntPtr hwnd, IntPtr popup, uint process, string path) {
        var oldContext = SetThreadDpiAwarenessContext(new IntPtr(-4));
        try {
            var area = Bounds(hwnd);
            // Cut the outermost pixels that can contain the desktop behind rounded corners.
            area.Inflate(-8, -8);
            if (popup != IntPtr.Zero) {
                VerifyOwner(popup, process);
                var menu = Bounds(popup);
                if (!area.Contains(menu)) throw new InvalidOperationException("The full native menu does not fit inside the disposable host.");
                // Include the native title and menu bars and the real popup, without the rest of the desktop workspace.
                area = Rectangle.FromLTRB(area.Left, area.Top,
                    Math.Min(area.Right, Math.Max(area.Left + 430, menu.Right + 16)), Math.Min(area.Bottom, menu.Bottom + 16));
            }
            if (area.Width < 100 || area.Height < 60 || !Screen.FromHandle(hwnd).Bounds.Contains(area))
                throw new InvalidOperationException("The requested disposable capture area is not fully on one display.");
            VerifyUnobstructed(hwnd, process, area);
            using (var bitmap = new Bitmap(area.Width, area.Height))
            using (var graphics = Graphics.FromImage(bitmap)) {
                graphics.CopyFromScreen(area.Location, Point.Empty, area.Size);
                VerifyUnobstructed(hwnd, process, area);
                bitmap.Save(path, ImageFormat.Png);
            }
        } finally {
            if (oldContext != IntPtr.Zero) SetThreadDpiAwarenessContext(oldContext);
        }
    }
    public static void ClickDialogButton(IntPtr dialog, uint process, string label) {
        VerifyOwner(dialog, process);
        if (Text(dialog) != "End Show") throw new InvalidOperationException("The disposable End Show dialog is not visible.");
        var button = IntPtr.Zero;
        EnumChildWindows(dialog, (window, _) => {
            if (Owner(window) == process && IsWindowEnabled(window) && Text(window, true) == "Button" &&
                Text(window).Replace("&", "") == label) { button = window; return false; }
            return true;
        }, IntPtr.Zero);
        if (button == IntPtr.Zero || !PostMessage(button, 0x00F5, IntPtr.Zero, IntPtr.Zero))
            throw new InvalidOperationException("The named native dialog button was not reachable.");
    }
}
'@

$hostWindow = [IntPtr]::new($OwnerHandle)
$dialog = $Surface -eq 'dialog'
if ($Button -and -not $dialog) { throw 'Only End Show dialog actions are supported.' }
$target = [IntPtr]::Zero
for ($attempt = 0; $attempt -lt 45 -and $target -eq [IntPtr]::Zero; $attempt++) {
    $target = [EndShowWin32]::FindSurface($hostWindow, $OwnerProcessId, $dialog)
    if ($target -eq [IntPtr]::Zero) { Start-Sleep -Milliseconds 75 }
}
if ($target -eq [IntPtr]::Zero) { throw "The native $Surface is not owned by the disposable host window." }

if ($OutputFile) {
    $captureWindow = if ($dialog) { $target } else { $hostWindow }
    $popup = if ($dialog) { [IntPtr]::Zero } else { $target }
    for ($attempt = 0; ; $attempt++) {
        try {
            [EndShowWin32]::Capture($captureWindow, $popup, $OwnerProcessId, $OutputFile)
            break
        } catch {
            if ($attempt -ge 7 -or $_.Exception.Message -notlike '*overlaps the disposable capture area*') { throw }
            Start-Sleep -Milliseconds 150
        }
    }
}
if ($Button) { [EndShowWin32]::ClickDialogButton($target, $OwnerProcessId, $Button) }
