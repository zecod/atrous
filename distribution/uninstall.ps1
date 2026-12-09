param([switch]$Quiet, [string]$RegisterVersion)

# Atrous's Installed Apps entry (its own key: an installed herdr-app keeps its).
$atrousUninstallKey = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\io.github.zecod.atrous'

function Register-AtrousUninstall($Destination, $Version, $RegistryPath = $atrousUninstallKey) {
    $shell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $uninstall = '"' + $shell + '" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + (Join-Path $Destination 'uninstall.ps1') + '"'
    $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($RegistryPath)
    try {
        $key.SetValue('DisplayName', 'Atrous')
        $key.SetValue('DisplayVersion', $Version)
        $key.SetValue('Publisher', 'zecod')
        $key.SetValue('URLInfoAbout', 'https://github.com/zecod/atrous')
        $key.SetValue('InstallLocation', $Destination)
        $key.SetValue('DisplayIcon', '"' + (Join-Path $Destination 'atrous.exe') + '",0')
        $key.SetValue('UninstallString', $uninstall)
        $key.SetValue('QuietUninstallString', $uninstall + ' -Quiet')
        $key.SetValue('NoModify', 1)
        $key.SetValue('NoRepair', 1)
    } finally {
        $key.Close()
    }
}

function Get-AtrousInstallArtifacts($Destination) {
    $parent = Split-Path $Destination
    if (-not (Test-Path -LiteralPath $parent)) { return }
    $name = Split-Path $Destination -Leaf
    Get-ChildItem -LiteralPath $parent -Force | Where-Object {
        $_.Name -eq $name -or $_.Name -like "$name.old*" -or
        $_.Name -like "$name.new*" -or $_.Name -like "$name.install-*" -or
        $_.Name -eq "$name.download"
    }
}

function Remove-AtrousUserPath($Destination, $RegistryPath) {
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($RegistryPath, $true)
    if (-not $key) { return }
    try {
        $raw = $key.GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
        if ($raw -isnot [string]) { return }
        $kept = ($raw -split ';' | Where-Object { $_.Trim().TrimEnd('\') -ine $Destination.TrimEnd('\') }) -join ';'
        if ($kept -cne $raw) {
            $key.SetValue('Path', $kept, $key.GetValueKind('Path'))
            # Notify Explorer and other applications without rewriting their PATH.
            [Environment]::SetEnvironmentVariable('ATROUS_INSTALLING', '1', 'User')
            [Environment]::SetEnvironmentVariable('ATROUS_INSTALLING', $null, 'User')
        }
    } finally {
        $key.Close()
    }
}

# Whether a process's executable lives in one of $Dirs or below (conpty\).
function Test-AtrousProcessIn($Process, $Dirs) {
    $path = $Process.Path
    if (-not $path) { return $false }
    foreach ($dir in $Dirs) {
        if ($path.StartsWith($dir.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) { return $true }
    }
    return $false
}

function Stop-AtrousProcess($Process, $What) {
    if ($Process.HasExited) { return }
    try { $Process.Kill() }
    catch { if (-not $Process.HasExited) { throw } }
    if (-not $Process.WaitForExit(5000)) { throw "$What did not quit (PID $($Process.Id))." }
}

function Remove-AtrousApp($Destination, $Menu, $RegistryPath, $EnvironmentPath) {
    $dirs = @($Destination) + @(Get-AtrousInstallArtifacts $Destination | Where-Object PSIsContainer | ForEach-Object FullName)
    foreach ($process in Get-Process -Name 'atrous' -ErrorAction SilentlyContinue) {
        if (-not (Test-AtrousProcessIn $process $dirs)) { continue }
        if ($process.CloseMainWindow() -and $process.WaitForExit(3000)) { continue }
        Stop-AtrousProcess $process 'Atrous'
    }
    # The core ships inside Atrous and goes with it: Windows won't delete the
    # files of a program still running. A planned stop first, then whatever
    # still runs from the folder (its terminals' holders, conpty).
    $cores = @(Get-Process -Name 'atrous-core', 'atc' -ErrorAction SilentlyContinue | Where-Object { Test-AtrousProcessIn $_ $dirs })
    if ($cores) {
        try {
            $stop = Start-Process -FilePath $cores[0].Path -ArgumentList 'server', 'stop' -WindowStyle Hidden -PassThru
            if (-not $stop.WaitForExit(10000)) { Stop-AtrousProcess $stop 'atrous-core server stop' }
        } catch {}
        foreach ($process in Get-Process -Name 'atrous-core', 'atc', 'OpenConsole' -ErrorAction SilentlyContinue) {
            if (Test-AtrousProcessIn $process $dirs) { Stop-AtrousProcess $process 'atrous-core' }
        }
    }

    # Closing the app can apply an update. Enumerate again after it exits.
    # Remove the app binary and staging folders before unregistering so a failed
    # uninstall keeps its Installed Apps entry and uninstall.ps1 for retry.
    foreach ($artifact in Get-AtrousInstallArtifacts $Destination | Where-Object FullName -ne $Destination) {
        Remove-Item -LiteralPath $artifact.FullName -Recurse -Force
    }
    if (Test-Path -LiteralPath $Destination) {
        foreach ($item in Get-ChildItem -LiteralPath $Destination -Force | Where-Object Name -ne 'uninstall.ps1') {
            Remove-Item -LiteralPath $item.FullName -Recurse -Force
        }
    }

    if ($Menu -and (Test-Path -LiteralPath $Menu)) {
        Remove-Item -LiteralPath $Menu -Force
    }
    Remove-AtrousUserPath $Destination $EnvironmentPath
    [Microsoft.Win32.Registry]::CurrentUser.DeleteSubKeyTree($RegistryPath, $false)

    if (Test-Path -LiteralPath $Destination) {
        Remove-Item -LiteralPath $Destination -Recurse -Force
    }
}

# The source installer and tests use these functions without running removal.
if ($MyInvocation.InvocationName -eq '.') { return }
$ErrorActionPreference = 'Stop'
$dir = Join-Path $env:LOCALAPPDATA 'Programs\atrous'
if ($RegisterVersion) {
    Register-AtrousUninstall $dir $RegisterVersion
    return
}

# Windows won't remove a directory while it's a process's working directory.
Set-Location -LiteralPath ([IO.Path]::GetTempPath())
[IO.Directory]::SetCurrentDirectory((Get-Location).ProviderPath)
$programs = [Environment]::GetFolderPath('Programs')
$menu = if ($programs) { Join-Path $programs 'Atrous.lnk' }
try {
    Remove-AtrousApp $dir $menu $atrousUninstallKey 'Environment'
    if (-not $Quiet) {
        Write-Host 'Atrous was uninstalled, with its core: the terminals it ran have ended. Your settings stay in ~\.config\atrous; delete that folder to remove them too.'
    }
} catch {
    if (-not $Quiet) {
        Write-Host "Could not uninstall Atrous: $_"
        if ([Environment]::UserInteractive) {
            try { Read-Host 'Press Enter to close' | Out-Null } catch {}
        }
    }
    throw
}
