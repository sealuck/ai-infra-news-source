$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Invoke-AiInfraNode {
    $start = [Diagnostics.ProcessStartInfo]::new($env:AI_INFRA_NODE)
    $start.WorkingDirectory = [Environment]::CurrentDirectory
    $start.UseShellExecute = $false
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $start.StandardOutputEncoding = [Text.Encoding]::UTF8
    $start.StandardErrorEncoding = [Text.Encoding]::UTF8
    foreach ($argument in $args) { $start.ArgumentList.Add($argument) }

    $process = [Diagnostics.Process]::Start($start)
    try {
        $stdout = $process.StandardOutput.ReadToEndAsync()
        $stderr = $process.StandardError.ReadToEndAsync()
        $process.WaitForExit()
        Write-Output $stdout.GetAwaiter().GetResult()
        Write-Output $stderr.GetAwaiter().GetResult()
        if ($process.ExitCode -ne 0) { throw "Node exited with code $($process.ExitCode)." }
    } finally { $process.Dispose() }
}

function Test-AiInfraProject {
    Invoke-AiInfraNode 'node_modules/typescript/bin/tsc' '-p' 'tsconfig.json'
    Invoke-AiInfraNode '--test' '--test-isolation=none' 'dist/test/replay.test.js' 'dist/test/live.test.js' 'dist/test/papers.test.js'
}

try {
    $command = [ScriptBlock]::Create([IO.File]::ReadAllText($env:AI_INFRA_COMMAND))
    & $command *> $env:AI_INFRA_OUTPUT
    if ($LASTEXITCODE) { exit $LASTEXITCODE }
    exit 0
} catch {
    [IO.File]::AppendAllText($env:AI_INFRA_OUTPUT, ($_ | Out-String))
    exit 1
}
