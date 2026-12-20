$ErrorActionPreference = 'Stop'
$root = Join-Path $env:LOCALAPPDATA 'ModelRelay\Voice'
$python = Join-Path $root 'Scripts\python.exe'
$name = 'sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17'
$archive = Join-Path $env:TEMP ("voice-$([guid]::NewGuid()).tar.bz2")
if (!(Test-Path -LiteralPath $python)) {
    py -3.14 -m venv $root
    if ($LASTEXITCODE) { throw 'Python 3.14 x64 is required.' }
}
& $python -I -m pip install --only-binary=:all: --no-cache-dir sherpa-onnx==2.0.4 sounddevice==0.5.6 numpy==2.5.5
if ($LASTEXITCODE) { throw 'Unable to install voice dependencies.' }
try {
    curl.exe --fail --retry 2 -L "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/$name.tar.bz2" -o $archive
    if ($LASTEXITCODE -or (Get-FileHash -LiteralPath $archive).Hash -ne '7D1EFA2138A65B0B488DF37F8B89E3D91A60676E416F515B952358D83DFD347E') {
        throw 'Model download failed verification.'
    }
    tar.exe -xf $archive -C $root "$name/model.int8.onnx" "$name/tokens.txt" "$name/LICENSE" "$name/test_wavs/zh.wav"
    if ($LASTEXITCODE) { throw 'Unable to extract voice model.' }
} finally {
    if (Test-Path -LiteralPath $archive) { Remove-Item -LiteralPath $archive }
}
Write-Output "Voice module installed in $root"
