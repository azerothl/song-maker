param(
    [Parameter(Mandatory = $true)]
    [string] $CacheDir,
    [string] $PythonExe = 'python',
    [switch] $Cpu
)

$ErrorActionPreference = 'Stop'
$revision = 'd5563d9031e95fdaa3e5a73d5020b9a0df61adb6'
$sha = 'abcfccf65446752a057f4a302c941479a54b7560ebf8d7bca039d2ea98e64cfc'
$runtime = Join-Path $CacheDir 'models/bandit-v2'
New-Item -ItemType Directory -Force -Path $runtime | Out-Null
$lock = [IO.File]::Open((Join-Path $runtime '.install.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
try {
    $ready = Join-Path $runtime '.ready'
    $python = Join-Path $runtime 'venv/Scripts/python.exe'
    $upstream = Join-Path $runtime 'upstream'
    $weights = Join-Path $runtime 'checkpoint-multi.ckpt'
    $variant = if ($Cpu) { 'cpu' } else { 'cu128' }
    if (Test-Path -LiteralPath $ready) { Remove-Item -LiteralPath $ready }

    if (!(Test-Path -LiteralPath $upstream)) {
        $zip = Join-Path $runtime "upstream-$revision.zip"
        curl.exe -fsSL --retry 2 "https://codeload.github.com/kwatcharasupat/bandit-v2/zip/$revision" -o $zip
        if ($LASTEXITCODE -ne 0) { throw 'Bandit v2 source download failed.' }
        Expand-Archive -LiteralPath $zip -DestinationPath $runtime -Force
        Move-Item -LiteralPath (Join-Path $runtime "bandit-v2-$revision") -Destination $upstream
        Remove-Item -LiteralPath $zip
    }
    if (!(Test-Path -LiteralPath $weights)) {
        $partial = "$weights.part"
        curl.exe -fsSL --retry 2 'https://zenodo.org/records/12701995/files/checkpoint-multi.ckpt?download=1' -o $partial
        if ($LASTEXITCODE -ne 0) { throw 'Bandit v2 checkpoint download failed.' }
        if ((Get-FileHash -LiteralPath $partial -Algorithm SHA256).Hash -ne $sha) {
            Remove-Item -LiteralPath $partial
            throw 'Bandit v2 checkpoint hash mismatch.'
        }
        Move-Item -LiteralPath $partial -Destination $weights
    }
    if ((Get-FileHash -LiteralPath $weights -Algorithm SHA256).Hash -ne $sha) {
        throw "Bandit v2 checkpoint hash mismatch. Remove the damaged file at $weights and retry."
    }
    if (!(Test-Path -LiteralPath $python)) {
        & $PythonExe -c 'import sys; sys.exit(0 if sys.version_info[:2] == (3,12) else 1)'
        if ($LASTEXITCODE -ne 0) { throw 'Use Python 3.12 or supply its executable with -PythonExe.' }
        & $PythonExe -m venv (Join-Path $runtime 'venv')
        if ($LASTEXITCODE -ne 0) { throw 'Could not create the Bandit v2 Python environment.' }
    }

    & $python -m pip --disable-pip-version-check install --no-cache-dir --index-url "https://download.pytorch.org/whl/$variant" "torch==2.7.1+$variant" "torchaudio==2.7.1+$variant"
    if ($LASTEXITCODE -ne 0) { throw 'PyTorch installation failed.' }
    & $python -m pip --disable-pip-version-check install --no-cache-dir 'pytorch-lightning==2.6.1' 'librosa==0.11.0' 'soundfile==0.13.1' 'PyYAML==6.0.3'
    if ($LASTEXITCODE -ne 0) { throw 'Bandit v2 dependencies could not be installed.' }
    $probe = 'import sys; sys.path.insert(0,sys.argv[1]); from src.models.bandit.bandit import Bandit; from src.system.inference_handler import StandardTensorChunkedInferenceHandler; import soundfile,yaml,torch; print(torch.__version__)'
    & $python -c $probe $upstream
    if ($LASTEXITCODE -ne 0) { throw 'Bandit v2 could not load its inference dependencies.' }
    Set-Content -LiteralPath $ready -Value $revision -Encoding ascii
    Write-Output "Bandit v2 is ready at $runtime"
} finally {
    $lock.Dispose()
}
