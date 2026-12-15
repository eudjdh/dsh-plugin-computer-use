#requires -Version 5.1
<#
  DSH computer-use - resident Windows backend.

  Protocol: one JSON object per line on stdin/stdout.
    request  {"id":1,"method":"ax","params":{...}}
    response {"id":1,"ok":true,"result":{...}}
    ready    {"type":"ready","version":"0.1.0",...}

  This process is expected to run at the same integrity as DSH. It sets
  per-monitor-v2 DPI awareness before any UI call; every coordinate it returns
  or accepts is a physical screen pixel unless documented as window-relative.
#>
[CmdletBinding()]
param(
    [string]$LogFile = ''
)

$ErrorActionPreference = 'Stop'
try { [Console]::InputEncoding = New-Object System.Text.UTF8Encoding -ArgumentList $false } catch { }
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding -ArgumentList $false } catch { }
$script:Root = Split-Path -Parent $PSCommandPath
$script:Version = '0.2.0'
$script:HelperMode = 'none'
$script:AddTypeError = ''
$script:Csc = ''
$script:OverlayProcess = $null
$script:OverlayWriter = $null
$script:OverlayPid = 0
$script:InputGuard = $null
$script:InputWindow = $null
$script:OverlayStopEventName = 'DshCuStop-' + $PID
$script:CacheRoot = Join-Path ([IO.Path]::GetTempPath()) 'dsh-cu-build'
$script:OverlayExe = $null

function Write-Log {
    param([string]$Message)
    if ($LogFile) {
        try { Add-Content -LiteralPath $LogFile -Value ("[" + (Get-Date -Format 'HH:mm:ss.fff') + "] " + $Message) -Encoding UTF8 } catch { }
    }
}

function Throw-Code {
    param([string]$Code, [string]$Message)
    throw ($Code + '|' + $Message)
}

function Get-BuildDirectory {
    param([string]$Kind, [string[]]$Paths)
    $hash = ($Paths | ForEach-Object { (Get-FileHash -LiteralPath $_ -Algorithm SHA256).Hash }) -join '-'
    $arch = [IntPtr]::Size
    $dir = Join-Path $script:CacheRoot "$Kind-$arch-$hash"
    [void](New-Item -ItemType Directory -Force -Path $dir)
    foreach ($old in @(Get-ChildItem -LiteralPath $script:CacheRoot -Directory -ErrorAction SilentlyContinue)) {
        if ($old.FullName -ne $dir -and $old.Name -match '^(helper|overlay)-[48]-[0-9A-F-]+$' -and
            $old.LastWriteTimeUtc -lt [DateTime]::UtcNow.AddDays(-7)) {
            Remove-Item -LiteralPath $old.FullName -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
    [IO.Directory]::SetLastWriteTimeUtc($dir, [DateTime]::UtcNow)
    return $dir
}

function Invoke-Compiler {
    param([string]$Compiler, [string]$OutputPath, [string[]]$Arguments, [string]$ErrorCode)
    if (Test-Path -LiteralPath $OutputPath) { return }
    $temp = "$OutputPath.$([Guid]::NewGuid().ToString('N')).tmp"
    try {
        $compilerOutput = & $Compiler ('/out:' + $temp) @Arguments 2>&1
        if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $temp)) {
            Throw-Code $ErrorCode (($compilerOutput | Out-String).Trim())
        }
        try { [IO.File]::Move($temp, $OutputPath) } catch {
            if (-not (Test-Path -LiteralPath $OutputPath)) { throw }
        }
    } finally {
        Remove-Item -LiteralPath $temp -Force -ErrorAction SilentlyContinue
    }
}

# ---------------------------------------------------------------- C# helper
$csPath = Join-Path $script:Root 'helper.cs'
if (-not (Test-Path -LiteralPath $csPath)) { throw 'helper.cs not found next to backend.ps1' }
$source = [IO.File]::ReadAllText($csPath, [Text.Encoding]::UTF8)
try {
    Add-Type -AssemblyName System.Drawing -ErrorAction Stop
    Add-Type -TypeDefinition $source -ReferencedAssemblies @('System.Drawing') -ErrorAction Stop
    $script:HelperMode = 'Add-Type'
} catch {
    $script:AddTypeError = $_.Exception.Message
    $cscCandidates = @()
    if ([Environment]::Is64BitProcess) { $cscCandidates += (Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe') }
    $cscCandidates += (Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe')
    $csc = $cscCandidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
    if (-not $csc) { throw ('no C# compiler: ' + $script:AddTypeError) }
    $script:Csc = $csc
    $dllFile = Join-Path (Get-BuildDirectory 'helper' @($csPath)) 'DshCu.dll'
    Invoke-Compiler $csc $dllFile @('/nologo', '/target:library', '/optimize+', '/r:System.dll', '/r:System.Drawing.dll', $csPath) 'HELPER_COMPILE'
    [Reflection.Assembly]::Load([IO.File]::ReadAllBytes($dllFile)) | Out-Null
    $script:HelperMode = 'csc'
}

Add-Type -AssemblyName UIAutomationClient -ErrorAction Stop
$script:SetDpiError = [DshCu.Native]::SetPerMonitorV2()
$script:Dpi = [DshCu.Native]::Awareness()
[DshCu.WindowEvents]::Start()

# ---------------------------------------------------------------- overlay process
function Get-OverlayCsc {
    if ($script:Csc -and (Test-Path -LiteralPath $script:Csc)) { return $script:Csc }
    $candidates = @()
    if ([Environment]::Is64BitProcess) { $candidates += (Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe') }
    $candidates += (Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe')
    $found = $candidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
    if (-not $found) { Throw-Code 'OVERLAY_COMPILER' 'csc.exe not found; cannot compile the overlay.' }
    $script:Csc = $found
    return $found
}

function Get-OverlayReferences {
    $fw = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319'
    if (-not (Test-Path -LiteralPath (Join-Path $fw 'WPF\PresentationFramework.dll'))) {
        $fw = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319'
    }
    $refs = @(
        (Join-Path $fw 'WPF\PresentationFramework.dll'),
        (Join-Path $fw 'WPF\PresentationCore.dll'),
        (Join-Path $fw 'WPF\WindowsBase.dll'),
        (Join-Path $fw 'System.Xaml.dll'),
        (Join-Path $fw 'System.Web.Extensions.dll'),
        (Join-Path $fw 'System.Drawing.dll'),
        (Join-Path $fw 'System.Windows.Forms.dll'),
        (Join-Path $fw 'System.dll'),
        (Join-Path $fw 'System.Core.dll')
    )
    foreach ($ref in $refs) {
        if (-not (Test-Path -LiteralPath $ref)) { Throw-Code 'OVERLAY_REFERENCE' ('missing WPF reference: ' + $ref) }
    }
    return ,$refs
}

function Build-Overlay {
    $source = Join-Path $script:Root 'overlay.cs'
    $manifest = Join-Path $script:Root 'overlay.manifest'
    if (-not (Test-Path -LiteralPath $source)) { Throw-Code 'OVERLAY_SOURCE' 'overlay.cs does not exist.' }
    $paths = @($source)
    if (Test-Path -LiteralPath $manifest) { $paths += $manifest }
    $script:OverlayExe = Join-Path (Get-BuildDirectory 'overlay' $paths) 'overlay.exe'
    $csc = Get-OverlayCsc
    $references = Get-OverlayReferences
    $compilerArgs = @('/nologo', '/target:winexe', '/optimize+') + ($references | ForEach-Object { '/r:' + $_ })
    if (Test-Path -LiteralPath $manifest) { $compilerArgs += ('/win32manifest:' + $manifest) }
    $compilerArgs += @($source)
    Invoke-Compiler $csc $script:OverlayExe $compilerArgs 'OVERLAY_COMPILE'
}

function Start-Overlay {
    Build-Overlay
    [DshCu.OverlaySignal]::Start($script:OverlayStopEventName)
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $script:OverlayExe
    $psi.Arguments = '--stop-event "' + $script:OverlayStopEventName + '"'
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardInput = $true
    $psi.RedirectStandardError = $false
    $proc = [System.Diagnostics.Process]::Start($psi)
    $script:OverlayProcess = $proc
    $script:OverlayPid = $proc.Id
    $script:OverlayWriter = New-Object System.IO.StreamWriter($proc.StandardInput.BaseStream, (New-Object System.Text.UTF8Encoding($false)))
    $script:OverlayWriter.AutoFlush = $true
    Write-Log ('overlay started pid=' + $proc.Id)
}

function Stop-Overlay {
    try {
        if ($script:OverlayWriter) {
            $script:OverlayWriter.Flush()
            $script:OverlayWriter.Close()
        }
    } catch { }
    try {
        if ($script:OverlayProcess -and -not $script:OverlayProcess.HasExited) { $script:OverlayProcess.Kill() }
    } catch { }
    $script:OverlayWriter = $null
    $script:OverlayProcess = $null
    $script:OverlayPid = 0
}

function Invoke-Overlay {
    param($Params)
    if ($null -eq $script:OverlayProcess -or $script:OverlayProcess.HasExited) {
        Stop-Overlay
        Start-Overlay
    }
    $json = $Params | ConvertTo-Json -Depth 20 -Compress
    $script:OverlayWriter.WriteLine($json)
    $script:OverlayWriter.Flush()
    return [pscustomobject]@{ pid = $script:OverlayPid }
}

# ---------------------------------------------------------------- helpers
function Get-WindowList {
    $fg = [long][DshCu.Native]::Foreground()
    $items = New-Object System.Collections.ArrayList
    foreach ($record in [DshCu.Native]::TopLevelWindows($false)) {
        if (-not $record.Visible) { continue }
        if ($record.W -le 0 -or $record.H -le 0) { continue }
        if ($script:OverlayPid -ne 0 -and [int]$record.Pid -eq $script:OverlayPid) { continue }
        [void]$items.Add([pscustomobject]@{
                id          = [long]$record.Handle
                title       = [string]$record.Title
                pid         = [int]$record.Pid
                ownerHwnd   = [long]$record.Owner
                isDialog    = ([long]$record.Owner -ne 0 -or [string]$record.ClassName -eq '#32770')
                className   = [string]$record.ClassName
                processName = [string]$record.ProcessName
                bounds      = @([int]$record.X, [int]$record.Y, [int]$record.W, [int]$record.H)
                minimized   = [bool]$record.Minimized
                foreground  = ([long]$record.Handle -eq $fg)
                integrity   = [string]$record.Integrity
            })
    }
    return ,$items.ToArray()
}

function Get-WindowInfo {
    param([long]$WindowId)
    $record = [DshCu.Native]::WindowInfo($WindowId)
    if ($null -eq $record) { Throw-Code 'WINDOW_GONE' "窗口 hwnd=$WindowId 不存在。" }
    return [pscustomobject]@{
        id          = [long]$record.Handle
        title       = [string]$record.Title
        pid         = [int]$record.Pid
        ownerHwnd   = [long]$record.Owner
        isDialog    = ([long]$record.Owner -ne 0 -or [string]$record.ClassName -eq '#32770')
        className   = [string]$record.ClassName
        processName = [string]$record.ProcessName
        bounds      = @([int]$record.X, [int]$record.Y, [int]$record.W, [int]$record.H)
        minimized   = [bool]$record.Minimized
        foreground  = [bool]$record.Foreground
        generation  = [DshCu.WindowEvents]::VersionFor($WindowId)
        backendPid  = $PID
        visible     = [bool]$record.Visible
        integrity   = [string]$record.Integrity
    }
}

function Get-ShortRole {
    param($Role)
    $text = [string]$Role
    if ($text -like 'ControlType.*') { return $text.Substring('ControlType.'.Length) }
    return $text
}

function Get-ActionsHint {
    param([string]$ShortRole)
    $actions = @(switch ($ShortRole) {
            'Button' { 'invoke' }
            'Hyperlink' { 'invoke' }
            'MenuItem' { 'invoke' }
            'CheckBox' { 'toggle' }
            'RadioButton' { 'select' }
            'TabItem' { 'select' }
            'ListItem' { 'select' }
            'ComboBox' { 'expand' }
            'Edit' { 'setValue' }
            'Document' { 'setValue' }
            'TreeItem' { 'expand'; 'select' }
            default { }
        })
    return $actions
}

function Get-MsaaSnapshot {
    param(
        [long]$WindowId,
        $Window,
        [int]$MaxNodes = 800,
        [int]$MaxDepth = 30,
        [bool]$IncludeOffscreen = $false
    )
    $acc = $null
    try { $acc = [DshCu.Native]::GetAccessible($WindowId) } catch { Throw-Code 'AX_FAILED' ('窗口的 MSAA 树不可读: ' + $_.Exception.Message) }
    if ($null -eq $acc) { Throw-Code 'AX_FAILED' '窗口的 MSAA 树不可读。' }

    $roleNames = @{
        0x01 = 'TitleBar'; 0x02 = 'MenuBar'; 0x03 = 'ScrollBar'; 0x04 = 'Grip'; 0x05 = 'Sound';
        0x06 = 'Cursor'; 0x07 = 'Caret'; 0x08 = 'Alert'; 0x09 = 'Window'; 0x0A = 'Client';
        0x0B = 'MenuPopup'; 0x0C = 'MenuItem'; 0x0D = 'ToolTip'; 0x0E = 'Application'; 0x0F = 'Document';
        0x10 = 'Pane'; 0x11 = 'ScrollBar'; 0x12 = 'Graphic'; 0x13 = 'StaticText'; 0x14 = 'Group';
        0x15 = 'PropertyPage'; 0x16 = 'ToolBar'; 0x17 = 'StatusBar'; 0x18 = 'Table'; 0x19 = 'ColumnHeader';
        0x1A = 'RowHeader'; 0x1B = 'Column'; 0x1C = 'Row'; 0x1D = 'Cell'; 0x1E = 'Hyperlink';
        0x20 = 'Unknown'; 0x21 = 'List'; 0x22 = 'ListItem'; 0x23 = 'Tree'; 0x24 = 'TreeItem';
        0x25 = 'TabItem'; 0x26 = 'PropertyPage'; 0x27 = 'Indicator'; 0x28 = 'Graphic'; 0x29 = 'Text';
        0x2A = 'Text'; 0x2B = 'Button'; 0x2C = 'CheckBox'; 0x2D = 'RadioButton'; 0x2E = 'ComboBox';
        0x2F = 'ComboBox'; 0x30 = 'ProgressBar'; 0x31 = 'Dial'; 0x32 = 'HotkeyField'; 0x33 = 'Slider';
        0x34 = 'Spinner'; 0x35 = 'Diagram'; 0x36 = 'Animation'; 0x37 = 'Equation'; 0x38 = 'ButtonDropDown';
        0x39 = 'ButtonMenu'; 0x3A = 'ButtonDropDownGrid'; 0x3B = 'Whitespace'; 0x3C = 'Tab'; 0x3D = 'Clock';
        0x3E = 'SplitButton'; 0x3F = 'IPAddress'
    }

    $nodes = New-Object System.Collections.ArrayList
    $elements = New-Object System.Collections.ArrayList
    $lines = New-Object System.Collections.ArrayList
    $watch = [Diagnostics.Stopwatch]::StartNew()
    $truncated = $false
    $stack = New-Object System.Collections.Stack
    $stack.Push(@($acc, 0, '0'))

    while ($stack.Count -gt 0) {
        if ($nodes.Count -ge $MaxNodes -or $watch.ElapsedMilliseconds -gt 8000) { $truncated = $true; break }
        $item = $stack.Pop()
        $obj = $item[0]
        $depth = [int]$item[1]
        $path = [string]$item[2]
        if ($null -eq $obj) { continue }

        $role = 0
        $name = ''
        $state = 0
        $action = ''
        $x = 0; $y = 0; $w = 0; $h = 0
        try { $role = [int]$obj.accRole(0) } catch { }
        try { $name = [string]$obj.accName(0) } catch { }
        try { $state = [int]$obj.accState(0) } catch { }
        try { $action = [string]$obj.accDefaultAction(0) } catch { }
        try { [void]$obj.accLocation([ref]$x, [ref]$y, [ref]$w, [ref]$h, 0) } catch { }

        $name = ($name -replace '\s+', ' ').Trim()
        if ($name.Length -gt 120) { $name = $name.Substring(0, 119) + [char]0x2026 }
        $offscreen = (($state -band 0x8000) -ne 0) -or (($state -band 0x10000) -ne 0)
        if ($offscreen -and -not $IncludeOffscreen -and $depth -gt 0) { continue }
        $short = 'Unknown'
        if ($roleNames.ContainsKey($role)) { $short = [string]$roleNames[$role] }
        $actions = @()
        if ($action.Length -gt 0) { $actions = @('invoke') }
        $isRoot = ($depth -eq 0 -and $nodes.Count -eq 0)
        $isActionableRole = @('Button', 'Edit', 'CheckBox', 'RadioButton', 'ComboBox', 'MenuItem', 'TabItem', 'ListItem', 'TreeItem', 'Hyperlink', 'Slider', 'Spinner') -contains $short
        if (-not $isRoot -and $name.Length -eq 0 -and -not $isActionableRole) { continue }

        $bbox = $null
        if ($w -gt 0 -and $h -gt 0) { $bbox = @([int]$x, [int]$y, [int]$w, [int]$h) }
        $elementId = 'msaa:' + $path
        $index = $nodes.Count + 1
        [void]$nodes.Add([pscustomobject]@{
                index        = [int]$index
                depth        = [int]$depth
                role         = [string]$role
                name         = [string]$name
                className    = ''
                automationId = ''
                framework    = 'msaa'
                bbox         = $bbox
                enabled      = (($state -band 0x1) -eq 0)
                offscreen    = [bool]$offscreen
                hwnd         = 0
                actionable   = [bool](($actions.Count -gt 0) -or ($null -ne $bbox))
                actions      = @($actions)
                elementId    = $elementId
                isPassword   = (($state -band 0x20000000) -ne 0)
                focused      = (($state -band 0x4) -ne 0)
            })
        [void]$elements.Add($obj)

        $line = '[' + $index + '] ' + $short
        if ($name.Length -gt 0) { $line += ' "' + $name.Replace('"', '\"') + '"' }
        if ($null -ne $bbox) { $line += ' @(' + $bbox[0] + ',' + $bbox[1] + ') ' + $bbox[2] + 'x' + $bbox[3] } else { $line += ' @(?)' }
        if ($offscreen) { $line += ' offscreen' }
        if (($state -band 0x1) -ne 0) { $line += ' disabled' }
        if ($actions.Count -gt 0) { $line += ' actionable' }
        if (($state -band 0x20000000) -ne 0) { $line += ' password' }
        $line += ' ref=' + $elementId
        [void]$lines.Add($line)

        $count = 0
        try { $count = [int]$obj.accChildCount } catch { }
        if ($depth -lt $MaxDepth) {
            for ($i = $count; $i -ge 1; $i--) {
                try {
                    $child = $obj.accChild($i)
                    if ($null -ne $child) { $stack.Push(@($child, $depth + 1, ($path + '.' + $i))) }
                } catch { }
            }
        }
    }
    $watch.Stop()

    $canonical = ($nodes | ForEach-Object {
            $hashName = ([string]$_.name) -replace '(?i)(内存用量|memory usage|memory|MB|GB|\d+(\.\d+)?\s*(ms|s|%|MB|GB|分钟|小时|秒|秒钟)|\d+(\.\d+)?\s*tok\s*/\s*(s|秒)|刚刚|\d{1,2}:\d{2}(:\d{2})?)', ''
            [string]$_.role + '|' + $hashName + '|' + [string]$_.elementId + '|' + (($_.bbox | ForEach-Object { [string]$_ }) -join ',') + '|' + [string]$_.enabled + '|' + [string]$_.offscreen
        }) -join "`n"
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $hash = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($canonical))).Replace('-', '').ToLowerInvariant() } finally { $sha.Dispose() }

    return [pscustomobject]@{
        window           = $Window
        nodes            = $nodes.ToArray()
        elements         = $elements.ToArray()
        text             = ($lines -join "`n")
        treeHash         = $hash
        count            = [int]$nodes.Count
        truncated        = [bool]$truncated
        elapsedMs        = [long]$watch.ElapsedMilliseconds
        source           = 'msaa'
        windows          = Get-WindowList
        foreground       = [long][DshCu.Native]::Foreground()
        maxNodes         = [int]$MaxNodes
        maxDepth         = [int]$MaxDepth
        includeOffscreen = [bool]$IncludeOffscreen
    }
}
function Get-Snapshot {
    param(
        [long]$WindowId,
        [int]$MaxNodes = 800,
        [int]$MaxDepth = 30,
        [bool]$IncludeOffscreen = $false
    )
    $window = Get-WindowInfo $WindowId
    if ($window.minimized) { Throw-Code 'WINDOW_MINIMIZED' '窗口已最小化；先 activate，再 observe。' }

    $root = $null
    try { $root = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$WindowId) } catch { }
    if ($null -eq $root) {
        try {
            $handleCondition = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NativeWindowHandleProperty, [int]$WindowId)
            $root = [System.Windows.Automation.AutomationElement]::RootElement.FindFirst([System.Windows.Automation.TreeScope]::Children, $handleCondition)
        } catch { }
    }
    if ($null -eq $root) {
        try {
            $pidCondition = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ProcessIdProperty, [int]$window.pid)
            $root = [System.Windows.Automation.AutomationElement]::RootElement.FindFirst([System.Windows.Automation.TreeScope]::Children, $pidCondition)
        } catch { }
    }
    if ($null -eq $root) { return Get-MsaaSnapshot -WindowId $WindowId -Window $window -MaxNodes $MaxNodes -MaxDepth $MaxDepth -IncludeOffscreen $IncludeOffscreen }

    $nodes = New-Object System.Collections.ArrayList
    $elements = New-Object System.Collections.ArrayList
    $lines = New-Object System.Collections.ArrayList
    $watch = [Diagnostics.Stopwatch]::StartNew()
    $truncated = $false

    # Chromium exposes page content through FindAll(Descendants), but its
    # TreeWalker child chain stops at the Document. Build a flat numbered list;
    # unnamed structural Panes/Groups are noise and are skipped.
    $all = $null
    try { $all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition) } catch { }
    if ($null -eq $all) { return Get-MsaaSnapshot -WindowId $WindowId -Window $window -MaxNodes $MaxNodes -MaxDepth $MaxDepth -IncludeOffscreen $IncludeOffscreen }

    $allElements = New-Object System.Collections.ArrayList
    [void]$allElements.Add($root)
    for ($i = 0; $i -lt $all.Count; $i++) { [void]$allElements.Add($all.Item($i)) }

    $actionableRoles = @('Button', 'Edit', 'CheckBox', 'RadioButton', 'ComboBox', 'MenuItem', 'TabItem', 'ListItem', 'TreeItem', 'Hyperlink', 'Slider', 'Spinner')

    for ($i = 0; $i -lt $allElements.Count; $i++) {
        if ($nodes.Count -ge $MaxNodes -or $watch.ElapsedMilliseconds -gt 8000) { $truncated = $true; break }
        $element = $allElements[$i]
        $current = $null
        try { $current = $element.Current } catch { continue }
        if ($null -eq $current) { continue }

        $role = 'ControlType.Unknown'
        try { if ($current.ControlType) { $role = [string]$current.ControlType.ProgrammaticName } } catch { }
        $short = Get-ShortRole $role
        $name = [string]$current.Name
        $name = ($name -replace '\s+', ' ').Trim()
        if ($name.Length -gt 120) { $name = $name.Substring(0, 119) + [char]0x2026 }
        $offscreen = $false
        try { $offscreen = [bool]$current.IsOffscreen } catch { }
        if ($offscreen -and -not $IncludeOffscreen -and $i -ne 0) { continue }
        $hwnd = 0
        try { $hwnd = [long]$current.NativeWindowHandle } catch { }
        $actions = Get-ActionsHint $short
        $actionable = ($actions.Count -gt 0) -or ($hwnd -ne 0)
        $isRoot = ($i -eq 0)
        $isActionableRole = $actionableRoles -contains $short
        if (-not $isRoot -and $name.Length -eq 0 -and $hwnd -eq 0 -and -not $isActionableRole) { continue }

        $className = ''
        try { $className = [string]$current.ClassName } catch { }
        $automationId = ''
        try { $automationId = [string]$current.AutomationId } catch { }
        $framework = ''
        try { $framework = [string]$current.FrameworkId } catch { }
        $isPassword = $false
        try { $isPassword = [bool]$current.IsPassword } catch { }
        $focused = $false
        try { $focused = [bool]$current.HasKeyboardFocus } catch { }
        $runtimeId = ''
        try { $runtimeId = (($element.GetRuntimeId() | ForEach-Object { [string]$_ }) -join '.') } catch { }
        $elementId = if ($runtimeId.Length -gt 0) { 'uia:' + $runtimeId } else { 'uia:' + $automationId + ':' + $className + ':' + $i }
        $enabled = $true
        try { $enabled = [bool]$current.IsEnabled } catch { }
        $bbox = $null
        try {
            $rect = $current.BoundingRectangle
            if (-not $rect.IsEmpty) { $bbox = @([int]$rect.X, [int]$rect.Y, [int]$rect.Width, [int]$rect.Height) }
        } catch { }

        $index = $nodes.Count + 1
        [void]$nodes.Add([pscustomobject]@{
                index        = [int]$index
                depth        = 0
                role         = [string]$role
                name         = [string]$name
                className    = [string]$className
                automationId = [string]$automationId
                framework    = [string]$framework
                bbox         = $bbox
                enabled      = [bool]$enabled
                offscreen    = [bool]$offscreen
                hwnd         = [long]$hwnd
                actionable   = [bool]$actionable
                actions      = @($actions)
                elementId    = $elementId
                isPassword   = $isPassword
                focused      = $focused
            })
        [void]$elements.Add($element)

        $line = '[' + $index + '] ' + $short
        if ($name.Length -gt 0) { $line += ' "' + $name.Replace('"', '\"') + '"' }
        if ($null -ne $bbox) {
            $line += ' @(' + $bbox[0] + ',' + $bbox[1] + ') ' + $bbox[2] + 'x' + $bbox[3]
        } else {
            $line += ' @(?)'
        }
        if ($offscreen) { $line += ' offscreen' }
        if (-not $enabled) { $line += ' disabled' }
        if ($actionable) { $line += ' actionable' }
        if ($isPassword) { $line += ' password' }
        $line += ' ref=' + $elementId
        [void]$lines.Add($line)
    }    $watch.Stop()

    $canonical = ($nodes | ForEach-Object {
            $hashName = ([string]$_.name) -replace '(?i)(内存用量|memory usage|memory|MB|GB|\d+(\.\d+)?\s*(ms|s|%|MB|GB|分钟|小时|秒|秒钟)|\d+(\.\d+)?\s*tok\s*/\s*(s|秒)|刚刚|\d{1,2}:\d{2}(:\d{2})?)', ''
            [string]$_.role + '|' + $hashName + '|' + [string]$_.elementId + '|' + (($_.bbox | ForEach-Object { [string]$_ }) -join ',') + '|' + [string]$_.enabled + '|' + [string]$_.offscreen
        }) -join "`n"
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $hash = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($canonical))).Replace('-', '').ToLowerInvariant()
    } finally {
        $sha.Dispose()
    }

    return [pscustomobject]@{
        window           = $window
        nodes            = $nodes.ToArray()
        elements         = $elements.ToArray()
        text             = ($lines -join "`n")
        treeHash         = $hash
        count            = [int]$nodes.Count
        truncated        = [bool]$truncated
        elapsedMs        = [long]$watch.ElapsedMilliseconds
        source           = 'uia'
        windows          = Get-WindowList
        foreground       = [long][DshCu.Native]::Foreground()
        maxNodes         = [int]$MaxNodes
        maxDepth         = [int]$MaxDepth
        includeOffscreen = [bool]$IncludeOffscreen
    }
}

function Get-AxResult {
    param($Snapshot)
    return [pscustomobject]@{
        window           = $Snapshot.window
        nodes            = $Snapshot.nodes
        text             = $Snapshot.text
        treeHash         = $Snapshot.treeHash
        count            = $Snapshot.count
        truncated        = $Snapshot.truncated
        elapsedMs        = $Snapshot.elapsedMs
        source           = $Snapshot.source
        windows          = $Snapshot.windows
        foreground       = $Snapshot.foreground
        maxNodes         = $Snapshot.maxNodes
        maxDepth         = $Snapshot.maxDepth
        includeOffscreen = $Snapshot.includeOffscreen
    }
}

function Get-NodeCenter {
    param($Node)
    if ($null -eq $Node -or $null -eq $Node.bbox) { return $null }
    return @([int]($Node.bbox[0] + [Math]::Floor($Node.bbox[2] / 2)), [int]($Node.bbox[1] + [Math]::Floor($Node.bbox[3] / 2)))
}

function Get-PointerTarget {
    param($Window, $Node, $X, $Y)
    if ($null -ne $Node) {
        if ($null -eq $Node.bbox) { Throw-Code 'NO_ACTION' '目标元素没有可用坐标。' }
        return Get-NodeCenter $Node
    }
    if ($null -eq $X -or $null -eq $Y) { Throw-Code 'INVALID_ARGS' '需要 x 和 y。' }
    return @([int]($Window.bounds[0] + $X), [int]($Window.bounds[1] + $Y))
}

function Get-ButtonNumber {
    param([string]$Button)
    switch ($Button) {
        'right' { return 1 }
        'middle' { return 2 }
        default { return 0 }
    }
}

function Assert-InputAllowed {
    if ([DshCu.OverlaySignal]::IsStopped() -or
        ($script:InputGuard -and -not [IO.Directory]::Exists($script:InputGuard))) {
        Throw-Code 'ABORTED' '已取消，停止发送后续输入。已送达的输入可能已改变界面，请重新 observe。'
    }
    if ($null -ne $script:InputWindow -and
        [DshCu.WindowEvents]::VersionFor($script:InputWindow.id) -ne $script:InputWindow.generation) {
        Throw-Code 'STALE_STATE' '目标窗口或所属对话框已变化，请重新 observe。'
    }
}

function Assert-PointerTarget {
    param($Window, [int]$X, [int]$Y)
    Assert-InputAllowed
    $cursor = @([DshCu.Native]::CursorPos())
    if ($cursor[0] -ne $X -or $cursor[1] -ne $Y) {
        Throw-Code 'POINTER_MOVED' '光标已偏离目标点，停止发送鼠标输入。请重新 observe。'
    }
    if (-not [DshCu.Native]::WindowOwnsPoint($Window.id, $X, $Y)) {
        Throw-Code 'OCCLUDED' "目标点 ($X,$Y) 不属于目标窗口，停止发送鼠标输入。"
    }
}

function Invoke-PointerClick {
    param($Window, $Node, $X, $Y, [string]$Button = 'left', [int]$Count = 1)
    if ($null -ne $Node -and $null -ne $Node.bbox) {
        $sx = [int]($Node.bbox[0] + [Math]::Floor($Node.bbox[2] / 2))
        $sy = [int]($Node.bbox[1] + [Math]::Floor($Node.bbox[3] / 2))
    } else {
        $sx = [int]($Window.bounds[0] + $X)
        $sy = [int]($Window.bounds[1] + $Y)
    }
    if (-not [DshCu.Native]::WindowOwnsPoint($Window.id, $sx, $sy)) {
        Throw-Code 'OCCLUDED' "目标点 ($sx,$sy) 不属于目标窗口；未点击。"
    }
    Assert-InputAllowed
    if (-not [DshCu.Native]::MoveTo($sx, $sy)) { Throw-Code 'INPUT_FAILED' '无法将光标移到目标点。' }
    Start-Sleep -Milliseconds 30
    for ($clickIndex = 0; $clickIndex -lt $Count; $clickIndex++) {
        Assert-PointerTarget $Window $sx $sy
        $err = [DshCu.Native]::Click((Get-ButtonNumber $Button), 1)
        if ($err -ne 0) { Throw-Code 'INPUT_FAILED' "SendInput mouse failed win32=$err" }
        if ($clickIndex + 1 -lt $Count) { Start-Sleep -Milliseconds 50 }
    }
    Start-Sleep -Milliseconds 120
    return 'pointer'
}

function Invoke-PatternAction {
    param($Element, $Node, $Window, [string]$Pattern, [string]$Value, [string]$Direction)
    $isUia = $Element -is [System.Windows.Automation.AutomationElement]
    if ($isUia) {
        $p = $null
        switch ($Pattern) {
            'invoke' { if ($Element.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$p)) { Assert-InputAllowed; $p.Invoke(); return 'uia_invoke' } }
            'toggle' { if ($Element.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$p)) { Assert-InputAllowed; $p.Toggle(); return 'uia_toggle' } }
            'select' { if ($Element.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$p)) { Assert-InputAllowed; $p.Select(); return 'uia_select' } }
            'expand' { if ($Element.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$p)) { Assert-InputAllowed; $p.Expand(); return 'uia_expand' } }
            'collapse' { if ($Element.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$p)) { Assert-InputAllowed; $p.Collapse(); return 'uia_collapse' } }
            'value' { if ($Element.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$p)) { Assert-InputAllowed; $p.SetValue([string]$Value); return 'uia_value' } }
            'scroll' {
                if ($Element.TryGetCurrentPattern([System.Windows.Automation.ScrollPattern]::Pattern, [ref]$p)) {
                    $h = [System.Windows.Automation.ScrollAmount]::NoAmount
                    $v = [System.Windows.Automation.ScrollAmount]::NoAmount
                    switch ($Direction) {
                        'down' { $v = [System.Windows.Automation.ScrollAmount]::LargeIncrement }
                        'up' { $v = [System.Windows.Automation.ScrollAmount]::LargeDecrement }
                        'right' { $h = [System.Windows.Automation.ScrollAmount]::LargeIncrement }
                        'left' { $h = [System.Windows.Automation.ScrollAmount]::LargeDecrement }
                    }
                    Assert-InputAllowed
                    $p.Scroll($h, $v)
                    return 'uia_scroll'
                }
            }
        }
        Throw-Code 'NO_PATTERN' ('元素不支持 UIA 模式 ' + $Pattern + '。')
    }
    if ($Node.hwnd -ne 0 -and $Pattern -eq 'invoke') {
        $action = ''
        try {
            $acc = [DshCu.Native]::GetAccessible([long]$Node.hwnd)
            $action = [string]$acc.accDefaultAction(0)
        } catch { }
        if ($action.Length -gt 0) {
            Assert-InputAllowed
            try { $acc.accDoDefaultAction(0); return 'msaa' } catch { }
        }
    }
    Throw-Code 'NO_PATTERN' ('元素不支持模式 ' + $Pattern + '。')
}
function Invoke-ElementAction {
    param($Element, $Node, $Window)
    $isUia = $Element -is [System.Windows.Automation.AutomationElement]
    if ($isUia) {
    $pattern = $null
    if ($Element.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
        Assert-InputAllowed
        $pattern.Invoke()
        return 'uia_invoke'
    }
    if ($Element.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$pattern)) {
        Assert-InputAllowed
        $pattern.Toggle()
        return 'uia_toggle'
    }
    if ($Element.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pattern)) {
        Assert-InputAllowed
        $pattern.Select()
        return 'uia_select'
    }
    if ($Element.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$pattern)) {
        Assert-InputAllowed
        $pattern.Expand()
        return 'uia_expand'
    }

    if (-not $isUia -and $null -ne $Element) {
        try {
            $msaaAction = [string]$Element.accDefaultAction(0)
            if ($msaaAction.Length -gt 0) {
                Assert-InputAllowed
                $Element.accDoDefaultAction(0)
                return 'msaa'
            }
        } catch { }
    }
    }

    if ($Node.hwnd -ne 0) {
        $action = ''
        try {
            $acc = [DshCu.Native]::GetAccessible([long]$Node.hwnd)
            $action = [string]$acc.accDefaultAction(0)
        } catch { }
        if ($action.Length -gt 0) {
            Assert-InputAllowed
            try { $acc.accDoDefaultAction(0); return 'msaa' } catch { }
        }
    }
    if ($null -eq $Node.bbox) { Throw-Code 'NO_ACTION' '元素没有可用的 UIA 动作，也没有坐标。' }
    [void](Invoke-PointerClick -Window $Window -Node $Node -X 0 -Y 0 -Button 'left' -Count 1)
    return 'pointer'
}

function Set-WindowForegroundForInput {
    param($Window)
    Assert-InputAllowed
    $fgBefore = [long][DshCu.Native]::Foreground()
    if ($fgBefore -ne $Window.id) {
        [void][DshCu.Native]::Activate($Window.id)
        Start-Sleep -Milliseconds 80
    }
    $fg = [long][DshCu.Native]::Foreground()
    if ($fg -ne $Window.id) {
        Throw-Code 'FOCUS_FAILED' "无法把窗口 hwnd=$($Window.id) 切到前台（foreground=$fg）；未发送任何键盘输入。"
    }
    return $fgBefore
}

function Invoke-TypeAction {
    param($Element, $Node, $Window, [string]$Text, [bool]$Approved)
    $fgBefore = Set-WindowForegroundForInput $Window
    Assert-InputAllowed
    $uiaTarget = $Element -is [System.Windows.Automation.AutomationElement]
    $focusRequired = $false
    if ($uiaTarget) {
        $canFocus = $false
        try { $canFocus = [bool]$Element.Current.IsKeyboardFocusable } catch { $canFocus = $false }
        if ($canFocus) {
            try { $Element.SetFocus(); $focusRequired = $true } catch { Throw-Code 'FOCUS_FAILED' '指定的元素无法取得焦点。' }
        }
    }
    Start-Sleep -Milliseconds 40
    Assert-InputAllowed
    $focused = $true
    if ($focusRequired) { try { $focused = [bool]$Element.Current.HasKeyboardFocus } catch { $focused = $false } }
    if ([long][DshCu.Native]::Foreground() -ne $Window.id -or -not $focused) {
        Throw-Code 'FOCUS_FAILED' '输入前目标窗口或控件已失去焦点；未发送文字。'
    }
    Assert-FocusedFieldAllowed $Approved
    $sent = [DshCu.Native]::TypeUnicode($Text)
    $expected = $Text.Length * 2
    if ($sent -ne $expected) { Throw-Code 'INPUT_PARTIAL' "Unicode 输入只发送了 $sent/$expected 个事件；可能有部分文字已输入。" }
    Start-Sleep -Milliseconds 150
    return [pscustomobject]@{ via = 'sendinput'; foregroundChanged = (([long][DshCu.Native]::Foreground()) -ne $fgBefore) }
}

function Get-VirtualKey {
    param([string]$Key)
    $name = $Key.ToLowerInvariant()
    $map = @{
        'ctrl' = 0x11; 'control' = 0x11; 'shift' = 0x10; 'alt' = 0x12; 'win' = 0x5B; 'meta' = 0x5B
        'enter' = 0x0D; 'return' = 0x0D; 'tab' = 0x09; 'esc' = 0x1B; 'escape' = 0x1B
        'space' = 0x20; 'backspace' = 0x08; 'delete' = 0x2E; 'del' = 0x2E
        'home' = 0x24; 'end' = 0x23; 'pageup' = 0x21; 'pagedown' = 0x22
        'left' = 0x25; 'up' = 0x26; 'right' = 0x27; 'down' = 0x28
        'insert' = 0x2D; 'capslock' = 0x14
    }
    if ($map.ContainsKey($name)) { return [int]$map[$name] }
    if ($name -match '^f([1-9]|1[0-2])$') { return 0x70 + [int]$Matches[1] - 1 }
    if ($name.Length -eq 1) {
        $ch = [char]::ToUpperInvariant($name[0])
        if ([char]::IsLetterOrDigit($ch)) { return [int]$ch }
    }
    Throw-Code 'UNKNOWN_KEY' "不认识的按键: $Key"
}

function Invoke-KeyAction {
    param($Keys, $Window, [bool]$Approved)
    $flat = New-Object System.Collections.ArrayList
    foreach ($key in $Keys) {
        foreach ($part in ([string]$key -split '\+')) {
            if ($part.Trim().Length -gt 0) { [void]$flat.Add($part.Trim()) }
        }
    }
    $target = [string]$flat[$flat.Count - 1]
    $modifiers = @()
    if ($flat.Count -gt 1) { $modifiers = @($flat[0..($flat.Count - 2)]) }
    $targetVk = Get-VirtualKey $target
    $modifierVks = @($modifiers | ForEach-Object { Get-VirtualKey $_ })
    $fgBefore = Set-WindowForegroundForInput $Window
    Assert-FocusedFieldAllowed $Approved
    $pressedKeys = New-Object System.Collections.ArrayList
    try {
        foreach ($vk in (@($modifierVks) + @($targetVk))) {
            Assert-InputAllowed
            if ([long][DshCu.Native]::Foreground() -ne $Window.id) {
                Throw-Code 'FOCUS_FAILED' '输入前目标窗口已失去焦点；已停止发送后续按键。'
            }
            $err = [DshCu.Native]::KeyVk($vk, $true)
            if ($err -ne 0) { Throw-Code 'INPUT_FAILED' "SendInput key failed win32=$err" }
            [void]$pressedKeys.Add($vk)
            Start-Sleep -Milliseconds 20
        }
    } finally {
        for ($index = $pressedKeys.Count - 1; $index -ge 0; $index--) {
            [void][DshCu.Native]::KeyVk($pressedKeys[$index], $false)
        }
    }
    Start-Sleep -Milliseconds 120
    return [pscustomobject]@{ via = 'sendinput'; foregroundChanged = (([long][DshCu.Native]::Foreground()) -ne $fgBefore) }
}

function Assert-FocusedFieldAllowed {
    param([bool]$Approved)
    if ($Approved) { return }
    $isPassword = $false
    try { $isPassword = [bool][System.Windows.Automation.AutomationElement]::FocusedElement.Current.IsPassword } catch { }
    if ($isPassword) { Throw-Code 'APPROVAL_REQUIRED' '当前焦点在密码字段。请重新 observe，交由用户确认。' }
}

function Invoke-SetValueAction {
    param($Element, $Value)
    $pattern = $null
    if (-not $Element.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$pattern)) {
        Throw-Code 'NO_ACTION' '该元素不支持 ValuePattern，不能 set_value。'
    }
    Assert-InputAllowed
    $pattern.SetValue([string]$Value)
    Start-Sleep -Milliseconds 120
    return 'uia_value'
}

function Invoke-ScrollAction {
    param($Window, $Node, $X, $Y, [string]$Direction, [int]$Amount)
    if ($null -ne $Node -and $null -ne $Node.bbox) {
        $sx = [int]($Node.bbox[0] + [Math]::Floor($Node.bbox[2] / 2))
        $sy = [int]($Node.bbox[1] + [Math]::Floor($Node.bbox[3] / 2))
    } elseif ($null -ne $X -and $null -ne $Y) {
        $sx = [int]($Window.bounds[0] + $X)
        $sy = [int]($Window.bounds[1] + $Y)
    } else {
        $sx = [int]($Window.bounds[0] + [Math]::Floor($Window.bounds[2] / 2))
        $sy = [int]($Window.bounds[1] + [Math]::Floor($Window.bounds[3] / 2))
    }
    if (-not [DshCu.Native]::WindowOwnsPoint($Window.id, $sx, $sy)) {
        Throw-Code 'OCCLUDED' "滚动目标点 ($sx,$sy) 不属于目标窗口。"
    }
    Assert-InputAllowed
    if (-not [DshCu.Native]::MoveTo($sx, $sy)) { Throw-Code 'INPUT_FAILED' '无法将光标移到滚动目标点。' }
    Start-Sleep -Milliseconds 30
    $delta = 120 * $Amount
    $horizontal = $false
    switch ($Direction) {
        'up' { $delta = $delta }
        'down' { $delta = -$delta }
        'right' { $horizontal = $true }
        'left' { $horizontal = $true; $delta = -$delta }
    }
    Assert-PointerTarget $Window $sx $sy
    $err = [DshCu.Native]::Wheel($delta, $horizontal)
    if ($err -ne 0) { Throw-Code 'INPUT_FAILED' "SendInput wheel failed win32=$err" }
    Start-Sleep -Milliseconds 150
    return 'pointer'
}

function Invoke-DragAction {
    param($Window, $Node, $X, $Y, [int]$ToX, [int]$ToY, [string]$Button = 'left')
    $sx, $sy = Get-PointerTarget $Window $Node $X $Y
    $ex = [int]($Window.bounds[0] + $ToX)
    $ey = [int]($Window.bounds[1] + $ToY)
    if (-not [DshCu.Native]::WindowOwnsPoint($Window.id, $sx, $sy) -or -not [DshCu.Native]::WindowOwnsPoint($Window.id, $ex, $ey)) {
        Throw-Code 'OCCLUDED' '拖拽起点或终点不属于目标窗口。'
    }
    Assert-InputAllowed
    if (-not [DshCu.Native]::MoveTo($sx, $sy)) { Throw-Code 'INPUT_FAILED' '无法移动到拖拽起点。' }
    Start-Sleep -Milliseconds 30
    Assert-PointerTarget $Window $sx $sy
    $buttonNumber = Get-ButtonNumber $Button
    $err = [DshCu.Native]::Button($buttonNumber, $true)
    if ($err -ne 0) { Throw-Code 'INPUT_FAILED' "SendInput drag-down failed win32=$err" }
    try {
        $px = $sx
        $py = $sy
        for ($step = 1; $step -le 8; $step++) {
            Assert-PointerTarget $Window $px $py
            $px = $sx + [int](($ex - $sx) * $step / 8)
            $py = $sy + [int](($ey - $sy) * $step / 8)
            if (-not [DshCu.Native]::MoveTo($px, $py)) { Throw-Code 'INPUT_FAILED' '拖拽移动失败。' }
            Start-Sleep -Milliseconds 20
        }
    } finally {
        $releaseError = [DshCu.Native]::Button($buttonNumber, $false)
    }
    if ($releaseError -ne 0) { Throw-Code 'INPUT_PARTIAL' "SendInput drag-up failed win32=$releaseError" }
    Start-Sleep -Milliseconds 150
    return 'pointer_drag'
}

function Invoke-Input {
    param($Params)


    $windowId = [long]$Params.windowId
    $event = $Params.event
    $type = [string]$event.type
    $window = Get-WindowInfo $windowId
    if ($window.minimized) { Throw-Code 'WINDOW_MINIMIZED' '窗口已最小化；先 activate，再 observe。' }

    if (($Params.backendPid -and [int]$Params.backendPid -ne $PID) -or
        ($null -ne $Params.windowGeneration -and [long]$Params.windowGeneration -ne $window.generation) -or
        ($Params.windowPid -and [int]$Params.windowPid -ne $window.pid) -or
        ($Params.windowBounds -and (($Params.windowBounds -join ',') -ne ($window.bounds -join ',')))) {
        return [pscustomobject]@{ ok = $false; code = 'STALE_STATE'; message = '窗口身份或范围已变化。请重新 observe。' }
    }

    $known = @($Params.knownWindowIds | ForEach-Object { [long]$_ })
    $windowsNow = Get-WindowList
    $new = @($windowsNow | Where-Object {
        $known -notcontains $_.id -and ($_.title -or $_.foreground -or $_.isDialog -or $_.pid -eq $window.pid)
    })
    if ($new.Count -gt 0) {
        return [pscustomobject]@{ ok = $false; code = 'NEW_WINDOW'; message = "检测到新窗口 hwnd=$($new[0].id) `"$($new[0].title)`"；动作已中止，未注入任何输入。"; window = $new[0]; newWindows = $new; windows = $windowsNow }
    }
    if (-not ($windowsNow | Where-Object { $_.id -eq $windowId })) {
        return [pscustomobject]@{ ok = $false; code = 'WINDOW_GONE'; message = "窗口 hwnd=$windowId 已不存在。" }
    }

    $maxNodes = if ($null -ne $Params.maxNodes) { [int]$Params.maxNodes } else { 800 }
    $maxDepth = if ($null -ne $Params.maxDepth) { [int]$Params.maxDepth } else { 30 }
    $includeOffscreen = [bool]$Params.includeOffscreen
    $fresh = Get-Snapshot -WindowId $windowId -MaxNodes $maxNodes -MaxDepth $maxDepth -IncludeOffscreen $includeOffscreen
    if ($Params.treeHash -and $fresh.treeHash -ne [string]$Params.treeHash) {
        return [pscustomobject]@{ ok = $false; code = 'STALE_STATE'; message = '界面在观察之后已经变化；动作未注入任何输入。请使用返回的最新树重新决策。'; latest = (Get-AxResult $fresh) }
    }

    $index = 0
    if ($null -ne $Params.elementIndex) { $index = [int]$Params.elementIndex }
    $node = $null
    $element = $null
    if ($index -gt 0) {
        if ($index -gt $fresh.nodes.Count) {
        return [pscustomobject]@{ ok = $false; code = 'STALE_STATE'; message = '界面在观察之后已经变化；动作未注入任何输入。请使用返回的最新树重新决策。'; latest = (Get-AxResult $fresh) }
        }
        $node = $fresh.nodes[$index - 1]
        if ($Params.elementRole -and $node.role -ne [string]$Params.elementRole) {
        return [pscustomobject]@{ ok = $false; code = 'STALE_STATE'; message = '界面在观察之后已经变化；动作未注入任何输入。请使用返回的最新树重新决策。'; latest = (Get-AxResult $fresh) }
        }
        if ($node.isPassword -and -not $Params.approved -and $type -in @('type', 'key', 'setValue', 'perform')) {
            Throw-Code 'APPROVAL_REQUIRED' '目标是受保护字段，需要用户确认。'
        }
        if ($Params.elementId -and $node.elementId -cne [string]$Params.elementId) {
            return [pscustomobject]@{ ok = $false; code = 'STALE_STATE'; message = '元素身份已变化；未发送输入。'; latest = (Get-AxResult $fresh) }
        }
        $element = $fresh.elements[$index - 1]
    }

    $via = ''
    $foregroundChanged = $false
    $foregroundRestored = $false
    $foregroundBefore = [long][DshCu.Native]::Foreground()
    $foregroundVersion = [DshCu.WindowEvents]::ForegroundVersion()
    $script:InputWindow = $window
    try {
        Assert-InputAllowed
        switch ($type) {
            'invoke' {
                $via = Invoke-ElementAction -Element $element -Node $node -Window $window
            }
            'click' {
                $button = if ($event.button) { [string]$event.button } else { 'left' }
                $count = if ($event.count) { [int]$event.count } else { 1 }
                $via = Invoke-PointerClick -Window $window -Node $node -X $event.x -Y $event.y -Button $button -Count $count
            }
            'type' {
                $text = [string]$event.text
                $typed = Invoke-TypeAction -Element $element -Node $node -Window $window -Text $text -Approved ([bool]$Params.approved)
                $via = $typed.via
                $foregroundChanged = $typed.foregroundChanged
            }
            'key' {
                $keys = @($event.keys | ForEach-Object { [string]$_ })
                $pressed = Invoke-KeyAction -Keys $keys -Window $window -Approved ([bool]$Params.approved)
                $via = $pressed.via
                $foregroundChanged = $pressed.foregroundChanged
            }
            'setValue' {
                $via = Invoke-SetValueAction -Element $element -Value $event.value
            }
            'perform' {
                $via = Invoke-PatternAction -Element $element -Node $node -Window $window -Pattern ([string]$event.pattern) -Value ([string]$event.value) -Direction ([string]$event.direction)
            }
            'scroll' {
                $via = Invoke-ScrollAction -Window $window -Node $node -X $event.x -Y $event.y -Direction ([string]$event.direction) -Amount ([int]$event.amount)
            }
            'move' {
                $x, $y = Get-PointerTarget $window $node $event.x $event.y
                if (-not [DshCu.Native]::WindowOwnsPoint($windowId, $x, $y)) { Throw-Code 'OCCLUDED' '目标点不属于目标窗口。' }
                Assert-InputAllowed
                if (-not [DshCu.Native]::MoveTo($x, $y)) { Throw-Code 'INPUT_FAILED' '无法移动光标。' }
                $via = 'pointer'
            }
            'drag' {
                $via = Invoke-DragAction -Window $window -Node $node -X $event.x -Y $event.y -ToX $event.toX -ToY $event.toY -Button ([string]$event.button)
            }
            default { Throw-Code 'UNKNOWN_ACTION' "未知 event.type=$type" }
        }
    } catch {
        $message = $_.Exception.Message
        if ($message -match 'ElementNotAvailable|element is not available|stale') {
            $latest = $null
            try { $latest = Get-AxResult (Get-Snapshot -WindowId $windowId -MaxNodes $maxNodes -MaxDepth $maxDepth -IncludeOffscreen $includeOffscreen) } catch { }
            return [pscustomobject]@{ ok = $false; code = 'STALE_STATE'; message = '操作期间控件失效。请重新检查界面，再决定是否重试。'; latest = $latest }
        }
        throw
    } finally {
        $script:InputWindow = $null
    }

    Start-Sleep -Milliseconds 180
    $after = $null
    $observationError = $null
    $observationCode = $null
    $windowsAfter = $null
    try {
        if (-not (Get-WindowInfo $windowId).visible) { Throw-Code 'WINDOW_GONE' '操作后窗口已关闭或隐藏。' }
        $after = Get-AxResult (Get-Snapshot -WindowId $windowId -MaxNodes $maxNodes -MaxDepth $maxDepth -IncludeOffscreen $includeOffscreen)
    } catch {
        $observationError = $_.Exception.Message
        if ($observationError -match '^([A-Z0-9_]+)\|') { $observationCode = $Matches[1] }
        try { $windowsAfter = Get-WindowList } catch { }
    }
    if ($Params.restoreForeground -and $type -in @('type', 'key') -and $foregroundBefore -gt 0 -and
        $foregroundBefore -ne $windowId -and [DshCu.Native]::IsWindowAlive($foregroundBefore) -and
        [DshCu.Native]::Foreground() -eq $windowId -and -not [DshCu.OverlaySignal]::IsStopped() -and
        [DshCu.WindowEvents]::ForegroundVersion() -le ($foregroundVersion + 1) -and
        (-not $script:InputGuard -or [IO.Directory]::Exists($script:InputGuard))) {
        $foregroundRestored = [DshCu.Native]::Activate($foregroundBefore) -eq $foregroundBefore
        if (-not $foregroundRestored) { Write-Log "foreground restore failed hwnd=$foregroundBefore" }
    }
    return [pscustomobject]@{
        ok                = $true
        via               = $via
        dispatched        = $true
        foregroundChanged = [bool]$foregroundChanged
        foregroundRestored = $foregroundRestored
        cursor            = @([DshCu.Native]::CursorPos())
        after             = $after
        observationError  = $observationError
        observationCode   = $observationCode
        windows           = $windowsAfter
        foreground        = [long][DshCu.Native]::Foreground()
    }
}

function Get-Describe {
    $metrics = [DshCu.Native]::Metrics()
    $displays = @([DshCu.Native]::Monitors() | ForEach-Object {
            [pscustomobject]@{
                device    = [string]$_.Device
                x         = [int]$_.X; y = [int]$_.Y; w = [int]$_.W; h = [int]$_.H
                workX     = [int]$_.WorkX; workY = [int]$_.WorkY; workW = [int]$_.WorkW; workH = [int]$_.WorkH
                primary   = [bool]$_.Primary
                dpi       = [int]$_.DpiX
                scale     = $(if ($_.DpiX -gt 0) { [Math]::Round($_.DpiX / 96.0, 3) } else { $null })
                mode      = [string]$_.Mode
                frequency = [int]$_.Frequency
            }
        })
    return [pscustomobject]@{
        platform      = 'windows'
        version       = $script:Version
        pid           = $PID
        helper        = $script:HelperMode
        dpiAwareness  = [DshCu.Native]::Awareness()
        setDpiError   = $script:SetDpiError
        displays      = $displays
        virtualScreen = [pscustomobject]@{ x = [int]$metrics[4]; y = [int]$metrics[5]; w = [int]$metrics[2]; h = [int]$metrics[3] }
        capabilities  = [pscustomobject]@{
            ax             = 'uia'
            axSource       = 'uia'
            axActions      = $true
            msaa           = $true
            backgroundClick = $true
            unicode        = $true
            screenshot     = $true
            coordinateSpace = 'physical'
            stateEpoch     = $true
            diff           = $true
            systemPointer  = $true
        }
        foreground    = [long][DshCu.Native]::Foreground()
        integrity     = [DshCu.Native]::IntegrityLevel()
        elevated      = [DshCu.Native]::IsElevated()
        windows       = @(Get-WindowList).Count
        remoteSession = ($metrics[6] -ne 0)
        lastInput     = [DshCu.Native]::LastInputTick()
    }
}

function Get-Diagnose {
    $info = Get-Describe
    $uia = [pscustomobject]@{ ok = $false; count = 0; elapsedMs = 0; error = '' }
    if ($info.foreground -ne 0) {
        try {
            $snap = Get-Snapshot -WindowId $info.foreground -MaxNodes 200 -MaxDepth 20
            $uia = [pscustomobject]@{ ok = $true; count = $snap.count; elapsedMs = $snap.elapsedMs; error = '' }
        } catch {
            $uia = [pscustomobject]@{ ok = $false; count = 0; elapsedMs = 0; error = $_.Exception.Message }
        }
    }
    return [pscustomobject]@{
        describe = $info
        uia      = $uia
        cursor   = @([DshCu.Native]::CursorPos())
        now      = (Get-Date).ToString('o')
    }
}

function Invoke-Method {
    param([string]$Method, $Params)
    if ($Method -in @('input', 'activate', 'launch')) { Assert-InputAllowed }
    switch ($Method) {
        'describe' { return Get-Describe }
        'windows' {
            $list = Get-WindowList
            return [pscustomobject]@{ foreground = [long][DshCu.Native]::Foreground(); windows = $list }
        }
        'ax' {
            $maxNodes = if ($null -ne $Params.maxNodes) { [int]$Params.maxNodes } else { 800 }
            $maxDepth = if ($null -ne $Params.maxDepth) { [int]$Params.maxDepth } else { 30 }
            $snap = Get-Snapshot -WindowId ([long]$Params.windowId) -MaxNodes $maxNodes -MaxDepth $maxDepth -IncludeOffscreen ([bool]$Params.includeOffscreen)
            return Get-AxResult $snap
        }
        'input' { return Invoke-Input -Params $Params }
        'screenshot' {
            $window = Get-WindowInfo ([long]$Params.windowId)
    if ($window.minimized) { Throw-Code 'WINDOW_MINIMIZED' '窗口已最小化；先 activate，再 observe。' }
            $path = [string]$Params.outPath
            $dir = Split-Path -Parent $path
            if ($dir) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
            $bmp = $null; $graphics = $null; $pen = $null; $font = $null; $brush = $null
            try {
                $bmp = [DshCu.Native]::Capture($window.bounds[0], $window.bounds[1], $window.bounds[2], $window.bounds[3])
                $scale = 1.0
                if ($null -ne $Params.scale) { $scale = [double]$Params.scale }
                if ($scale -lt 0.1) { $scale = 0.1 }; if ($scale -gt 4) { $scale = 4 }
                $region = $null
                if ($null -ne $Params.region -and $Params.region.Count -eq 4) {
                    $rx = [int]$Params.region[0]; $ry = [int]$Params.region[1]; $rw = [int]$Params.region[2]; $rh = [int]$Params.region[3]
                    if ($rw -gt 0 -and $rh -gt 0 -and $rx -ge 0 -and $ry -ge 0 -and ($rx + $rw) -le $bmp.Width -and ($ry + $rh) -le $bmp.Height) {
                        $crop = $bmp.Clone((New-Object System.Drawing.Rectangle($rx, $ry, $rw, $rh)), $bmp.PixelFormat)
                        $bmp.Dispose(); $bmp = $crop; $region = @($rx, $ry, $rw, $rh)
                    } else { Throw-Code 'INVALID_ARGS' '截图区域必须完整位于目标窗口内。' }
                }
                if ($scale -ne 1.0) {
                    $nw = [int]($bmp.Width * $scale); $nh = [int]($bmp.Height * $scale)
                    if ($nw -gt 0 -and $nh -gt 0) {
                        Add-Type -AssemblyName System.Drawing
                        $scaled = New-Object System.Drawing.Bitmap($nw, $nh)
                        $g2 = [System.Drawing.Graphics]::FromImage($scaled)
                        $g2.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
                        $g2.DrawImage($bmp, 0, 0, $nw, $nh)
                        $g2.Dispose(); $bmp.Dispose(); $bmp = $scaled
                    }
                }
                $gridSize = if ($null -ne $Params.gridSize) { [int]$Params.gridSize } else { 200 }
                if ($gridSize -lt 40) { $gridSize = 40 }
                if ([bool]$Params.grid) {
                    Add-Type -AssemblyName System.Drawing
                    $graphics = [System.Drawing.Graphics]::FromImage($bmp)
                    $pen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(210, 91, 140, 255), 2)
                    $fill = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(170, 8, 13, 24))
                    $font = New-Object System.Drawing.Font('Consolas', 13)
                    $brush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(240, 245, 255))
                    $step = [int]($gridSize * $scale); if ($step -lt 20) { $step = 20 }
                    $offsetX = if ($null -ne $region) { [int]$region[0] } else { 0 }
                    $offsetY = if ($null -ne $region) { [int]$region[1] } else { 0 }
                    for ($x = 0; $x -lt $bmp.Width; $x += $step) {
                        $graphics.DrawLine($pen, $x, 0, $x, $bmp.Height)
                        $label = [string]([int]($offsetX + ($x / $scale)))
                        $graphics.FillRectangle($fill, $x, 0, 52, 20)
                        $graphics.DrawString($label, $font, $brush, ($x + 3), 2)
                    }
                    for ($y = 0; $y -lt $bmp.Height; $y += $step) {
                        $graphics.DrawLine($pen, 0, $y, $bmp.Width, $y)
                        $label = [string]([int]($offsetY + ($y / $scale)))
                        $graphics.FillRectangle($fill, 0, $y, 52, 20)
                        $graphics.DrawString($label, $font, $brush, 3, ($y + 2))
                    }
                }
                [DshCu.Native]::SavePng($bmp, $path)
            } finally {
                if ($graphics) { $graphics.Dispose() }; if ($pen) { $pen.Dispose() }; if ($font) { $font.Dispose() }; if ($brush) { $brush.Dispose() }; if ($fill) { $fill.Dispose() }; if ($bmp) { $bmp.Dispose() }
            }
            $outImg = [System.Drawing.Image]::FromFile($path)
            $outW = $outImg.Width; $outH = $outImg.Height; $outImg.Dispose()
            return [pscustomobject]@{ path = $path; width = $outW; height = $outH; bytes = (Get-Item -LiteralPath $path).Length; gridSize = $gridSize; grid = [bool]$Params.grid; scale = $scale; region = $region }
        }
        'activate' {
            [void](Get-WindowInfo ([long]$Params.windowId))
            Assert-InputAllowed
            $fg = [DshCu.Native]::Activate([long]$Params.windowId)
            return [pscustomobject]@{ foreground = [long]$fg; window = [long]$Params.windowId }
        }
        'diagnose' { return Get-Diagnose }
        'launch' {
            $app = [string]$Params.app
            if ([string]::IsNullOrWhiteSpace($app)) { Throw-Code 'INVALID_ARGS' 'launch 需要 app。' }
            $appArgs = @()
            if ($null -ne $Params.args) { $appArgs = @($Params.args | ForEach-Object { [string]$_ }) }
            Assert-InputAllowed
            try {
                if ($appArgs.Count -gt 0) { Start-Process -FilePath $app -ArgumentList $appArgs | Out-Null }
                else { Start-Process -FilePath $app | Out-Null }
            } catch {
                Throw-Code 'LAUNCH_FAILED' ('启动失败: ' + $_.Exception.Message)
            }
            Start-Sleep -Milliseconds 600
            return [pscustomobject]@{ app = $app; foreground = [long][DshCu.Native]::Foreground(); windows = Get-WindowList }
        }
        'overlay' { return Invoke-Overlay -Params $Params }
        'overlay/resume' {
            [DshCu.OverlaySignal]::Resume()
            if ($null -ne $script:OverlayProcess -and -not $script:OverlayProcess.HasExited) {
                return Invoke-Overlay -Params @{ phase = 'resume'; visible = $false }
            }
            return
        }
        'shutdown' { Stop-Overlay; return [pscustomobject]@{ ok = $true } }
        default { Throw-Code 'UNKNOWN_METHOD' "未知方法: $Method" }
    }
}

# ---------------------------------------------------------------- main loop
$ready = [pscustomobject]@{
    type    = 'ready'
    version = $script:Version
    pid     = $PID
    helper  = $script:HelperMode
    dpi     = $script:Dpi
}
[Console]::Out.WriteLine(($ready | ConvertTo-Json -Compress))
[Console]::Out.Flush()

while ($true) {
    $line = $null
    try { $line = [Console]::In.ReadLine() } catch { break }
    if ($null -eq $line) { break }
    $line = $line.Trim()
    if ($line.Length -eq 0) { continue }

    $request = $null
    try { $request = $line | ConvertFrom-Json } catch { continue }
    $id = $request.id
    $script:InputGuard = $request.params.inputGuard
    try {
        $result = Invoke-Method -Method ([string]$request.method) -Params $request.params
        $response = [pscustomobject]@{ id = $id; ok = $true; result = $result }
    } catch {
        $message = $_.Exception.Message
        $code = 'BACKEND_ERROR'
        $text = $message
        if ($message -match '^([A-Z0-9_]+)\|([\s\S]*)$') {
            $code = $Matches[1]
            $text = $Matches[2]
        }
        $response = [pscustomobject]@{ id = $id; ok = $false; error = [pscustomobject]@{ code = $code; message = $text } }
    } finally {
        $script:InputGuard = $null
    }
    try {
        $json = $response | ConvertTo-Json -Depth 40 -Compress
        [Console]::Out.WriteLine($json)
        [Console]::Out.Flush()
    } catch {
        $fallback = [pscustomobject]@{ id = $id; ok = $false; error = [pscustomobject]@{ code = 'SERIALIZE_FAILED'; message = $_.Exception.Message } }
        [Console]::Out.WriteLine(($fallback | ConvertTo-Json -Depth 5 -Compress))
        [Console]::Out.Flush()
    }
    if ([string]$request.method -eq 'shutdown') { break }
}

Stop-Overlay
