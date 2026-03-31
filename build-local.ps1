param(
    [switch]$BumpPatchVersion,
    [string]$TargetVersion
)

$ErrorActionPreference = 'Stop'

function Get-PackageVersion {
    param(
        [Parameter(Mandatory = $true)]
        [string]$PackageJsonPath
    )

    $package = Get-Content $PackageJsonPath -Raw | ConvertFrom-Json
    return [string]$package.version
}

function Get-NextPatchVersion {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Version
    )

    $parts = $Version.Split('.')
    if ($parts.Length -ne 3) {
        throw "SemVer形式ではありません: $Version"
    }

    $major = [int]$parts[0]
    $minor = [int]$parts[1]
    $patch = [int]$parts[2] + 1
    return "$major.$minor.$patch"
}

function Assert-SemVer {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Version
    )

    if ($Version -notmatch '^\d+\.\d+\.\d+$') {
        throw "SemVer形式ではありません: $Version"
    }
}

function Update-VersionStrings {
    param(
        [Parameter(Mandatory = $true)]
        [string]$FilePath,
        [Parameter(Mandatory = $true)]
        [string]$CurrentVersion,
        [Parameter(Mandatory = $true)]
        [string]$NextVersion,
        [Parameter(Mandatory = $true)]
        [int]$ReplaceCount
    )

    $content = Get-Content $FilePath -Raw
    $escapedCurrent = [regex]::Escape($CurrentVersion)
    $pattern = "(?<=`"version`"\s*:\s*`")$escapedCurrent(?=`")"
    $replacements = [regex]::Matches($content, $pattern).Count

    if ($replacements -lt $ReplaceCount) {
        throw "バージョン更新に失敗しました: $FilePath"
    }

    $updated = [regex]::Replace($content, $pattern, $NextVersion)
    Set-Content -Path $FilePath -Value $updated -Encoding UTF8
}

function Resolve-VsceCommand {
    param(
        [Parameter(Mandatory = $true)]
        [string]$ProjectRoot
    )

    $globalVsce = Get-Command vsce -ErrorAction SilentlyContinue
    if ($globalVsce) {
        return @{
            Command = $globalVsce.Source
            Args = @('package', '--allow-missing-repository')
        }
    }

    $localVsceJs = Join-Path $ProjectRoot 'node_modules\@vscode\vsce\vsce'
    if (Test-Path $localVsceJs) {
        $nodeCommand = (Get-Command node -ErrorAction SilentlyContinue)
        if (-not $nodeCommand) {
            throw "Node.js が見つかりません。node コマンドを使える状態にしてください。"
        }

        return @{
            Command = $nodeCommand.Source
            Args = @($localVsceJs, 'package', '--allow-missing-repository')
        }
    }

    throw (
        "vsce が見つかりません。`n`n" +
        "次のどちらかで入れてください:`n" +
        "1. プロジェクトローカル: npm install --save-dev @vscode/vsce`n" +
        "2. グローバル: npm install -g @vscode/vsce`n`n" +
        "導入後は npm run local:install で一発実行できます。"
    )
}

function Resolve-CodeCommand {
    # code.cmd (bin/) が正しい CLI エントリポイント。Code.exe 直接では --install-extension が効かない。
    $codeCmdPath = 'C:\Users\TsubotaniTA\AppData\Local\Programs\Microsoft VS Code\bin\code.cmd'
    if (Test-Path $codeCmdPath) {
        return $codeCmdPath
    }

    $codeCommand = Get-Command code.cmd -ErrorAction SilentlyContinue
    if ($codeCommand) {
        return $codeCommand.Source
    }

    $codeCommand = Get-Command code -ErrorAction SilentlyContinue
    if ($codeCommand) {
        return $codeCommand.Source
    }

    throw "VS Code CLI が見つかりません。`code` コマンドを使える状態にしてください。"
}

function Install-Vsix {
    param(
        [Parameter(Mandatory = $true)]
        [string]$CodeCommand,
        [Parameter(Mandatory = $true)]
        [string]$VsixPath
    )

    $extension = [System.IO.Path]::GetExtension($CodeCommand)
    if ($extension -in @('.cmd', '.bat')) {
        & cmd.exe /d /c "`"$CodeCommand`" --install-extension `"$VsixPath`" --force"
    }
    else {
        & $CodeCommand --install-extension $VsixPath --force
    }

    if ($LASTEXITCODE -ne 0) {
        throw "VSIX インストールに失敗しました。"
    }
}

function Initialize-ProcessEnvironment {
    $volatileEnvironment = $null

    try {
        $volatileEnvironment = Get-ItemProperty 'HKCU:\Volatile Environment' -ErrorAction Stop
    }
    catch {
        $volatileEnvironment = $null
    }

    $fallbackUserProfile = if ($volatileEnvironment -and $volatileEnvironment.USERPROFILE) {
        [string]$volatileEnvironment.USERPROFILE
    }
    else {
        Join-Path $env:SystemDrive ("Users\" + $env:USERNAME)
    }

    $requiredValues = [ordered]@{
        USERPROFILE  = $fallbackUserProfile
        HOMEDRIVE    = if ($volatileEnvironment -and $volatileEnvironment.HOMEDRIVE) { [string]$volatileEnvironment.HOMEDRIVE } else { [System.IO.Path]::GetPathRoot($fallbackUserProfile).TrimEnd('\') }
        HOMEPATH     = if ($volatileEnvironment -and $volatileEnvironment.HOMEPATH) { [string]$volatileEnvironment.HOMEPATH } else { $fallbackUserProfile.Substring(2) }
        APPDATA      = if ($volatileEnvironment -and $volatileEnvironment.APPDATA) { [string]$volatileEnvironment.APPDATA } else { Join-Path $fallbackUserProfile 'AppData\Roaming' }
        LOCALAPPDATA = if ($volatileEnvironment -and $volatileEnvironment.LOCALAPPDATA) { [string]$volatileEnvironment.LOCALAPPDATA } else { Join-Path $fallbackUserProfile 'AppData\Local' }
        HOME         = $fallbackUserProfile
    }

    foreach ($entry in $requiredValues.GetEnumerator()) {
        $currentValue = [Environment]::GetEnvironmentVariable($entry.Key, 'Process')
        if ([string]::IsNullOrWhiteSpace($currentValue) -and -not [string]::IsNullOrWhiteSpace($entry.Value)) {
            [Environment]::SetEnvironmentVariable($entry.Key, $entry.Value, 'Process')
        }
    }
}

$projectRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$packageJsonPath = Join-Path $projectRoot 'package.json'
$packageLockPath = Join-Path $projectRoot 'package-lock.json'

Initialize-ProcessEnvironment

$currentVersion = Get-PackageVersion -PackageJsonPath $packageJsonPath
$targetVersion = $currentVersion

if ($BumpPatchVersion -and $TargetVersion) {
    throw "-BumpPatchVersion と -TargetVersion は同時に指定できません。"
}

if ($TargetVersion) {
    Assert-SemVer -Version $TargetVersion
    $targetVersion = $TargetVersion
}
elseif ($BumpPatchVersion) {
    $targetVersion = Get-NextPatchVersion -Version $currentVersion
}

if ($targetVersion -ne $currentVersion) {
    Update-VersionStrings -FilePath $packageJsonPath -CurrentVersion $currentVersion -NextVersion $targetVersion -ReplaceCount 1
    Update-VersionStrings -FilePath $packageLockPath -CurrentVersion $currentVersion -NextVersion $targetVersion -ReplaceCount 2
}

$vsce = Resolve-VsceCommand -ProjectRoot $projectRoot
$codeCommand = Resolve-CodeCommand

$vsixName = "markdown-a4-preview-$targetVersion.vsix"
$vsixPath = Join-Path $projectRoot $vsixName

if (Test-Path $vsixPath) {
    Remove-Item $vsixPath -Force
}

Push-Location $projectRoot
try {
    & $vsce.Command @($vsce.Args)
    if ($LASTEXITCODE -ne 0) {
        throw "VSIX パッケージ化に失敗しました。"
    }

    Install-Vsix -CodeCommand $codeCommand -VsixPath $vsixPath
}
finally {
    Pop-Location
}

Write-Host "完了: version $targetVersion / $vsixName"
