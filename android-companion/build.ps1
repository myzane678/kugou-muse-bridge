$ErrorActionPreference = 'Stop'

$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$ProjectRoot = Split-Path -Parent $Root
$WinEnvPath = Join-Path $ProjectRoot 'win-bridge\.env'

if (-not (Test-Path -LiteralPath $WinEnvPath)) {
    throw "Missing $WinEnvPath"
}

$EnvLines = Get-Content -LiteralPath $WinEnvPath
$TokenLine = $EnvLines | Where-Object { $_ -match '^COMPANION_TOKEN=' } | Select-Object -First 1
if (-not $TokenLine) {
    throw "COMPANION_TOKEN not found in $WinEnvPath"
}
$Token = $TokenLine.Substring('COMPANION_TOKEN='.Length).Trim()

$BaseUrlLine = $EnvLines | Where-Object { $_ -match '^COMPANION_BASE_URL=' } | Select-Object -First 1
$BaseUrl = if ($BaseUrlLine) {
    $BaseUrlLine.Substring('COMPANION_BASE_URL='.Length).Trim().TrimEnd('/')
} else {
    'https://mcp.example.com/kugou'
}
if ($BaseUrl -like '*example.com*') {
    Write-Warning "COMPANION_BASE_URL is not set in $WinEnvPath; the APK will ship with the placeholder URL."
}

$LanIps = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
    Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' -and $_.PrefixOrigin -ne 'WellKnown' } |
    Select-Object -ExpandProperty IPAddress -Unique

$Urls = @($BaseUrl, 'http://10.0.2.2:18790')
foreach ($ip in $LanIps) {
    $Urls += "http://${ip}:18790"
}
$UrlLiterals = ($Urls | ForEach-Object { '"' + $_ + '"' }) -join ', '

$GenSrcDir = Join-Path $Root 'build\gen-src\com\zanewilder\kugoucompanion'
New-Item -ItemType Directory -Force -Path $GenSrcDir | Out-Null
$BuildSecretsJava = @"
package com.zanewilder.kugoucompanion;

public final class BuildSecrets {
    public static final String COMPANION_TOKEN = "$Token";
    public static final String[] DEFAULT_URLS = new String[] { $UrlLiterals };
}
"@
[IO.File]::WriteAllText((Join-Path $GenSrcDir 'BuildSecrets.java'), $BuildSecretsJava, [Text.UTF8Encoding]::new($false))

$SdkDir = Join-Path $env:LOCALAPPDATA 'Android\Sdk'
$BuildTools = Join-Path $SdkDir 'build-tools\36.1.0'
$PlatformJar = Join-Path $SdkDir 'platforms\android-36.1\android.jar'
$Aapt2 = Join-Path $BuildTools 'aapt2.exe'
$D8 = Join-Path $BuildTools 'd8.bat'
$ZipAlign = Join-Path $BuildTools 'zipalign.exe'
$ApkSigner = Join-Path $BuildTools 'apksigner.bat'

$JavaBin = 'E:\JAVA 17\bin'
$Javac = Join-Path $JavaBin 'javac.exe'
$Keytool = Join-Path $JavaBin 'keytool.exe'

$BuildDir = Join-Path $Root 'build'
$ResFlatDir = Join-Path $BuildDir 'res-flat'
$GenRDir = Join-Path $BuildDir 'gen-r'
$ClassesDir = Join-Path $BuildDir 'classes'
$DexDir = Join-Path $BuildDir 'dex'
$OutDir = Join-Path $ProjectRoot 'dist'

New-Item -ItemType Directory -Force -Path $ResFlatDir, $GenRDir, $ClassesDir, $DexDir, $OutDir | Out-Null

# 1. Compile resources
& $Aapt2 compile --dir (Join-Path $Root 'res') -o (Join-Path $BuildDir 'res.zip')
if ($LASTEXITCODE -ne 0) { throw 'aapt2 compile failed' }

# 2. Link resources & generate R.java
$UnalignedApk = Join-Path $BuildDir 'app-unaligned.apk'
& $Aapt2 link `
    -I $PlatformJar `
    --manifest (Join-Path $Root 'AndroidManifest.xml') `
    -o $UnalignedApk `
    --java $GenRDir `
    (Join-Path $BuildDir 'res.zip')
if ($LASTEXITCODE -ne 0) { throw 'aapt2 link failed' }

# 3. Compile Java sources
$JavaFiles = @(
    Get-ChildItem (Join-Path $Root 'src') -Recurse -Filter '*.java' | Select-Object -ExpandProperty FullName
    Get-ChildItem $GenSrcDir -Recurse -Filter '*.java' | Select-Object -ExpandProperty FullName
    Get-ChildItem $GenRDir -Recurse -Filter '*.java' | Select-Object -ExpandProperty FullName
)
$CoreLambdaStubs = Join-Path $BuildTools 'core-lambda-stubs.jar'
& $Javac -source 8 -target 8 -encoding UTF-8 -bootclasspath "${PlatformJar};${CoreLambdaStubs}" -d $ClassesDir @JavaFiles
if ($LASTEXITCODE -ne 0) { throw 'javac failed' }

# 4. Dex classes
$ClassFiles = Get-ChildItem $ClassesDir -Recurse -Filter '*.class' | Select-Object -ExpandProperty FullName
& $D8 --min-api 24 --lib $PlatformJar --output $DexDir @ClassFiles
if ($LASTEXITCODE -ne 0) { throw 'd8 failed' }

# 5. Add classes.dex into APK
Push-Location $DexDir
try {
    & (Join-Path $JavaBin 'jar.exe') uf $UnalignedApk classes.dex
    if ($LASTEXITCODE -ne 0) { throw 'jar update apk failed' }
} finally {
    Pop-Location
}

# 6. Zipalign
$AlignedApk = Join-Path $BuildDir 'app-aligned.apk'
& $ZipAlign -f 4 $UnalignedApk $AlignedApk
if ($LASTEXITCODE -ne 0) { throw 'zipalign failed' }

# 7. Sign APK
$Keystore = Join-Path $BuildDir 'companion-debug.jks'
if (-not (Test-Path -LiteralPath $Keystore)) {
    & $Keytool -genkeypair -v -keystore $Keystore -storepass android -alias companion -keypass android -keyalg RSA -keysize 2048 -validity 3650 -dname 'CN=KugouCompanion,O=ZaneWilder,C=CN'
    if ($LASTEXITCODE -ne 0) { throw 'keytool failed' }
}

$FinalApk = Join-Path $OutDir 'KugouCompanion_Mobile.apk'
& $ApkSigner sign --ks $Keystore --ks-pass pass:android --key-pass pass:android --out $FinalApk $AlignedApk
if ($LASTEXITCODE -ne 0) { throw 'apksigner failed' }

& $ApkSigner verify $FinalApk
if ($LASTEXITCODE -ne 0) { throw 'apksigner verify failed' }

Copy-Item -LiteralPath $FinalApk -Destination (Join-Path $OutDir 'KugouCompanion.apk') -Force
Write-Host "Built and signed: $FinalApk"
